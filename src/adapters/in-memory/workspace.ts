import { nameOf, parentOf } from '../../domain/entry-names'
import { hashBytes } from '../../domain/markdown'

import type {
  AtomicWriteRequest,
  FileSnapshot,
  RelativePath,
  TreeEntry,
  TreeSnapshot,
  WatchStatus,
  WorkspaceDescriptor,
  WorkspaceEvent,
  WorkspaceFilesystem,
  WorkspaceId,
} from '../../domain/contracts'

interface MemoryDocument {
  bytes: Uint8Array
  modifiedNs: string
}

const cloneBytes = (bytes: Uint8Array) => bytes.slice()

function appError(
  code: 'INVALID_PATH' | 'NOT_FOUND' | 'ALREADY_EXISTS' | 'EXTERNAL_CONFLICT',
  message: string,
  path?: string,
) {
  return { code, message, path }
}

function normalizePath(path: string): RelativePath {
  if (
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))
  )
    throw appError('INVALID_PATH', 'Choose a valid path inside the workspace.', path)
  return path
}

export class InMemoryWorkspaceFilesystem implements WorkspaceFilesystem {
  readonly descriptor: WorkspaceDescriptor
  /** While false, a new watch fails to start, as one can on some volumes. */
  watchAvailable = true
  /** While true, the app offers to open documents elsewhere, as on the desktop. */
  canOpenInDefaultEditor = false
  /** Folders whose contents a scan cannot read, as when permission is missing. */
  readonly unreadableDirectories = new Set<RelativePath>()
  private readonly documents = new Map<RelativePath, MemoryDocument>()
  private readonly directories = new Set<RelativePath>()
  private readonly listeners = new Set<(event: WorkspaceEvent) => void>()
  /** The time of the last change, in nanoseconds. Each change is later than the one before. */
  private clock = 0n
  private readonly now: () => number

  constructor(input?: {
    id?: string
    displayName?: string
    displayPath?: string
    documents?: Record<string, Uint8Array>
    directories?: string[]
    /** The time in milliseconds. It stands still unless this is given. */
    now?: () => number
  }) {
    this.now = input?.now ?? (() => 0)
    this.descriptor = {
      id: input?.id ?? 'memory-workspace',
      displayName: input?.displayName ?? 'Manuscript',
      displayPath: input?.displayPath ?? '~/Documents/Manuscript',
    }
    for (const directory of input?.directories ?? []) this.directories.add(normalizePath(directory))
    for (const [path, bytes] of Object.entries(input?.documents ?? {})) {
      const normalized = normalizePath(path)
      this.documents.set(normalized, { bytes: cloneBytes(bytes), modifiedNs: this.nextTimestamp() })
      let parent = parentOf(normalized)
      while (parent) {
        this.directories.add(parent)
        parent = parentOf(parent)
      }
    }
  }

  async openWorkspace(): Promise<WorkspaceDescriptor> {
    return { ...this.descriptor }
  }

  async reopenWorkspace(): Promise<WorkspaceDescriptor> {
    return { ...this.descriptor }
  }

  async scan(workspaceId: WorkspaceId): Promise<TreeSnapshot> {
    this.assertWorkspace(workspaceId)
    const skipped = [...this.unreadableDirectories].filter((path) => this.directories.has(path))
    const readable = ({ path }: TreeEntry) =>
      !skipped.some((directory) => path.startsWith(`${directory}/`))
    const entries = [
      ...[...this.directories].map((path): TreeEntry => ({
        path,
        kind: 'directory',
        name: nameOf(path),
        parentPath: parentOf(path),
        modifiedNs: null,
      })),
      ...[...this.documents].map(([path, { modifiedNs }]): TreeEntry => ({
        path,
        kind: 'document',
        name: nameOf(path),
        parentPath: parentOf(path),
        modifiedNs,
      })),
    ].filter(readable)
    entries.sort((left, right) => {
      if (left.parentPath !== right.parentPath)
        return (left.parentPath ?? '').localeCompare(right.parentPath ?? '')
      if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
      return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
    })
    return { entries, skipped: skipped.sort() }
  }

  async readDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot> {
    this.assertWorkspace(workspaceId)
    const normalized = normalizePath(path)
    const document = this.documents.get(normalized)
    if (!document) throw appError('NOT_FOUND', 'The document no longer exists.', normalized)
    return this.snapshot(normalized, document)
  }

  async createDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot> {
    this.assertWorkspace(workspaceId)
    const normalized = normalizePath(path)
    this.assertParent(normalized)
    if (this.documents.has(normalized) || this.directories.has(normalized))
      throw appError('ALREADY_EXISTS', 'An item with this name already exists.', normalized)
    if (!/\.md$/iu.test(normalized))
      throw appError('INVALID_PATH', 'Documents must use the .md extension.', normalized)
    const document = { bytes: new Uint8Array(), modifiedNs: this.nextTimestamp() }
    this.documents.set(normalized, document)
    this.changed({ type: 'created', path: normalized, kind: 'document' })
    return this.snapshot(normalized, document)
  }

  async createDirectory(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    this.assertWorkspace(workspaceId)
    const normalized = normalizePath(path)
    this.assertParent(normalized)
    if (this.documents.has(normalized) || this.directories.has(normalized))
      throw appError('ALREADY_EXISTS', 'An item with this name already exists.', normalized)
    this.directories.add(normalized)
    this.changed({ type: 'created', path: normalized, kind: 'directory' })
  }

  async renameEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void> {
    return this.moveEntry(workspaceId, from, to)
  }

  async moveEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void> {
    this.assertWorkspace(workspaceId)
    const source = normalizePath(from)
    const destination = normalizePath(to)
    this.assertParent(destination)
    if (destination.startsWith(`${source}/`))
      throw appError('INVALID_PATH', 'A folder cannot be moved inside itself.', destination)
    if (this.documents.has(destination) || this.directories.has(destination))
      throw appError('ALREADY_EXISTS', 'An item with this name already exists.', destination)

    const document = this.documents.get(source)
    if (document) {
      this.documents.delete(source)
      this.documents.set(destination, document)
      this.changed({ type: 'renamed', from: source, to: destination, kind: 'document' })
      return
    }
    if (!this.directories.has(source))
      throw appError('NOT_FOUND', 'The item no longer exists.', source)
    const movedDirectories = [...this.directories].filter(
      (path) => path === source || path.startsWith(`${source}/`),
    )
    const movedDocuments = [...this.documents.entries()].filter(([path]) =>
      path.startsWith(`${source}/`),
    )
    for (const path of movedDirectories) this.directories.delete(path)
    for (const [path] of movedDocuments) this.documents.delete(path)
    const replacePrefix = (path: string) => `${destination}${path.slice(source.length)}`
    movedDirectories.forEach((path) => this.directories.add(replacePrefix(path)))
    movedDocuments.forEach(([path, value]) => this.documents.set(replacePrefix(path), value))
    this.changed({ type: 'renamed', from: source, to: destination, kind: 'directory' })
  }

  async trashEntry(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    this.assertWorkspace(workspaceId)
    const normalized = normalizePath(path)
    if (this.documents.delete(normalized)) {
      this.changed({ type: 'removed', path: normalized, kind: 'document' })
      return
    }
    if (!this.directories.has(normalized))
      throw appError('NOT_FOUND', 'The item no longer exists.', normalized)
    for (const directory of this.directories)
      if (directory === normalized || directory.startsWith(`${normalized}/`))
        this.directories.delete(directory)
    for (const document of this.documents.keys())
      if (document.startsWith(`${normalized}/`)) this.documents.delete(document)
    this.changed({ type: 'removed', path: normalized, kind: 'directory' })
  }

  async removeEmptyDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    const { sizeBytes } = await this.readDocument(workspaceId, path)
    if (sizeBytes !== 0) throw appError('EXTERNAL_CONFLICT', 'The disk version changed.', path)
    this.documents.delete(path)
    this.changed({ type: 'removed', path, kind: 'document' })
  }

  async openInDefaultEditor(): Promise<void> {}

  async atomicWrite(request: AtomicWriteRequest): Promise<FileSnapshot> {
    this.assertWorkspace(request.workspaceId)
    const path = normalizePath(request.path)
    const current = this.documents.get(path)
    if (!current) throw appError('NOT_FOUND', 'The document no longer exists.', path)
    const currentHash = await hashBytes(current.bytes)
    if (currentHash !== request.expectedHash)
      throw appError('EXTERNAL_CONFLICT', 'The disk version changed.', path)
    current.bytes = cloneBytes(request.bytes)
    current.modifiedNs = this.nextTimestamp()
    // Like the native watcher, which does not report a window's own saves.
    return this.snapshot(path, current)
  }

  async saveCopy(
    workspaceId: WorkspaceId,
    bytes: Uint8Array,
    suggestedName: string,
  ): Promise<{ kind: 'workspace'; snapshot: FileSnapshot }> {
    this.assertWorkspace(workspaceId)
    let path = normalizePath(suggestedName)
    let suffix = 2
    const stem = path.replace(/\.md$/iu, '')
    while (this.documents.has(path) || this.directories.has(path)) path = `${stem} ${suffix++}.md`
    const document = { bytes: cloneBytes(bytes), modifiedNs: this.nextTimestamp() }
    this.documents.set(path, document)
    this.changed({ type: 'created', path, kind: 'document' })
    return { kind: 'workspace', snapshot: await this.snapshot(path, document) }
  }

  watch(
    workspaceId: WorkspaceId,
    listener: (event: WorkspaceEvent) => void,
    onStatus: (status: WatchStatus) => void,
  ): () => void {
    this.assertWorkspace(workspaceId)
    const status: WatchStatus = this.watchAvailable ? 'live' : 'unavailable'
    if (status === 'live') this.listeners.add(listener)
    let active = true
    // A real watch reports its outcome asynchronously.
    queueMicrotask(() => {
      if (active) onStatus(status)
    })
    return () => {
      active = false
      this.listeners.delete(listener)
    }
  }

  async replaceExternally(path: RelativePath, bytes: Uint8Array): Promise<void> {
    const normalized = normalizePath(path)
    const current = this.documents.get(normalized)
    if (!current) throw appError('NOT_FOUND', 'The document no longer exists.', normalized)
    current.bytes = cloneBytes(bytes)
    current.modifiedNs = this.nextTimestamp()
    this.changed({
      type: 'content-changed',
      path: normalized,
      modifiedNs: current.modifiedNs,
      sizeBytes: current.bytes.byteLength,
    })
  }

  private assertWorkspace(workspaceId: WorkspaceId): void {
    if (workspaceId !== this.descriptor.id)
      throw appError('INVALID_PATH', 'The workspace session is no longer valid.')
  }

  private assertParent(path: RelativePath): void {
    const parent = parentOf(path)
    if (parent && !this.directories.has(parent))
      throw appError('NOT_FOUND', 'The destination folder no longer exists.', parent)
  }

  private async snapshot(path: RelativePath, document: MemoryDocument): Promise<FileSnapshot> {
    return {
      path,
      bytes: cloneBytes(document.bytes),
      modifiedNs: document.modifiedNs,
      sizeBytes: document.bytes.byteLength,
      contentHash: await hashBytes(document.bytes),
    }
  }

  private nextTimestamp(): string {
    const now = BigInt(this.now()) * 1_000_000n
    this.clock = now > this.clock ? now : this.clock + 1n
    return String(this.clock)
  }

  private changed(event: WorkspaceEvent): void {
    this.listeners.forEach((listener) => listener(event))
  }
}
