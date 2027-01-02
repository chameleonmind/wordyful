import type { MarkdownDiagnostic, MarkdownEnvelope } from './markdown'

export type WorkspaceId = string
export type RelativePath = string
export type ContentHash = string
export type EntryKind = 'document' | 'directory'
export type SaveState = 'clean' | 'dirty' | 'scheduled' | 'saving' | 'failed' | 'conflicted'

export type AppErrorCode =
  | 'CANCELLED'
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'PERMISSION_DENIED'
  | 'UNSUPPORTED_CONTENT'
  | 'EXTERNAL_CONFLICT'
  | 'READ_FAILED'
  | 'WRITE_FAILED'
  | 'DATABASE_FAILED'
  | 'PLATFORM_UNAVAILABLE'

export interface AppError {
  code: AppErrorCode
  message: string
  detail?: string
  path?: RelativePath
}

export interface WorkspaceDescriptor {
  id: WorkspaceId
  displayName: string
  displayPath: string
}

export interface TreeEntry {
  path: RelativePath
  kind: EntryKind
  name: string
  parentPath: RelativePath | null
  /**
   * When a document was last changed, as in `FileSnapshot`. Folders have none, and neither does a
   * document that could only be listed.
   */
  modifiedNs: string | null
}

export interface TreeSnapshot {
  entries: TreeEntry[]
  /**
   * Paths of the items that could not be read. For display only: a name that is not valid
   * Unicode is approximated. An unreadable folder stays in `entries`, without its contents,
   * if its own name could be read.
   */
  skipped: string[]
}

export interface FileSnapshot {
  path: RelativePath
  bytes: Uint8Array
  modifiedNs: string
  sizeBytes: number
  contentHash: ContentHash
}

export interface AtomicWriteRequest {
  workspaceId: WorkspaceId
  path: RelativePath
  bytes: Uint8Array
  expectedHash: ContentHash
  revision: number
}

export type ExternalSaveResult =
  { kind: 'workspace'; snapshot: FileSnapshot } | { kind: 'external'; displayPath: string }

export type WorkspaceEvent =
  | { type: 'created'; path: RelativePath; kind: EntryKind }
  | { type: 'removed'; path: RelativePath; kind: EntryKind }
  | { type: 'renamed'; from: RelativePath; to: RelativePath; kind: EntryKind }
  | { type: 'content-changed'; path: RelativePath; modifiedNs: string; sizeBytes: number }
  | { type: 'rescan-required' }
  | { type: 'root-unavailable'; reason: 'missing' | 'permission' | 'watcher-error' }

export type Unsubscribe = () => void

/**
 * Whether a watch started. `unavailable` means changes made outside Wordyful will not be
 * reported, as on some network or external volumes or once the OS runs out of watches.
 */
export type WatchStatus = 'live' | 'unavailable'

export interface WorkspaceFilesystem {
  openWorkspace(): Promise<WorkspaceDescriptor | null>
  reopenWorkspace(path: string): Promise<WorkspaceDescriptor>
  scan(workspaceId: WorkspaceId): Promise<TreeSnapshot>
  readDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot>
  createDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot>
  createDirectory(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  renameEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void>
  moveEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void>
  trashEntry(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  /** Deletes a document without the Trash. Rejects unless it is a file of 0 bytes. */
  removeEmptyDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  /** False where documents cannot be handed to another app, as in a browser. */
  readonly canOpenInDefaultEditor: boolean
  /** Opens the document as it is on disk in the app the system uses for its type. */
  openInDefaultEditor(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  atomicWrite(request: AtomicWriteRequest): Promise<FileSnapshot>
  saveCopy(
    workspaceId: WorkspaceId,
    bytes: Uint8Array,
    suggestedName: string,
  ): Promise<ExternalSaveResult | null>
  /**
   * Reports changes under the workspace to `listener`. Calls `onStatus` once the watch has
   * started or failed to start, before any scan requested after this call completes. Such a
   * scan must not miss a change made in between, and a watch that fails to start must never
   * fail it. A document `atomicWrite` saved need not be reported while it still holds the
   * saved bytes; any other content it then holds, including another window's save, is.
   */
  watch(
    workspaceId: WorkspaceId,
    listener: (event: WorkspaceEvent) => void,
    onStatus: (status: WatchStatus) => void,
  ): Unsubscribe
}

/** The choices that apply to one workspace and every document in it. */
export interface WorkspaceSettings {
  /** The line being typed stays at a fixed height in the window. */
  typewriterEnabled: boolean
  /** The title bar fades out while the writer types. */
  titleBarFadeEnabled: boolean
  documentSort: DocumentSort
}

/** How the documents in a folder are sorted: by name, or with the last changed one first. */
export type DocumentSort = 'name' | 'changed'

/** What applies until the writer chooses otherwise, or when the settings cannot be read. */
export const defaultWorkspaceSettings: Readonly<WorkspaceSettings> = {
  typewriterEnabled: true,
  titleBarFadeEnabled: true,
  documentSort: 'name',
}

export interface WorkspaceState extends WorkspaceSettings {
  lastDocumentPath: RelativePath | null
}

export interface DocumentMetadata {
  path: RelativePath
  cursorAnchor: number
  cursorHead: number
  scrollTop: number
  wordCount: number
  readingTimeMinutes: number
  lastKnownHash: ContentHash
  lastModifiedNs: string
  sizeBytes: number
  lastOpenedAt: string
  updatedAt: string
}

/**
 * That a document still has its temporary name. The hash and the time are those of the file as
 * Wordyful last wrote it. If the file at the path has others, it may be another document.
 */
export interface TemporaryName {
  contentHash: ContentHash
  modifiedNs: string
  /** Whether the document has, or ever had, text. */
  hadText: boolean
}

export interface RecoveryDraft {
  path: RelativePath
  baseHash: ContentHash
  markdownBytes: Uint8Array
  createdAt: string
  updatedAt: string
}

export interface RecentWorkspace {
  canonicalPath: string
  displayName: string
  /** When it was last used: when it was opened, or when its window last got focus. */
  lastOpenedAt: string
  available: boolean
}

export interface MetadataRepository {
  migrate(workspaceId: WorkspaceId): Promise<void>
  getWorkspaceState(workspaceId: WorkspaceId): Promise<WorkspaceState>
  /** A `lastDocumentPath` also becomes the first of the recent documents. */
  setWorkspaceState(workspaceId: WorkspaceId, patch: Partial<WorkspaceState>): Promise<void>
  /**
   * The documents that were open, the last used one first. Some may be gone by now, so there are
   * more than a list needs.
   */
  listRecentDocuments(workspaceId: WorkspaceId): Promise<RelativePath[]>
  getDocumentState(workspaceId: WorkspaceId, path: RelativePath): Promise<DocumentMetadata | null>
  upsertDocumentState(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void>
  getTemporaryName(workspaceId: WorkspaceId, path: RelativePath): Promise<TemporaryName | null>
  /** `null` means that the name of the document is not temporary any more. */
  setTemporaryName(
    workspaceId: WorkspaceId,
    path: RelativePath,
    name: TemporaryName | null,
  ): Promise<void>
  /**
   * Also keeps the last used document, if it is the entry or inside it. A document that gets another
   * name, and not only another folder, no longer has a temporary one.
   */
  moveDocumentState(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void>
  deleteEntryState(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  getRecoveryDraft(workspaceId: WorkspaceId, path: RelativePath): Promise<RecoveryDraft | null>
  upsertRecoveryDraft(workspaceId: WorkspaceId, draft: RecoveryDraft): Promise<void>
  commitSuccessfulSave(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void>
  discardRecoveryDraft(workspaceId: WorkspaceId, path: RelativePath): Promise<void>
  /** The last used workspace first. */
  listRecentWorkspaces(): Promise<RecentWorkspace[]>
  forgetRecentWorkspace(path: string): Promise<void>
}

export type CloseDecision = 'close' | 'cancel'

export interface WindowAdapter {
  /** Resolves once the window exists; rejects with an `AppError` when it cannot be created. */
  openWorkspaceWindow(): Promise<void>
  setTitle(title: string): Promise<void>
  close(): Promise<void>
  /** Moves the window with the pointer until its button, which has to be down, is released. */
  startDragging(): Promise<void>
  /**
   * Says whether the system draws its window buttons over the left end of the title bar: once it
   * is known, and whenever it changes. Only macOS does, and not in full screen.
   */
  onControlsInTitleBar(handler: (inTitleBar: boolean) => void): Unsubscribe
  /** Fades those buttons in or out. Hidden ones cannot be clicked. */
  setControlsVisible(visible: boolean, durationMs: number): Promise<void>
  onBlur(handler: () => void): Unsubscribe
  /**
   * Runs `handler` before the window closes and before the app quits. `cancel` prevents either.
   * The window can stay open after `close`: before the app quits, every window has to agree, and
   * may be asked again.
   */
  requestClose(handler: () => Promise<CloseDecision>): Unsubscribe
}

/** How an item of the menu looks, or the control for the same command in the formatting bar. */
export interface MenuItemLook {
  enabled: boolean
  /** A check mark for `active`, a dash for `mixed`. */
  state: FormattingState
  /** Why the item is dimmed. */
  tooltip: string | null
}

/** Undo and Redo. The system lists them in the Edit menu, so `formattingItems` has neither. */
export type HistoryId = 'undo' | 'redo'

/** `formatting-bar` shows the formatting bar. Neither that nor `new-document` is for the text. */
export type MenuItemId = FormattingId | HistoryId | 'formatting-bar' | 'new-document'

export type MenuState = Record<MenuItemId, MenuItemLook>

/**
 * The items of our own in the menu bar of the system: the Format menu, Undo and Redo in the Edit
 * menu, and New Document in the File menu. Only macOS has one.
 */
export interface MenuBar {
  /** Has the items look like this whenever this window is in front. Until then they are dimmed. */
  show(state: MenuState): Promise<void>
  /** Runs `handler` when the writer chooses an item while this window is in front. */
  onChoose(handler: (id: MenuItemId) => void): Unsubscribe
}

/**
 * Undo and redo in the text fields of the page, such as the one for a link. Only the field that was
 * used last has a history. The document is not one of them: `EditorPort` has its own history.
 */
export interface FieldHistory {
  /** Whether there is something to undo or redo. Never without the focus in a text field. */
  can(id: HistoryId): boolean
  /** Does nothing without the focus in a text field. */
  run(id: HistoryId): void
  /** What `can` returns may have changed. As with the editor, ask once a frame at most. */
  onChange(listener: () => void): Unsubscribe
}

export interface Scheduler {
  /** Milliseconds on the clock that `setTimer` delays are measured against. */
  now(): number
  /** Runs `callback` once after `delay` milliseconds. The result is only for `clearTimer`. */
  setTimer(callback: () => void, delay: number): unknown
  clearTimer(handle: unknown): void
  /** Runs `callback` once, just before the next paint. */
  nextFrame(callback: () => void): void
}

// Editor port: implemented by the Milkdown adapter; nothing past it sees ProseMirror objects.

export interface TextSelection {
  anchor: number
  head: number
}

export type EditorLoad =
  | {
      mode: 'editable'
      documentId: string
      markdown: string
      selection?: TextSelection
    }
  | {
      mode: 'read-only-unsupported'
      source?: string
      diagnostics: MarkdownDiagnostic[]
    }

/**
 * Turns the format off if all of the selected text has it, and otherwise gives it to all of the
 * text. Text in a code block stays as it is. At a caret this is about the text typed next.
 */
export interface MarkCommand {
  type: 'toggle-strong' | 'toggle-emphasis' | 'toggle-inline-code'
}

/** Changes the style of every block with selected text, or nothing if one of them does not allow it. */
export type BlockCommand =
  /**
   * `paragraph` takes away one style at a time, from the innermost. `blockquote` turns a quote off
   * again, and joins text to a quote right next to it.
   */
  | {
      type: 'set-block'
      block: 'paragraph' | 'heading' | 'blockquote' | 'code'
      level?: 1 | 2 | 3
    }
  /**
   * Turns the list off if all selected text is in this kind of list. Otherwise the lists of the
   * other kind are switched, and each block outside a list becomes an item.
   */
  | { type: 'toggle-bullet-list' | 'toggle-ordered-list' }

export type EditorCommand =
  | MarkCommand
  /**
   * Links the selected text, or changes the link the selection is in. An empty `href` removes the
   * link. Without `title`, an existing link keeps the one it has.
   */
  | { type: 'set-link'; href: string; title?: string }
  | BlockCommand
  | { type: 'insert-thematic-break' | 'undo' | 'redo' }

/** Whether the selected text has something. `mixed` means that only part of it does. */
export type FormattingState = 'active' | 'inactive' | 'mixed'

/** The commands that controls offer. `formattingItems` has their names. */
export type FormattingId =
  | 'paragraph'
  | 'heading-1'
  | 'heading-2'
  | 'heading-3'
  | 'quote'
  | 'bullet-list'
  | 'numbered-list'
  | 'code-block'
  | 'bold'
  | 'italic'
  | 'inline-code'
  | 'link'
  | 'horizontal-rule'

/** Where a piece of text is in the window, in CSS pixels. */
export interface TextCoordinates {
  left: number
  top: number
  bottom: number
}

/** The lines at both ends of the selected text. Without any, both are the line with the caret. */
export interface SelectionLines {
  /** `left` is where the selected text begins in the line. */
  first: TextCoordinates
  last: TextCoordinates
  /** The one in which the writer stopped selecting. */
  stoppedIn: 'first' | 'last'
}

/** The writer wants to link text and has to be asked where the link should point. */
export interface LinkRequest {
  /** Where the link points now, or `null` if the text is not linked yet. */
  href: string | null
}

/**
 * `serializer-error` means the editor holds content it could not turn into Markdown. That
 * content exists nowhere else, so callers must not treat it as saved.
 */
export type SerializeResult =
  | { ok: true; markdown: string }
  | { ok: false; reason: 'read-only' }
  | { ok: false; reason: 'serializer-error'; detail: string }

export interface EditorPort {
  mount(root: HTMLElement): Promise<void>
  /** Rejects when the editor cannot be created; the port is then empty and read-only. */
  load(input: EditorLoad): Promise<void>
  /** Never throws: a failure to serialize is returned. */
  serialize(): SerializeResult
  /** Whether the last block is empty, as after Enter. `serialize` leaves such a block out. */
  endsInEmptyBlock(): boolean
  focus(): void
  /**
   * The scroll position to store, or 0 without an editable document. It is never negative, and
   * only `restoreScrollTop` can read it: it does not depend on typewriter mode or on the height of
   * the window, so that it brings back the same text after either has changed.
   */
  getScrollTop(): number
  /** Takes a position from `getScrollTop`. */
  restoreScrollTop(value: number): void
  /**
   * Turning the mode on takes the line with the caret to its place, without a keystroke. Turning it
   * off leaves the visible text where it is, as far as the ends of the document allow.
   */
  setTypewriterMode(enabled: boolean): void
  getSelection(): TextSelection
  /** Where the selection is in the window now, or undefined if it cannot be measured. */
  getSelectionLines(): SelectionLines | undefined
  /**
   * Whether commands from outside the editor act on the text now: it can be changed, it or its
   * controls have the focus in the window, which may be in the background, and no text is being
   * composed.
   */
  acceptsCommands(): boolean
  /**
   * Says whether controls outside the editor have the focus on behalf of the text. They count as
   * part of it then, and the selected text is highlighted, because the selection is not drawn.
   */
  setControlsFocused(focused: boolean): void
  /**
   * Runs the shortcut for formatting, undo or redo that this key press is, as if it were pressed in
   * the text. Returns false for any other key, and for a command that is unavailable.
   */
  runShortcut(event: KeyboardEvent): boolean
  /**
   * Whether the selected text has the style or format of this command, or is in a link. `active`
   * means that the command turns bold, italic or inline code off, and takes the text one level out
   * of a quote or a list. Of nested quotes and lists only the innermost counts, because it has to be
   * turned off first. A paragraph is only `active` outside all of them.
   */
  commandState(command: EditorCommand): FormattingState
  /**
   * Why `execute` would refuse this command now, in words for the writer, or undefined if it would
   * not. A command that has nothing to change, like a heading that is one already, is not refused.
   */
  unavailableReason(command: EditorCommand): string | undefined
  execute(command: EditorCommand): { applied: boolean; reason?: string }
  onChange(listener: (event: { revision: number }) => void): Unsubscribe
  /**
   * The writer typed or deleted text. Pasting, cutting, dragging, undoing and formatting do not
   * count.
   */
  onTyping(listener: () => void): Unsubscribe
  /**
   * The writer selected text with the pointer, and released the button. After a double-click this
   * takes a moment longer, because a third click may follow.
   */
  onPointerSelection(listener: () => void): Unsubscribe
  /**
   * The writer went on from the selection: typed, pressed a mouse button in the text, or changed the
   * text or the selection otherwise. Commands, undo and redo only count if they leave a caret in place
   * of selected text, apart from a horizontal rule, which takes the caret to other text. This also
   * happens when another document or version is loaded.
   */
  onSelectionDone(listener: () => void): Unsubscribe
  /**
   * What `acceptsCommands`, `commandState` and `unavailableReason` return may have changed. This
   * happens on almost every keystroke, so ask for them once a frame at most.
   */
  onCommandStateChange(listener: () => void): Unsubscribe
  /** Asks for the formatting bar, as its shortcut does. Returns false if there is no text to edit. */
  requestFormattingBar(): boolean
  onFormattingBarRequest(listener: () => void): Unsubscribe
  /**
   * Asks where a link should point, as the link shortcut does. Returns false if there is nothing to
   * link.
   */
  requestLink(): boolean
  /**
   * Answer a request with the `set-link` command or `cancelLinkRequest`. The listener gets `null`
   * once it is over, which also happens when another document or version is loaded.
   */
  onLinkRequest(listener: (request: LinkRequest | null) => void): Unsubscribe
  /** Does nothing without an open request. */
  cancelLinkRequest(): void
  /** Where the text of the open request is now. It moves when the editor scrolls or resizes. */
  getLinkCoordinates(): TextCoordinates | undefined
  destroy(): Promise<void>
}

export interface EditableDocumentSession {
  workspaceId: WorkspaceId
  path: RelativePath
  envelope: MarkdownEnvelope
  baseSnapshot: FileSnapshot
  revision: number
}

export function isAppError(value: unknown): value is AppError {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AppError>
  return typeof candidate.code === 'string' && typeof candidate.message === 'string'
}

export function normalizeAppError(
  value: unknown,
  fallback: AppErrorCode = 'WRITE_FAILED',
): AppError {
  if (isAppError(value)) return value
  return {
    code: fallback,
    message: 'The operation could not be completed.',
    detail: value instanceof Error ? value.message : String(value),
  }
}
