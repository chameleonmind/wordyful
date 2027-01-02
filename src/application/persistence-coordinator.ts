import { decodeBody, hashBytes, reassembleDocument } from '../domain/markdown'

import type {
  AppError,
  DocumentMetadata,
  EditableDocumentSession,
  EditorPort,
  FileSnapshot,
  MetadataRepository,
  RelativePath,
  SaveState,
  Scheduler,
  WorkspaceFilesystem,
} from '../domain/contracts'
import { normalizeAppError } from '../domain/contracts'

export type FlushReason =
  | 'autosave'
  | 'manual'
  | 'switch'
  | 'documents-screen'
  | 'rename'
  | 'move'
  | 'trash'
  | 'blur'
  | 'close'

export interface PersistenceViewState {
  saveState: SaveState
  metadataDegraded: boolean
  error?: AppError
}

export type ReconcileResult =
  | { kind: 'unchanged' | 'self-write' }
  | { kind: 'reload'; snapshot: FileSnapshot }
  /** The file was deleted, and there is no text to keep. */
  | { kind: 'gone' }
  | { kind: 'conflict'; snapshot?: FileSnapshot }

interface CoordinatorOptions {
  filesystem: WorkspaceFilesystem
  metadata: MetadataRepository
  editor: Pick<EditorPort, 'serialize' | 'getSelection'>
  scheduler: Pick<Scheduler, 'now' | 'setTimer' | 'clearTimer'>
  getScrollTop?: () => number
  debounceMs?: number
  onStateChange?: (state: PersistenceViewState) => void
  /** The text on disk is that of the editor again, after a save. */
  onSaved?: () => void
}

export class PersistenceCoordinator {
  private readonly filesystem: WorkspaceFilesystem
  private readonly metadata: MetadataRepository
  private readonly editor: Pick<EditorPort, 'serialize' | 'getSelection'>
  private readonly scheduler: CoordinatorOptions['scheduler']
  private readonly getScrollTop: () => number
  private readonly debounceMs: number
  private readonly onStateChange?: (state: PersistenceViewState) => void
  private readonly onSaved?: () => void
  private session?: EditableDocumentSession
  private state: PersistenceViewState = { saveState: 'clean', metadataDegraded: false }
  private timerHandle?: unknown
  private deadline = 0
  private inFlight?: Promise<boolean>
  /** Settles when the running rename, move or trash is done, whether or not it succeeded. */
  private entryChange?: Promise<void>
  private pendingCandidateHash?: string
  /** The session whose last save reached disk but could not be committed to the metadata. */
  private uncommittedSave?: EditableDocumentSession
  private disposed = false

  constructor(options: CoordinatorOptions) {
    this.filesystem = options.filesystem
    this.metadata = options.metadata
    this.editor = options.editor
    this.scheduler = options.scheduler
    this.getScrollTop = options.getScrollTop ?? (() => 0)
    this.debounceMs = options.debounceMs ?? 750
    this.onStateChange = options.onStateChange
    this.onSaved = options.onSaved
  }

  get snapshot(): PersistenceViewState {
    return { ...this.state }
  }

  get activePath(): RelativePath | undefined {
    return this.session?.path
  }

  /** The open document as it is on disk, if the editor has nothing that is not saved. */
  get clean(): { path: RelativePath; snapshot: FileSnapshot; markdown: string } | undefined {
    if (!this.session || this.state.saveState !== 'clean') return undefined
    const { path, baseSnapshot: snapshot, envelope } = this.session
    return { path, snapshot, markdown: decodeBody(snapshot.bytes, envelope) }
  }

  activate(session: EditableDocumentSession): void {
    this.cancelTimer()
    this.session = { ...session }
    this.pendingCandidateHash = undefined
    this.setState({ saveState: 'clean', error: undefined })
  }

  deactivate(): void {
    this.cancelTimer()
    this.session = undefined
    this.pendingCandidateHash = undefined
    this.setState({ saveState: 'clean', error: undefined })
  }

  updatePath(path: RelativePath): void {
    if (this.session) this.session.path = path
  }

  /**
   * Runs a rename, move or trash, and holds back every write and disk check until it is done.
   * One in between would find the file gone, or store metadata that the operation is about to
   * replace or has just deleted. An operation that deactivates the session drops what it held.
   */
  async changeEntry(operation: () => Promise<void>): Promise<void> {
    const running = operation()
    const entryChange = running.catch(() => {})
    this.entryChange = entryChange
    await entryChange
    if (this.entryChange === entryChange) this.entryChange = undefined
    return running
  }

  documentChanged(revision: number): void {
    if (!this.session || this.state.saveState === 'conflicted' || this.disposed) return
    this.session.revision = revision
    this.deadline = this.scheduler.now() + this.debounceMs
    this.setState({ saveState: 'dirty', error: undefined })
    this.schedule()
  }

  async flush(reason: FlushReason): Promise<boolean> {
    if (!this.session || this.disposed) return true
    this.cancelTimer()
    if (this.state.saveState === 'conflicted') return false

    if (this.inFlight) await this.inFlight
    const session = this.session
    if (!session) return true
    if (this.state.saveState === 'clean') {
      if (reason === 'manual' && !(await this.verifyCleanSession())) return false
      await this.persistMetadataOnly()
    } else if (!(await this.startSave())) return false
    // Text typed meanwhile is not saved yet, and the caller may be about to close or switch.
    if (this.session === session && this.snapshot.saveState !== 'clean') return this.flush(reason)
    return true
  }

  async retry(): Promise<boolean> {
    if (this.state.saveState !== 'failed') return false
    return this.flush('manual')
  }

  async reconcileExternalChange(): Promise<ReconcileResult> {
    if (this.entryChange) await this.entryChange
    const session = this.session
    if (!session) return { kind: 'unchanged' }
    let disk: FileSnapshot
    try {
      disk = await this.filesystem.readDocument(session.workspaceId, session.path)
    } catch (error) {
      const appError = normalizeAppError(error)
      if (appError.code === 'NOT_FOUND') {
        if (this.state.saveState === 'clean' && session.baseSnapshot.sizeBytes === 0)
          return { kind: 'gone' }
        this.cancelTimer()
        this.setState({ saveState: 'conflicted', error: appError })
        return { kind: 'conflict' }
      }
      throw appError
    }

    if (disk.contentHash === session.baseSnapshot.contentHash) return { kind: 'unchanged' }
    if (disk.contentHash === this.pendingCandidateHash) return { kind: 'self-write' }

    if (this.state.saveState === 'clean') return { kind: 'reload', snapshot: disk }
    this.cancelTimer()
    this.setState({
      saveState: 'conflicted',
      error: {
        code: 'EXTERNAL_CONFLICT',
        message: 'This document changed outside Wordyful.',
        path: session.path,
      },
    })
    return { kind: 'conflict', snapshot: disk }
  }

  acceptExternalReload(
    snapshot: FileSnapshot,
    envelope: EditableDocumentSession['envelope'],
  ): void {
    if (!this.session) return
    this.session.baseSnapshot = snapshot
    this.session.envelope = envelope
    this.pendingCandidateHash = undefined
    this.setState({ saveState: 'clean', error: undefined })
  }

  async discardRecoveryDraft(): Promise<void> {
    if (!this.session) return
    try {
      await this.metadata.discardRecoveryDraft(this.session.workspaceId, this.session.path)
    } catch (error) {
      this.markMetadataDegraded(error)
    }
  }

  dispose(): void {
    this.disposed = true
    this.cancelTimer()
  }

  private schedule(): void {
    this.cancelTimer()
    const delay = Math.max(0, this.deadline - this.scheduler.now())
    this.timerHandle = this.scheduler.setTimer(() => {
      this.timerHandle = undefined
      if (this.inFlight) {
        this.setState({ saveState: 'scheduled' })
        return
      }
      this.setState({ saveState: 'scheduled' })
      void this.startSave()
    }, delay)
  }

  // Synchronous until `inFlight` is claimed, so two callers can never both start a write.
  private startSave(): Promise<boolean> {
    if (this.inFlight) return this.inFlight
    const session = this.session
    if (!session || this.state.saveState === 'conflicted') return Promise.resolve(false)
    // This save covers every revision so far; a pending timer could only repeat it.
    this.cancelTimer()
    const serialized = this.editor.serialize()
    if (!serialized.ok) {
      this.setState({
        saveState: 'failed',
        error: {
          code: 'UNSUPPORTED_CONTENT',
          message:
            'Wordyful could not turn this document into Markdown. Undoing your last change may help.',
          detail: serialized.reason === 'serializer-error' ? serialized.detail : serialized.reason,
          path: session.path,
        },
      })
      return Promise.resolve(false)
    }
    const revision = session.revision
    const baseHash = session.baseSnapshot.contentHash
    const bytes = reassembleDocument(serialized.markdown, session.envelope)
    const save = this.runSave(session, revision, baseHash, bytes)
    this.inFlight = save
    return save
  }

  private async runSave(
    session: EditableDocumentSession,
    revision: number,
    baseHash: string,
    bytes: Uint8Array,
  ): Promise<boolean> {
    let result: boolean
    try {
      if (this.entryChange) await this.entryChange
      // The document was trashed meanwhile, so there is nothing left to save.
      if (this.session !== session) return true
      const candidateHash = await hashBytes(bytes)
      this.pendingCandidateHash = candidateHash
      this.setState({ saveState: 'saving', error: undefined })
      result = await this.performSave(session, revision, baseHash, bytes, candidateHash)
    } finally {
      this.inFlight = undefined
    }

    if (
      this.session === session &&
      session.revision !== revision &&
      this.snapshot.saveState !== 'conflicted'
    ) {
      this.setState({ saveState: 'dirty', error: undefined })
      if (this.deadline <= this.scheduler.now()) void this.startSave()
      else this.schedule()
    } else if (result && this.session === session) this.onSaved?.()
    return result
  }

  private async performSave(
    session: EditableDocumentSession,
    revision: number,
    baseHash: string,
    bytes: Uint8Array,
    candidateHash: string,
  ): Promise<boolean> {
    const timestamp = new Date().toISOString()
    try {
      await this.metadata.upsertRecoveryDraft(session.workspaceId, {
        path: session.path,
        baseHash,
        markdownBytes: bytes,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    } catch (error) {
      this.markMetadataDegraded(error)
    }

    let snapshot: FileSnapshot
    try {
      snapshot = await this.filesystem.atomicWrite({
        workspaceId: session.workspaceId,
        path: session.path,
        bytes,
        expectedHash: baseHash,
        revision,
      })
    } catch (error) {
      const reconciled = await this.reconcileFailedWrite(session, baseHash, candidateHash, error)
      if (!reconciled) return false
      snapshot = reconciled
    }

    session.baseSnapshot = snapshot
    const metadata = this.buildMetadata(session)
    try {
      await this.metadata.commitSuccessfulSave(session.workspaceId, metadata)
      this.uncommittedSave = undefined
      if (this.state.metadataDegraded) this.setState({ metadataDegraded: false })
    } catch (error) {
      this.uncommittedSave = session
      this.markMetadataDegraded(error)
    }

    if (session.revision === revision) {
      this.pendingCandidateHash = undefined
      this.setState({ saveState: 'clean', error: undefined })
    }
    return true
  }

  private async reconcileFailedWrite(
    session: EditableDocumentSession,
    baseHash: string,
    candidateHash: string,
    error: unknown,
  ): Promise<FileSnapshot | null> {
    const appError = normalizeAppError(error)
    let disk: FileSnapshot | undefined
    try {
      disk = await this.filesystem.readDocument(session.workspaceId, session.path)
    } catch (readError) {
      const readAppError = normalizeAppError(readError)
      if (readAppError.code !== 'NOT_FOUND') {
        this.setState({ saveState: 'failed', error: appError })
        return null
      }
    }
    if (disk?.contentHash === candidateHash) return disk
    if (disk?.contentHash === baseHash) {
      this.setState({ saveState: 'failed', error: appError })
      return null
    }
    this.cancelTimer()
    this.setState({
      saveState: 'conflicted',
      error: {
        code: 'EXTERNAL_CONFLICT',
        message: 'The disk version changed before Wordyful could save.',
        detail: appError.detail,
        path: session.path,
      },
    })
    return null
  }

  private async verifyCleanSession(): Promise<boolean> {
    if (this.entryChange) await this.entryChange
    const session = this.session
    if (!session) return true
    try {
      const disk = await this.filesystem.readDocument(session.workspaceId, session.path)
      if (disk.contentHash === session.baseSnapshot.contentHash) {
        this.setState({ saveState: 'clean', error: undefined })
        return true
      }
      this.setState({
        saveState: 'conflicted',
        error: {
          code: 'EXTERNAL_CONFLICT',
          message: 'The disk version changed outside Wordyful.',
          path: session.path,
        },
      })
      return false
    } catch (error) {
      this.setState({ saveState: 'failed', error: normalizeAppError(error) })
      return false
    }
  }

  // Words are counted in the bytes on disk: the editor may already hold newer text, and
  // serializing it again is slow for a long document. The path is the session's: the snapshot
  // keeps the one it was read or written under, which a rename or move leaves outdated.
  private buildMetadata(session: EditableDocumentSession): DocumentMetadata {
    const snapshot = session.baseSnapshot
    const selection = this.editor.getSelection()
    const body = decodeBody(snapshot.bytes, session.envelope)
    const wordCount = [...body.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].length
    const now = new Date().toISOString()
    return {
      path: session.path,
      cursorAnchor: Math.max(0, selection.anchor),
      cursorHead: Math.max(0, selection.head),
      scrollTop: Math.max(0, this.getScrollTop()),
      wordCount,
      readingTimeMinutes: wordCount === 0 ? 0 : Math.ceil(wordCount / 200),
      lastKnownHash: snapshot.contentHash,
      lastModifiedNs: snapshot.modifiedNs,
      sizeBytes: snapshot.sizeBytes,
      lastOpenedAt: now,
      updatedAt: now,
    }
  }

  // Nothing is being saved, so a recovery draft stays: the user may not have decided on it yet.
  // The exception is a draft whose text did reach disk, left behind by a commit that failed.
  private async persistMetadataOnly(): Promise<void> {
    const session = this.session
    if (!session) return
    if (this.entryChange) await this.entryChange
    // The document was trashed meanwhile, and its metadata must stay deleted.
    if (this.session !== session) return
    try {
      const metadata = this.buildMetadata(session)
      if (this.uncommittedSave === session) {
        await this.metadata.commitSuccessfulSave(session.workspaceId, metadata)
        this.uncommittedSave = undefined
      } else {
        await this.metadata.upsertDocumentState(session.workspaceId, metadata)
      }
      if (this.state.metadataDegraded) this.setState({ metadataDegraded: false, error: undefined })
    } catch (error) {
      this.markMetadataDegraded(error)
    }
  }

  private markMetadataDegraded(error: unknown): void {
    const appError = normalizeAppError(error, 'DATABASE_FAILED')
    this.setState({ metadataDegraded: true, error: this.state.error ?? appError })
  }

  private setState(patch: Partial<PersistenceViewState>): void {
    this.state = { ...this.state, ...patch }
    this.onStateChange?.({ ...this.state })
  }

  private cancelTimer(): void {
    if (this.timerHandle === undefined) return
    this.scheduler.clearTimer(this.timerHandle)
    this.timerHandle = undefined
  }
}
