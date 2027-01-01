import { PersistenceCoordinator } from './persistence-coordinator'
import {
  hashBytes,
  prepareDocument,
  protectAfterEditorFailure,
  reassembleDocument,
} from '../domain/markdown'

import type {
  AppError,
  DocumentMetadata,
  EditorPort,
  FileSnapshot,
  MetadataRepository,
  RecentWorkspace,
  RecoveryDraft,
  RelativePath,
  SaveState,
  Scheduler,
  TreeEntry,
  Unsubscribe,
  WindowAdapter,
  WorkspaceDescriptor,
  WorkspaceEvent,
  WorkspaceFilesystem,
  WorkspaceSettings,
  WorkspaceState,
} from '../domain/contracts'
import type { MarkdownDiagnostic, PreparedDocument } from '../domain/markdown'
import { defaultWorkspaceSettings, normalizeAppError } from '../domain/contracts'

export type ApplicationScreen =
  | 'welcome'
  /** The window stays blank until the workspace is there. */
  | 'workspace-opening'
  | 'workspace-empty'
  | 'document-loading'
  | 'document-editable'
  | 'document-read-only'
  | 'document-conflicted'
  | 'fatal-workspace-error'

const recentDocumentCount = 10

const settingNames = Object.keys(defaultWorkspaceSettings) as (keyof WorkspaceSettings)[]

export interface ApplicationState extends WorkspaceSettings {
  screen: ApplicationScreen
  workspace?: WorkspaceDescriptor
  entries: TreeEntry[]
  /** Items the last scan could not read, by path, for display only. */
  skippedPaths: string[]
  recentWorkspaces: RecentWorkspace[]
  /** The documents of the tree that were open most recently, the last used one first. */
  recentDocuments: TreeEntry[]
  activePath?: string
  diagnostics: MarkdownDiagnostic[]
  saveState: SaveState
  metadataDegraded: boolean
  /** The folder watch could not start: changes made outside Wordyful need a manual refresh. */
  liveUpdatesUnavailable: boolean
  error?: AppError
  /** What to tell the user about the workspace or last used document that did not open. */
  openFailure?: string
  recoveryDraft?: RecoveryDraft
  closeBlocked: boolean
  /**
   * The latest attempt to save failed, so the text is only in this window. Unlike `saveState`, this
   * does not change while the writer goes on typing, only once a save succeeds.
   */
  saveFailed: boolean
  conflictDialogOpen: boolean
  externalReloaded: boolean
}

interface ControllerOptions {
  filesystem: WorkspaceFilesystem
  metadata: MetadataRepository
  window: WindowAdapter
  scheduler: Scheduler
  editor: EditorPort
  getScrollTop: () => number
  setScrollTop: (value: number) => void
  /** Start with the last used workspace, if there is one, instead of the welcome screen. */
  autoOpen?: boolean
}

/** The screen that shows these already says that the workspace is unavailable. */
const unavailableReasons = {
  missing: 'The workspace was moved, renamed or deleted, or its drive is not connected.',
  permission: 'Wordyful does not have permission to read the workspace.',
  'watcher-error': 'Wordyful can no longer see changes in the workspace.',
}

function couldNotOpen(name: string, error: AppError): string {
  return `${name} could not be opened. ${error.message}`
}

export class WorkspaceController {
  private readonly filesystem: WorkspaceFilesystem
  private readonly metadata: MetadataRepository
  private readonly window: WindowAdapter
  private readonly scheduler: Scheduler
  private readonly editor: EditorPort
  private readonly setScrollTop: (value: number) => void
  private readonly autoOpen: boolean
  private readonly listeners = new Set<(state: ApplicationState) => void>()
  private readonly coordinator: PersistenceCoordinator
  private state: ApplicationState = {
    screen: 'welcome',
    entries: [],
    skippedPaths: [],
    recentWorkspaces: [],
    recentDocuments: [],
    diagnostics: [],
    saveState: 'clean',
    metadataDegraded: false,
    ...defaultWorkspaceSettings,
    liveUpdatesUnavailable: false,
    closeBlocked: false,
    saveFailed: false,
    conflictDialogOpen: false,
    externalReloaded: false,
  }
  private prepared?: PreparedDocument
  private snapshot?: FileSnapshot
  private unsubscribeEditor: Unsubscribe = () => {}
  private unsubscribeWatch: Unsubscribe = () => {}
  private unsubscribeBlur: Unsubscribe = () => {}
  private unsubscribeClose: Unsubscribe = () => {}
  /** Whether the window has a workspace, or is opening one. It never gets another. */
  private assigned = false
  /**
   * How far opening the workspace got. If its contents could not be read, neither could its
   * metadata, so the next refresh starts over instead of only reading the tree.
   */
  private workspaceLoad: 'pending' | 'failed' | 'done' = 'pending'
  /** As they are stored, so also documents that are gone. */
  private recentPaths: RelativePath[] = []
  private recentPathsRequested = 0
  private scanQueued = false
  private scansRequested = 0
  private scanApplied = 0
  private mutationInProgress = false
  /** Each settles once the latest change to the setting was stored, or could not be. */
  private readonly settingChanges: Record<keyof WorkspaceSettings, Promise<void>> = {
    typewriterEnabled: Promise.resolve(),
    titleBarFadeEnabled: Promise.resolve(),
  }
  private readonly unstoredSettings = new Set<keyof WorkspaceSettings>()

  constructor(options: ControllerOptions) {
    this.filesystem = options.filesystem
    this.metadata = options.metadata
    this.window = options.window
    this.scheduler = options.scheduler
    this.editor = options.editor
    this.setScrollTop = options.setScrollTop
    this.autoOpen = options.autoOpen ?? false
    if (this.autoOpen) this.state.screen = 'workspace-opening'
    this.coordinator = new PersistenceCoordinator({
      filesystem: this.filesystem,
      metadata: this.metadata,
      editor: this.editor,
      scheduler: this.scheduler,
      getScrollTop: options.getScrollTop,
      onStateChange: (persistence) => {
        this.patch({
          saveState: persistence.saveState,
          saveFailed:
            persistence.saveState === 'failed' ||
            (persistence.saveState !== 'clean' && this.state.saveFailed),
          metadataDegraded: persistence.metadataDegraded || this.unstoredSettings.size > 0,
          error: persistence.error,
          screen:
            persistence.saveState === 'conflicted'
              ? 'document-conflicted'
              : this.state.screen === 'document-conflicted'
                ? 'document-editable'
                : this.state.screen,
          conflictDialogOpen:
            persistence.saveState === 'conflicted'
              ? true
              : persistence.saveState === 'clean'
                ? false
                : this.state.conflictDialogOpen,
        })
      },
    })
  }

  subscribe(listener: (state: ApplicationState) => void): Unsubscribe {
    this.listeners.add(listener)
    listener(this.current)
    return () => this.listeners.delete(listener)
  }

  get current(): ApplicationState {
    return {
      ...this.state,
      entries: [...this.state.entries],
      recentWorkspaces: [...this.state.recentWorkspaces],
    }
  }

  async start(): Promise<void> {
    this.unsubscribeEditor = this.editor.onChange(({ revision }) => {
      // Editing again gives up the blocked close. The edit may be what lets the text be saved,
      // and the save-error panel must not outlive that.
      if (this.state.closeBlocked) this.patch({ closeBlocked: false })
      this.coordinator.documentChanged(revision)
    })
    this.unsubscribeBlur = this.window.onBlur(() => void this.coordinator.flush('blur'))
    this.unsubscribeClose = this.window.requestClose(async () => {
      const saved = await this.coordinator.flush('close')
      // Saving does not always close the window: another one may keep the app from quitting.
      if (this.state.closeBlocked === saved) this.patch({ closeBlocked: !saved })
      return saved ? 'close' : 'cancel'
    })
    try {
      this.patch({ recentWorkspaces: await this.metadata.listRecentWorkspaces() })
    } catch {
      this.patch({ metadataDegraded: true })
    }
    if (!this.autoOpen) return
    // The first one is the last used one. If it cannot be opened, no other opens instead.
    const [lastUsed] = this.state.recentWorkspaces
    if (lastUsed) await this.openWorkspace(lastUsed.canonicalPath)
    else this.patch({ screen: 'welcome' })
  }

  /**
   * Opens the recent workspace at `path`, or one the user chooses. If it does not open, the
   * window shows the welcome screen, which says why.
   */
  async openWorkspace(path?: string): Promise<void> {
    if (this.assigned) return
    this.assigned = true
    let workspace: WorkspaceDescriptor | null = null
    try {
      workspace = path
        ? await this.filesystem.reopenWorkspace(path)
        : await this.filesystem.openWorkspace()
    } catch (reason) {
      const error = normalizeAppError(reason, 'INVALID_PATH')
      const name =
        this.state.recentWorkspaces.find(({ canonicalPath }) => canonicalPath === path)
          ?.displayName ?? error.path?.split(/[\\/]/u).pop()
      this.patch({
        screen: 'welcome',
        openFailure: couldNotOpen(name ? `“${name}”` : 'The workspace', error),
      })
    }
    if (!workspace) {
      this.assigned = false
      return
    }
    this.patch({
      workspace,
      screen: 'workspace-opening',
      error: undefined,
      openFailure: undefined,
    })
    await this.loadWorkspace(workspace)
  }

  async setTypewriterMode(enabled: boolean): Promise<void> {
    await this.changeSetting('typewriterEnabled', enabled)
  }

  async setTitleBarFade(enabled: boolean): Promise<void> {
    await this.changeSetting('titleBarFadeEnabled', enabled)
  }

  /**
   * Returns the failure instead of storing it in the state, where it would replace the reason
   * shown for a failed save or an unavailable workspace.
   */
  async openWorkspaceWindow(): Promise<AppError | undefined> {
    try {
      await this.window.openWorkspaceWindow()
      return undefined
    } catch (error) {
      return normalizeAppError(error, 'PLATFORM_UNAVAILABLE')
    }
  }

  async forgetRecentWorkspace(path: string): Promise<void> {
    try {
      await this.metadata.forgetRecentWorkspace(path)
      this.patch({
        recentWorkspaces: this.state.recentWorkspaces.filter(
          ({ canonicalPath }) => canonicalPath !== path,
        ),
        openFailure: undefined,
      })
    } catch (error) {
      this.patch({ error: normalizeAppError(error, 'DATABASE_FAILED') })
    }
  }

  async openDocument(path: string, focus = true): Promise<boolean> {
    if (!this.state.workspace) return false
    if (this.isShown(path)) {
      // Loading it again would reset the undo history, cursor, and scroll position.
      if (focus) this.editor.focus()
      return true
    }
    if (this.state.activePath && !(await this.coordinator.flush('switch'))) return false
    return this.loadDocument(path, focus)
  }

  async manualSave(): Promise<boolean> {
    if (this.coordinator.snapshot.saveState === 'clean' && this.state.activePath) {
      const reconciliation = await this.coordinator.reconcileExternalChange()
      if (reconciliation.kind === 'reload') {
        await this.loadSnapshot(reconciliation.snapshot, false)
        this.patch({ externalReloaded: true })
        return true
      }
      if (reconciliation.kind === 'conflict') return false
    }
    return this.coordinator.flush('manual')
  }

  async retrySave(): Promise<boolean> {
    const saved = await this.coordinator.retry()
    if (saved && this.state.closeBlocked) await this.window.close()
    return saved
  }

  async createDocument(path: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    if (this.state.activePath && !(await this.coordinator.flush('switch'))) return false
    try {
      const snapshot = await this.filesystem.createDocument(workspace.id, path)
      await this.refreshTree()
      return this.loadSnapshot(snapshot, true)
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    }
  }

  async createDirectory(path: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    try {
      await this.filesystem.createDirectory(workspace.id, path)
      await this.refreshTree()
      return true
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    }
  }

  async renameEntry(from: string, to: string): Promise<boolean> {
    return this.relocateEntry('rename', from, to)
  }

  async moveEntry(from: string, to: string): Promise<boolean> {
    return this.relocateEntry('move', from, to)
  }

  async trashEntry(path: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    const affectsActive = this.pathContains(path, this.state.activePath)
    if (affectsActive && !(await this.coordinator.flush('trash'))) return false
    try {
      this.mutationInProgress = true
      await this.coordinator.changeEntry(async () => {
        await this.filesystem.trashEntry(workspace.id, path)
        try {
          await this.metadata.deleteEntryState(workspace.id, path)
        } catch (error) {
          this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
        }
        if (affectsActive) {
          this.coordinator.deactivate()
          this.prepared = undefined
          this.snapshot = undefined
          this.patch({ activePath: undefined, screen: 'workspace-empty', diagnostics: [] })
        }
      })
      await this.readRecentPaths(workspace)
      await this.refreshTree()
      return true
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    } finally {
      this.mutationInProgress = false
    }
  }

  /** Returns the failure instead of storing it, as `openWorkspaceWindow` does. */
  async openInDefaultEditor(): Promise<AppError | undefined> {
    const workspace = this.state.workspace
    const path = this.state.activePath
    if (!workspace || !path) return undefined
    try {
      await this.filesystem.openInDefaultEditor(workspace.id, path)
      return undefined
    } catch (error) {
      return normalizeAppError(error, 'PLATFORM_UNAVAILABLE')
    }
  }

  async reloadFromDisk(): Promise<boolean> {
    const path = this.state.activePath
    if (!path || !this.state.workspace) return false
    await this.coordinator.discardRecoveryDraft()
    try {
      return this.loadSnapshot(
        await this.filesystem.readDocument(this.state.workspace.id, path),
        true,
      )
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    }
  }

  keepEditing(): void {
    this.patch({ closeBlocked: false, conflictDialogOpen: false })
  }

  showConflict(): void {
    if (this.state.saveState === 'conflicted') this.patch({ conflictDialogOpen: true })
  }

  async saveLocalCopy(bytes?: Uint8Array): Promise<boolean> {
    const workspace = this.state.workspace
    const path = this.state.activePath
    if (!workspace || !path) return false
    let candidate = bytes
    if (!candidate) {
      const serialized = this.editor.serialize()
      if (!serialized.ok || this.prepared?.mode !== 'editable') return false
      candidate = reassembleDocument(serialized.markdown, this.prepared.envelope)
    }
    const stem = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '')
    const closing = this.state.closeBlocked
    try {
      const result = await this.filesystem.saveCopy(
        workspace.id,
        candidate,
        `${stem} (Wordyful copy).md`,
      )
      if (!result) return false
      if (result.kind === 'workspace') {
        try {
          await this.metadata.discardRecoveryDraft(workspace.id, path)
        } catch (error) {
          this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
        }
        await this.refreshTree()
        const loaded = await this.loadSnapshot(result.snapshot, true)
        if (loaded && closing) await this.window.close()
        return loaded
      }
      this.patch({ closeBlocked: false })
      if (closing) {
        this.coordinator.deactivate()
        await this.window.close()
      }
      return true
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    }
  }

  async restoreRecoveryAsCopy(): Promise<boolean> {
    const draft = this.state.recoveryDraft
    const workspace = this.state.workspace
    if (!draft || !workspace) return false
    const saved = await this.saveLocalCopy(draft.markdownBytes)
    if (saved) {
      try {
        await this.metadata.discardRecoveryDraft(workspace.id, draft.path)
      } catch (error) {
        this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
      }
      // Compared by path: a reload while the copy was being saved fetches the same draft again,
      // while a prompt for another document must stay.
      if (this.state.recoveryDraft?.path === draft.path) this.patch({ recoveryDraft: undefined })
    }
    return saved
  }

  async discardRecovery(): Promise<void> {
    await this.coordinator.discardRecoveryDraft()
    this.patch({ recoveryDraft: undefined })
  }

  dismissCloseBlocked(): void {
    this.patch({ closeBlocked: false })
  }

  async refreshTree(): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    if (this.workspaceLoad === 'failed') await this.loadWorkspace(workspace)
    else await this.scanTree(workspace)
  }

  /**
   * Picks up changes made outside Wordyful when the folder watch is not reporting them: tries
   * the watch again, rescans the tree, and checks the open document against disk.
   */
  async refreshWorkspace(): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    if (this.state.liveUpdatesUnavailable) this.watchWorkspace(workspace)
    await this.refreshTree()
    // After the scan, which would otherwise replace a conflict screen this reports, and not
    // once the scan has found the folder unavailable.
    if (this.workspaceUnavailable || this.mutationInProgress) return
    await this.reconcileActiveDocument()
  }

  /** Another window with the same workspace may have used other documents. */
  async refreshRecentDocuments(): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    await this.readRecentPaths(workspace)
    this.patch({ recentDocuments: this.recentDocumentsIn(this.state.entries) })
  }

  dispose(): void {
    this.unsubscribeEditor()
    this.unsubscribeWatch()
    this.unsubscribeBlur()
    this.unsubscribeClose()
    this.coordinator.dispose()
  }

  private async loadWorkspace(workspace: WorkspaceDescriptor): Promise<void> {
    this.workspaceLoad = 'pending'
    try {
      await this.window.setTitle(`${workspace.displayName} — Wordyful`)
      this.watchWorkspace(workspace)
      // Before the metadata, which is in the workspace too: if that failed first and the scan
      // then worked, the last used document would be taken for one that never existed.
      await this.scanTree(workspace)
      if (!this.workspaceUnavailable)
        await this.openLastUsedDocument(workspace, await this.restoreWorkspaceState(workspace))
    } catch (error) {
      this.patch({
        screen: 'fatal-workspace-error',
        error: normalizeAppError(error, 'INVALID_PATH'),
      })
    }
    if (this.workspaceLoad === 'pending') this.workspaceLoad = 'failed'
  }

  private get workspaceUnavailable(): boolean {
    return this.state.screen === 'fatal-workspace-error'
  }

  /** Applies the stored settings. Returns the path of the last used document. */
  private async restoreWorkspaceState(
    workspace: WorkspaceDescriptor,
  ): Promise<RelativePath | null> {
    const lastChanges = { ...this.settingChanges }
    this.patch({ metadataDegraded: this.unstoredSettings.size > 0 })
    try {
      await this.metadata.migrate(workspace.id)
    } catch {
      this.patch({ metadataDegraded: true })
    }
    let stored: WorkspaceState = { lastDocumentPath: null, ...defaultWorkspaceSettings }
    try {
      stored = await this.metadata.getWorkspaceState(workspace.id)
    } catch {
      this.patch({ metadataDegraded: true })
    }
    for (const setting of settingNames) {
      // A change made in the meantime, or never stored, is newer than what was read.
      if (this.settingChanges[setting] !== lastChanges[setting]) continue
      if (!this.unstoredSettings.has(setting)) this.applySetting(setting, stored[setting])
    }
    return stored.lastDocumentPath
  }

  private async scanTree(workspace: WorkspaceDescriptor): Promise<void> {
    // Scans run concurrently and can finish out of order. A scan's result is dropped once a
    // later-requested scan has been applied, because it may predate a change the later one saw.
    const request = ++this.scansRequested
    try {
      const snapshot = await this.filesystem.scan(workspace.id)
      if (request < this.scanApplied) return
      this.scanApplied = request
      this.patch({
        entries: snapshot.entries,
        skippedPaths: snapshot.skipped,
        recentDocuments: this.recentDocumentsIn(snapshot.entries),
        screen: this.state.activePath
          ? this.prepared?.mode === 'read-only-unsupported'
            ? 'document-read-only'
            : 'document-editable'
          : this.workspaceLoad === 'done'
            ? 'workspace-empty'
            : 'workspace-opening',
        error: undefined,
      })
    } catch (error) {
      if (request < this.scanApplied) return
      this.scanApplied = request
      this.patch({ screen: 'fatal-workspace-error', error: normalizeAppError(error) })
    }
  }

  /** Opens the workspace without a document if the last used one is gone or cannot be read. */
  private async openLastUsedDocument(
    workspace: WorkspaceDescriptor,
    path: RelativePath | null,
  ): Promise<void> {
    let snapshot: FileSnapshot | undefined
    let openFailure: string | undefined
    if (path) {
      try {
        // The tree does not tell a document that is gone from one in a folder it could not read.
        snapshot = await this.filesystem.readDocument(workspace.id, path)
      } catch (reason) {
        const error = normalizeAppError(reason, 'READ_FAILED')
        if (error.code !== 'NOT_FOUND') openFailure = couldNotOpen(`“${path}”`, error)
      }
    }
    // It may have become unavailable meanwhile, and the screen says so.
    if (this.workspaceUnavailable) return
    this.workspaceLoad = 'done'
    // One that can be read without being listed is not a document of the workspace any more. Its
    // name may only differ in letter case now, which many volumes ignore.
    if (snapshot && this.state.entries.some((entry) => entry.path === path)) {
      this.patch({ screen: 'document-loading', activePath: snapshot.path })
      await this.loadSnapshot(snapshot, false)
    } else {
      this.patch({ screen: 'workspace-empty', openFailure })
      await this.refreshRecentDocuments()
    }
  }

  private async loadDocument(path: string, focus: boolean): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    this.patch({
      screen: 'document-loading',
      activePath: path,
      diagnostics: [],
      externalReloaded: false,
      recoveryDraft: undefined,
    })
    try {
      return await this.loadSnapshot(await this.filesystem.readDocument(workspace.id, path), focus)
    } catch (error) {
      this.patch({
        screen: 'fatal-workspace-error',
        error: normalizeAppError(error),
        activePath: path,
      })
      return false
    }
  }

  private async loadSnapshot(snapshot: FileSnapshot, focus: boolean): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    // A reload of the same document keeps its prompt, so an open dialog does not flash.
    if (this.state.recoveryDraft && this.state.recoveryDraft.path !== snapshot.path)
      this.patch({ recoveryDraft: undefined })
    let prepared = await prepareDocument(snapshot.bytes)
    const reloaded = this.snapshot?.path === snapshot.path
    this.snapshot = snapshot
    this.prepared = prepared
    let metadata: DocumentMetadata | null | undefined
    try {
      metadata = await this.metadata.getDocumentState(workspace.id, snapshot.path)
    } catch (error) {
      this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
    }
    let loadError: AppError | undefined
    if (prepared.mode === 'editable') {
      try {
        await this.editor.load({
          mode: 'editable',
          documentId: snapshot.path,
          markdown: prepared.body,
          selection: metadata
            ? { anchor: metadata.cursorAnchor, head: metadata.cursorHead }
            : undefined,
        })
      } catch (error) {
        // Another document was loaded while the editor was failing: that one stays.
        if (this.snapshot !== snapshot) return false
        // Without an editor there must be no save session, so the source is shown read-only.
        loadError = {
          code: 'UNSUPPORTED_CONTENT',
          message: 'The editor could not load this document.',
          detail: error instanceof Error ? error.message : String(error),
          path: snapshot.path,
        }
        prepared = protectAfterEditorFailure(prepared)
        this.prepared = prepared
      }
    }
    if (prepared.mode === 'editable') {
      this.coordinator.activate({
        workspaceId: workspace.id,
        path: snapshot.path,
        envelope: prepared.envelope,
        baseSnapshot: snapshot,
        revision: 0,
      })
      // Without a stored position a reload stays where it is, but another document must not start
      // where the previous one was.
      const scrollTop = metadata?.scrollTop ?? (reloaded ? undefined : 0)
      if (scrollTop !== undefined) this.scheduler.nextFrame(() => this.setScrollTop(scrollTop))
      this.patch({
        screen: 'document-editable',
        activePath: snapshot.path,
        diagnostics: [],
        error: undefined,
        openFailure: undefined,
        externalReloaded: false,
        conflictDialogOpen: false,
      })
      await this.checkRecoveryDraft(snapshot)
      if (!reloaded) await this.storeLastUsedDocument(workspace, snapshot.path)
      if (focus) this.editor.focus()
    } else {
      this.coordinator.deactivate()
      await this.editor.load({
        mode: 'read-only-unsupported',
        source: prepared.source,
        diagnostics: prepared.diagnostics,
      })
      this.patch({
        screen: 'document-read-only',
        activePath: snapshot.path,
        diagnostics: prepared.diagnostics,
        saveState: 'clean',
        error: loadError,
        openFailure: undefined,
      })
      if (!reloaded) await this.storeLastUsedDocument(workspace, snapshot.path)
    }
    await this.window.setTitle(
      `${snapshot.path.slice(snapshot.path.lastIndexOf('/') + 1)} — ${workspace.displayName} — Wordyful`,
    )
    return true
  }

  private async storeLastUsedDocument(
    workspace: WorkspaceDescriptor,
    path: RelativePath,
  ): Promise<void> {
    try {
      await this.metadata.setWorkspaceState(workspace.id, { lastDocumentPath: path })
    } catch {
      this.patch({ metadataDegraded: true })
    }
    await this.refreshRecentDocuments()
  }

  /** Without the database, the list stays as it was. */
  private async readRecentPaths(workspace: WorkspaceDescriptor): Promise<void> {
    const request = ++this.recentPathsRequested
    try {
      const paths = await this.metadata.listRecentDocuments(workspace.id)
      // Reads can finish out of order, and a later one knows more.
      if (request === this.recentPathsRequested) this.recentPaths = paths
    } catch {
      this.patch({ metadataDegraded: true })
    }
  }

  private recentDocumentsIn(entries: TreeEntry[]): TreeEntry[] {
    const documents = new Map(
      entries.filter(({ kind }) => kind === 'document').map((entry) => [entry.path, entry]),
    )
    const recent = this.recentPaths
      .flatMap((path) => documents.get(path) ?? [])
      .slice(0, recentDocumentCount)
    // Another window may have used that many others since, or the use could not be stored.
    const open = this.snapshot && documents.get(this.snapshot.path)
    if (open && !recent.includes(open)) recent.splice(recentDocumentCount - 1, 1, open)
    return recent
  }

  private async checkRecoveryDraft(snapshot: FileSnapshot): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    try {
      const draft = await this.metadata.getRecoveryDraft(workspace.id, snapshot.path)
      if (!draft) return
      if ((await hashBytes(draft.markdownBytes)) === snapshot.contentHash) {
        await this.metadata.discardRecoveryDraft(workspace.id, snapshot.path)
        if (this.state.recoveryDraft?.path === snapshot.path)
          this.patch({ recoveryDraft: undefined })
      } else if (this.state.activePath === snapshot.path) {
        // Otherwise another document was opened during the lookup, and must not get this prompt.
        this.patch({ recoveryDraft: draft })
      }
    } catch (error) {
      this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
    }
  }

  private async relocateEntry(kind: 'rename' | 'move', from: string, to: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    const affectsActive = this.pathContains(from, this.state.activePath)
    if (affectsActive && !(await this.coordinator.flush(kind))) return false
    try {
      this.mutationInProgress = true
      await this.coordinator.changeEntry(async () => {
        if (kind === 'rename') await this.filesystem.renameEntry(workspace.id, from, to)
        else await this.filesystem.moveEntry(workspace.id, from, to)
        try {
          await this.metadata.moveDocumentState(workspace.id, from, to)
        } catch (error) {
          this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
        }
        if (affectsActive && this.state.activePath) {
          const path = `${to}${this.state.activePath.slice(from.length)}`
          this.coordinator.updatePath(path)
          if (this.snapshot) this.snapshot.path = path
          this.patch({ activePath: path })
        }
      })
      // Shown once the tree has the new paths too.
      await this.readRecentPaths(workspace)
      await this.refreshTree()
      return true
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    } finally {
      this.mutationInProgress = false
    }
  }

  /**
   * Changes a setting of the open workspace, now and for when it is next opened. If the change
   * cannot be stored, it lasts until the window closes and metadata shows as degraded.
   */
  private async changeSetting(setting: keyof WorkspaceSettings, enabled: boolean): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    this.applySetting(setting, enabled)
    // Changes are stored one after another, so that the last one made is the one that stays.
    this.settingChanges[setting] = this.settingChanges[setting].then(async () => {
      try {
        await this.metadata.setWorkspaceState(workspace.id, { [setting]: enabled })
        if (!this.unstoredSettings.delete(setting) || this.unstoredSettings.size > 0) return
        this.patch({ metadataDegraded: this.coordinator.snapshot.metadataDegraded })
      } catch {
        this.unstoredSettings.add(setting)
        this.patch({ metadataDegraded: true })
      }
    })
    await this.settingChanges[setting]
  }

  private applySetting(setting: keyof WorkspaceSettings, enabled: boolean): void {
    if (setting === 'typewriterEnabled') this.editor.setTypewriterMode(enabled)
    this.patch({ [setting]: enabled })
  }

  private watchWorkspace(workspace: WorkspaceDescriptor): void {
    this.unsubscribeWatch()
    this.unsubscribeWatch = this.filesystem.watch(
      workspace.id,
      (event) => void this.handleWorkspaceEvent(event),
      (status) => this.patch({ liveUpdatesUnavailable: status === 'unavailable' }),
    )
  }

  private async reconcileActiveDocument(): Promise<void> {
    const workspace = this.state.workspace
    const shown = this.snapshot
    try {
      // A read-only document has no persistence session to check it, and no local edits to
      // lose, so it simply reloads when the disk copy differs.
      if (
        workspace &&
        shown &&
        shown.path === this.state.activePath &&
        this.prepared?.mode === 'read-only-unsupported'
      ) {
        const path = shown.path
        const disk = await this.filesystem.readDocument(workspace.id, path)
        // Meanwhile another document or a newer copy may have loaded, or this one been renamed.
        if (this.snapshot !== shown || shown.path !== path) return
        if (disk.contentHash === shown.contentHash) return
        await this.loadSnapshot(disk, false)
        this.patch({ externalReloaded: true })
        return
      }
      const reconciliation = await this.coordinator.reconcileExternalChange()
      if (reconciliation.kind === 'reload') {
        await this.loadSnapshot(reconciliation.snapshot, false)
        this.patch({ externalReloaded: true })
      }
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
    }
  }

  private async handleWorkspaceEvent(event: WorkspaceEvent): Promise<void> {
    if (event.type === 'root-unavailable') {
      this.patch({
        screen: 'fatal-workspace-error',
        error: {
          code: event.reason === 'permission' ? 'PERMISSION_DENIED' : 'NOT_FOUND',
          message: unavailableReasons[event.reason],
        },
      })
      return
    }
    if (
      !this.mutationInProgress &&
      event.type === 'content-changed' &&
      event.path === this.state.activePath
    ) {
      await this.reconcileActiveDocument()
    }
    // A content change never alters the tree; the watcher reports tree changes as their own
    // events, and pairs every content-changed with a rescan-required from the same batch.
    if (event.type !== 'content-changed' && !this.scanQueued) {
      this.scanQueued = true
      queueMicrotask(() => {
        this.scanQueued = false
        void this.refreshTree()
      })
    }
  }

  /**
   * The active path alone is not enough: it also names a document that is still loading, or that
   * could not be read or loaded into the editor. Opening one of those again must try again.
   */
  private isShown(path: string): boolean {
    return (
      path === this.state.activePath &&
      path === this.snapshot?.path &&
      this.state.screen !== 'document-loading' &&
      this.state.screen !== 'fatal-workspace-error' &&
      !this.state.diagnostics.some(({ category }) => category === 'editor-failure')
    )
  }

  private pathContains(parent: string, child?: string): boolean {
    return child === parent || Boolean(child?.startsWith(`${parent}/`))
  }

  private patch(patch: Partial<ApplicationState>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((listener) => listener(this.current))
  }
}
