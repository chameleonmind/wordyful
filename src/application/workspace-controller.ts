import { PersistenceCoordinator } from './persistence-coordinator'
import { automaticName, numberedName, temporaryName } from '../domain/automatic-name'
import { displayPath, isWithin, joinPath, nameOf, parentOf } from '../domain/entry-names'
import {
  hashBytes,
  prepareDocument,
  protectAfterEditorFailure,
  reassembleDocument,
} from '../domain/markdown'

import type {
  AppError,
  DocumentMetadata,
  DocumentSort,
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
import type { ReconcileResult } from './persistence-coordinator'
import { defaultWorkspaceSettings, normalizeAppError } from '../domain/contracts'

export type ApplicationScreen =
  | 'welcome'
  /** The window stays blank until the workspace is there. */
  | 'workspace-opening'
  /** No document is open. */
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

interface TemporarilyNamed {
  hadText: boolean
  /**
   * Whether the writer changed the document in this window, or the app started with it. A window
   * that only shows it must not name it, because the writer may be typing in another one.
   */
  ours: boolean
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

/** Tries `name`, then the numbered ones, until `attempt` finds one that is not taken. */
async function withFreeName<Result>(
  folder: RelativePath | null,
  name: string,
  attempt: (path: RelativePath) => Promise<Result>,
): Promise<Result> {
  for (let number = 0; ; number += 1) {
    try {
      return await attempt(joinPath(folder, numberedName(name, number)))
    } catch (error) {
      if (normalizeAppError(error).code !== 'ALREADY_EXISTS') throw error
    }
  }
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
  /** Settles when the latest rename, move or trash is done. They run one after another. */
  private entryChanges: Promise<unknown> = Promise.resolve()
  private creating?: Promise<boolean>
  /** Settles when every document that was opened is there, or could not be loaded. */
  private documentLoad: Promise<unknown> = Promise.resolve()
  /** Set while the open document has its temporary name. */
  private unnamed?: TemporarilyNamed
  /** Each settles once the latest change to the setting was stored, or could not be. */
  private readonly settingChanges: Record<keyof WorkspaceSettings, Promise<void>> = {
    typewriterEnabled: Promise.resolve(),
    titleBarFadeEnabled: Promise.resolve(),
    documentSort: Promise.resolve(),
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
      onSaved: () => {
        this.patch({ entries: this.withDateOfOpenDocument(this.state.entries) })
        void this.nameDocument({ leaving: false })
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

  /**
   * Whether the editor has the text of the open document. It does not while that loads, and has the
   * text of an earlier one once that was trashed, or when the next one could not be read.
   */
  get hasOpenText(): boolean {
    const { activePath, screen } = this.state
    return (
      activePath !== undefined &&
      activePath === this.snapshot?.path &&
      screen !== 'document-loading'
    )
  }

  async start(): Promise<void> {
    this.unsubscribeEditor = this.editor.onChange(({ revision }) => {
      // Editing again gives up the blocked close. The edit may be what lets the text be saved,
      // and the save-error panel must not outlive that.
      if (this.state.closeBlocked) this.patch({ closeBlocked: false })
      if (this.unnamed) {
        this.unnamed.ours = true
        this.unnamed.hadText ||= this.hasText
      }
      this.coordinator.documentChanged(revision)
    })
    this.unsubscribeBlur = this.window.onBlur(() => void this.coordinator.flush('blur'))
    this.unsubscribeClose = this.window.requestClose(async () => {
      const saved = await this.leaveDocument('close')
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

  async setDocumentSort(sort: DocumentSort): Promise<void> {
    await this.changeSetting('documentSort', sort)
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
    // Otherwise both would load at once, and an empty document could stay behind.
    if (this.creating) await this.creating
    const opened = this.switchDocument(path, focus)
    // A later one can be there first.
    this.documentLoad = Promise.allSettled([this.documentLoad, opened])
    return opened
  }

  private async switchDocument(path: string, focus: boolean): Promise<boolean> {
    // After a document that could not be read, the one before it is still there.
    if (this.workspaceUnavailable && path === this.snapshot?.path) await this.refreshTree()
    if (this.isShown(path)) {
      // Loading it again would reset the undo history, cursor, and scroll position.
      if (focus) this.editor.focus()
      return true
    }
    if (this.state.activePath && !(await this.leaveDocument('switch'))) return false
    const { unnamed } = this
    const left = this.coordinator.activePath
    const opened = await this.loadDocument(path, focus)
    if (opened && left && unnamed?.hadText === false) await this.removeUntouched(left)
    return opened
  }

  async manualSave(): Promise<boolean> {
    if (this.coordinator.snapshot.saveState === 'clean' && this.state.activePath) {
      const reconciliation = await this.coordinator.reconcileExternalChange()
      if (await this.followDisk(reconciliation)) return true
      if (reconciliation.kind === 'conflict') return false
    }
    return this.coordinator.flush('manual')
  }

  /** Saves the open document. It stays open behind the documents screen, so it is not left. */
  async saveForDocumentsScreen(): Promise<boolean> {
    return this.coordinator.flush('documents-screen')
  }

  async retrySave(): Promise<boolean> {
    const saved = await this.coordinator.retry()
    if (saved && this.state.closeBlocked) {
      await this.nameDocument({ leaving: true })
      // Typing during the rename gives up the close, which would lose that text.
      if (this.state.closeBlocked) await this.window.close()
    }
    return saved
  }

  /**
   * Creates an empty document and opens it, in `folder`, or next to the open document if there is
   * none. `null` is the top of the workspace. If an untouched new document is open there, it only
   * gets the caret.
   */
  async createDocument(folder?: RelativePath | null): Promise<boolean> {
    // A double click asks twice, and wants one document.
    this.creating ??= this.startDocument(folder).finally(() => (this.creating = undefined))
    return this.creating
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
    return this.organize(() => this.relocateEntry('rename', from, to))
  }

  async moveEntry(from: string, to: string): Promise<boolean> {
    return this.organize(() => this.relocateEntry('move', from, to))
  }

  async trashEntry(path: string): Promise<boolean> {
    return this.organize(() => this.moveToTrash(path))
  }

  /** Waits for a document that is loading. If that fails, the one before it stays open. */
  private async organize(change: () => Promise<boolean>): Promise<boolean> {
    await this.documentLoad
    return this.afterEntryChanges(change)
  }

  private async moveToTrash(path: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    const { activePath } = this.state
    const affectsActive = Boolean(activePath && isWithin(activePath, path))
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
        if (affectsActive) await this.closeDocument()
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
    const stem = nameOf(path).replace(/\.md$/iu, '')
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
      await this.showTitle(workspace)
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
      if (!this.unstoredSettings.has(setting)) this.applySettings({ [setting]: stored[setting] })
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
      const { saveState, error } = this.coordinator.snapshot
      const entries = this.withDateOfOpenDocument(snapshot.entries)
      this.patch({
        entries,
        skippedPaths: snapshot.skipped,
        recentDocuments: this.recentDocumentsIn(entries),
        screen: this.screenAfterScan(),
        // The tree says nothing about why the text could not be saved.
        error: saveState === 'failed' || saveState === 'conflicted' ? error : undefined,
      })
    } catch (error) {
      if (request < this.scanApplied) return
      this.scanApplied = request
      this.patch({ screen: 'fatal-workspace-error', error: normalizeAppError(error) })
    }
  }

  private screenAfterScan(): ApplicationScreen {
    const { activePath, screen } = this.state
    if (!activePath) return this.workspaceLoad === 'done' ? 'workspace-empty' : 'workspace-opening'
    if (screen === 'document-loading') return screen
    return this.prepared?.mode === 'read-only-unsupported'
      ? 'document-read-only'
      : 'document-editable'
  }

  /** The watcher does not report a window's own saves, so its entry can have an older date. */
  private withDateOfOpenDocument(entries: TreeEntry[]): TreeEntry[] {
    const { clean } = this.coordinator
    if (!clean) return entries
    const { modifiedNs } = clean.snapshot
    return entries.map((entry) =>
      entry.path === clean.path && BigInt(entry.modifiedNs ?? 0) < BigInt(modifiedNs)
        ? { ...entry, modifiedNs }
        : entry,
    )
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
        if (error.code !== 'NOT_FOUND') openFailure = couldNotOpen(`“${displayPath(path)}”`, error)
      }
    }
    // It may have become unavailable meanwhile, and the screen says so.
    if (this.workspaceUnavailable) return
    this.workspaceLoad = 'done'
    // One that can be read without being listed is not a document of the workspace any more. Its
    // name may only differ in letter case now, which many volumes ignore.
    if (snapshot && this.state.entries.some((entry) => entry.path === path)) {
      this.patch({ screen: 'document-loading', activePath: snapshot.path })
      const loaded = this.loadSnapshot(snapshot, false)
      this.documentLoad = Promise.allSettled([loaded])
      await loaded
      // No other window had it before this one.
      if (this.autoOpen && this.unnamed) this.unnamed.ours = true
    } else {
      this.patch({ screen: 'workspace-empty', openFailure })
      await this.refreshRecentDocuments()
    }
  }

  private async startDocument(folder?: RelativePath | null): Promise<boolean> {
    const { recoveryDraft: known } = this.state
    // One that is still loading would take the place of the new one, with what is typed there.
    await this.documentLoad
    const { workspace, activePath, recoveryDraft } = this.state
    if (!workspace) return false
    // It came with the document that was loading, and the writer has to decide about it first.
    if (recoveryDraft && recoveryDraft !== known) return false
    const { unnamed } = this
    const untouched =
      unnamed?.hadText === false && activePath && this.isShown(activePath) ? activePath : undefined
    if (untouched && (folder === undefined || folder === parentOf(untouched))) {
      this.editor.focus()
      return true
    }
    if (activePath && !(await this.leaveDocument('switch'))) return false
    const parent = folder === undefined && activePath ? parentOf(activePath) : (folder ?? null)
    try {
      const snapshot = await withFreeName(parent, temporaryName, (path) =>
        this.filesystem.createDocument(workspace.id, path),
      )
      await this.storeTemporaryName(snapshot.path, snapshot, false)
      await this.refreshTree()
      if (await this.loadSnapshot(snapshot, true, { hadText: false, ours: true })) {
        if (untouched && unnamed?.hadText === false) await this.removeUntouched(untouched)
        return true
      }
      await this.removeUntouched(snapshot.path)
    } catch (error) {
      // That screen already says what is wrong with the workspace.
      if (!this.workspaceUnavailable) this.patch({ error: normalizeAppError(error) })
    }
    return false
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
      // The document before it is still there, and can be saved, renamed or trashed.
      this.patch({
        screen: 'fatal-workspace-error',
        error: normalizeAppError(error),
        activePath: this.snapshot?.path,
        diagnostics: this.prepared?.mode === 'editable' ? [] : (this.prepared?.diagnostics ?? []),
      })
      return false
    }
  }

  private async loadSnapshot(
    snapshot: FileSnapshot,
    focus: boolean,
    newDocument?: TemporarilyNamed,
  ): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    // A reload of the same document keeps its prompt, so an open dialog does not flash.
    if (this.state.recoveryDraft && this.state.recoveryDraft.path !== snapshot.path)
      this.patch({ recoveryDraft: undefined })
    let prepared = await prepareDocument(snapshot.bytes)
    // The writer may have typed on in the open document while the new one was created. From here on
    // nothing may come between this and the editor getting the new one.
    if (newDocument && !(await this.coordinator.flush('switch'))) return false
    const reloaded = this.snapshot?.path === snapshot.path
    this.snapshot = snapshot
    this.prepared = prepared
    let metadata: DocumentMetadata | null | undefined
    try {
      if (!newDocument) metadata = await this.metadata.getDocumentState(workspace.id, snapshot.path)
    } catch (error) {
      this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
    }
    const unnamed = newDocument ?? (await this.readTemporaryName(workspace, snapshot))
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
      this.unnamed = unnamed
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
      this.unnamed = undefined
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
    await this.showTitle(workspace, snapshot.path)
    return true
  }

  /** Names the document at `path` in the window title, or only the workspace without one. */
  private async showTitle(workspace: WorkspaceDescriptor, path?: RelativePath): Promise<void> {
    const document = path === undefined ? [] : [displayPath(nameOf(path))]
    await this.window.setTitle([...document, workspace.displayName, 'Wordyful'].join(' — '))
  }

  /** Leaves the window without a document. */
  private async closeDocument(): Promise<void> {
    this.coordinator.deactivate()
    this.prepared = undefined
    this.snapshot = undefined
    this.unnamed = undefined
    this.patch({ activePath: undefined, screen: 'workspace-empty', diagnostics: [] })
    if (this.state.workspace) await this.showTitle(this.state.workspace)
  }

  /** Saves the open document and names it. False if its text could not be saved. */
  private async leaveDocument(reason: 'switch' | 'close'): Promise<boolean> {
    if (!(await this.coordinator.flush(reason))) return false
    await this.nameDocument({ leaving: true })
    // Text typed during the rename is not saved yet.
    return this.coordinator.snapshot.saveState === 'clean' || this.coordinator.flush(reason)
  }

  /** Whether the editor has text, or may have it. */
  private get hasText(): boolean {
    const serialized = this.editor.serialize()
    return !serialized.ok || serialized.markdown.trim() !== ''
  }

  /**
   * Replaces the temporary name of the open document with an automatic one, if its opening is
   * complete or the writer is leaving. A rename that fails is not reported: the document keeps
   * its temporary name, and the next save tries again.
   */
  private async nameDocument({ leaving }: { leaving: boolean }): Promise<void> {
    await this.afterEntryChanges(async () => {
      const { unnamed } = this
      const { workspace, activePath } = this.state
      const { clean } = this.coordinator
      if (!workspace || !unnamed?.ours || !clean || clean.path !== activePath) return
      const opening = automaticName(clean.markdown, this.editor.endsInEmptyBlock())
      if (opening && (leaving || opening.complete)) {
        try {
          await this.relocate(workspace, activePath, () =>
            withFreeName(parentOf(activePath), opening.name, async (path) => {
              if (path !== activePath)
                await this.filesystem.renameEntry(workspace.id, activePath, path)
              return path
            }),
          )
        } catch {
          // It keeps its temporary name.
        }
      }
      // Only a save changes the file. Another window may have stored that the document had text.
      if (!leaving && this.unnamed === unnamed)
        await this.storeTemporaryName(activePath, clean.snapshot, unnamed.hadText)
    })
  }

  /**
   * Deletes a document that never had text, after another one was opened. Nobody asked for that, so
   * the file stays whenever something is in the way.
   */
  private async removeUntouched(path: RelativePath): Promise<void> {
    await this.afterEntryChanges(async () => {
      const workspace = this.state.workspace
      if (!workspace || path === this.state.activePath) return
      try {
        // Another window may have had text in it, or another file may have its path by now.
        const file = await this.filesystem.readDocument(workspace.id, path)
        if ((await this.readTemporaryName(workspace, file))?.hadText !== false) return
        // Text that a window could not save is there.
        if (await this.metadata.getRecoveryDraft(workspace.id, path)) return
        await this.filesystem.removeEmptyDocument(workspace.id, path)
        await this.metadata.deleteEntryState(workspace.id, path)
      } catch {
        return
      }
      await this.readRecentPaths(workspace)
      await this.refreshTree()
    })
  }

  private async readTemporaryName(
    workspace: WorkspaceDescriptor,
    snapshot: FileSnapshot,
  ): Promise<TemporarilyNamed | undefined> {
    try {
      const stored = await this.metadata.getTemporaryName(workspace.id, snapshot.path)
      // Another file may have taken the path since, and its name is not known to be temporary.
      if (stored?.contentHash === snapshot.contentHash && stored.modifiedNs === snapshot.modifiedNs)
        return { hadText: stored.hadText, ours: false }
    } catch {
      this.patch({ metadataDegraded: true })
    }
    return undefined
  }

  private async storeTemporaryName(
    path: RelativePath,
    { contentHash, modifiedNs }: FileSnapshot,
    hadText: boolean,
  ): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    try {
      await this.metadata.setTemporaryName(workspace.id, path, { contentHash, modifiedNs, hadText })
    } catch {
      this.patch({ metadataDegraded: true })
    }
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
        if (this.unnamed) this.unnamed.hadText = true
      }
    } catch (error) {
      this.patch({ metadataDegraded: true, error: normalizeAppError(error, 'DATABASE_FAILED') })
    }
  }

  /**
   * Runs `change` once those before it are done, so that it finds the paths they leave. A rename
   * can come from a save, at any time.
   */
  private async afterEntryChanges<Result>(change: () => Promise<Result>): Promise<Result> {
    const changing = this.entryChanges.then(change)
    this.entryChanges = changing.catch(() => {})
    return changing
  }

  private async relocateEntry(kind: 'rename' | 'move', from: string, to: string): Promise<boolean> {
    const workspace = this.state.workspace
    if (!workspace) return false
    const { activePath } = this.state
    if (activePath && isWithin(activePath, from) && !(await this.coordinator.flush(kind)))
      return false
    try {
      await this.relocate(workspace, from, async () => {
        if (kind === 'rename') await this.filesystem.renameEntry(workspace.id, from, to)
        else await this.filesystem.moveEntry(workspace.id, from, to)
        return to
      })
      return true
    } catch (error) {
      this.patch({ error: normalizeAppError(error) })
      return false
    }
  }

  /** Has the open document, the metadata and the tree follow an entry that `move` gives a new path. */
  private async relocate(
    workspace: WorkspaceDescriptor,
    from: RelativePath,
    move: () => Promise<RelativePath>,
  ): Promise<void> {
    this.mutationInProgress = true
    try {
      await this.coordinator.changeEntry(async () => {
        const to = await move()
        const { activePath } = this.state
        // The text gave it the name that it already had, or it has another one now.
        if (from === activePath && (to === from || nameOf(to) !== nameOf(from)))
          this.unnamed = undefined
        try {
          if (to === from) await this.metadata.setTemporaryName(workspace.id, from, null)
          else await this.metadata.moveDocumentState(workspace.id, from, to)
        } catch {
          this.patch({ metadataDegraded: true })
        }
        if (activePath && isWithin(activePath, from)) {
          const path = `${to}${activePath.slice(from.length)}`
          this.coordinator.updatePath(path)
          if (this.snapshot) this.snapshot.path = path
          this.patch({ activePath: path })
          await this.showTitle(workspace, path)
        }
      })
      // Shown once the tree has the new paths too.
      await this.readRecentPaths(workspace)
      await this.refreshTree()
    } finally {
      this.mutationInProgress = false
    }
  }

  /**
   * Changes a setting of the open workspace, now and for when it is next opened. If the change
   * cannot be stored, it lasts until the window closes and metadata shows as degraded.
   */
  private async changeSetting<Setting extends keyof WorkspaceSettings>(
    setting: Setting,
    value: WorkspaceSettings[Setting],
  ): Promise<void> {
    const workspace = this.state.workspace
    if (!workspace) return
    this.applySettings({ [setting]: value })
    // Changes are stored one after another, so that the last one made is the one that stays.
    this.settingChanges[setting] = this.settingChanges[setting].then(async () => {
      try {
        await this.metadata.setWorkspaceState(workspace.id, { [setting]: value })
        if (!this.unstoredSettings.delete(setting) || this.unstoredSettings.size > 0) return
        this.patch({ metadataDegraded: this.coordinator.snapshot.metadataDegraded })
      } catch {
        this.unstoredSettings.add(setting)
        this.patch({ metadataDegraded: true })
      }
    })
    await this.settingChanges[setting]
  }

  private applySettings(settings: Partial<WorkspaceSettings>): void {
    if (settings.typewriterEnabled !== undefined)
      this.editor.setTypewriterMode(settings.typewriterEnabled)
    this.patch(settings)
  }

  private watchWorkspace(workspace: WorkspaceDescriptor): void {
    this.unsubscribeWatch()
    this.unsubscribeWatch = this.filesystem.watch(
      workspace.id,
      (event) => void this.handleWorkspaceEvent(event),
      (status) => this.patch({ liveUpdatesUnavailable: status === 'unavailable' }),
    )
  }

  /** Shows what is on disk now, if that is another text or nothing. Returns whether it did. */
  private async followDisk(reconciliation: ReconcileResult): Promise<boolean> {
    if (reconciliation.kind === 'reload') {
      await this.loadSnapshot(reconciliation.snapshot, false)
      this.patch({ externalReloaded: true })
    } else if (reconciliation.kind === 'gone') await this.closeDocument()
    else return false
    return true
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
      await this.followDisk(await this.coordinator.reconcileExternalChange())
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
    // A content change only alters a date in the tree; the watcher reports other changes as their
    // own events, and pairs every content-changed with a rescan-required from the same batch.
    if (event.type !== 'content-changed' && !this.scanQueued) {
      this.scanQueued = true
      queueMicrotask(() => {
        this.scanQueued = false
        // In the middle of a rename the tree would already have a path that the document has not.
        void this.entryChanges
          .then(() => this.refreshTree())
          .then(() => this.closeRemovedDocument())
      })
    }
  }

  /** Another window removes a document that stayed empty while this one may still show it. */
  private async closeRemovedDocument(): Promise<void> {
    const { activePath, entries } = this.state
    const empty = this.coordinator.clean?.snapshot.sizeBytes === 0
    if (!empty || this.mutationInProgress || this.workspaceUnavailable) return
    if (!entries.some(({ path }) => path === activePath)) await this.reconcileActiveDocument()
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

  private patch(patch: Partial<ApplicationState>): void {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((listener) => listener(this.current))
  }
}
