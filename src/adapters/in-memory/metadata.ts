import type {
  DocumentMetadata,
  MetadataRepository,
  RecentWorkspace,
  RecoveryDraft,
  RelativePath,
  TemporaryName,
  WorkspaceId,
  WorkspaceState,
} from '../../domain/contracts'
import { defaultWorkspaceSettings } from '../../domain/contracts'
import { nameOf } from '../../domain/entry-names'

const within = (path: RelativePath, entry: RelativePath) =>
  path === entry || path.startsWith(`${entry}/`)

const key = (workspaceId: WorkspaceId, path: RelativePath) => `${workspaceId}\0${path}`

export class InMemoryMetadataRepository implements MetadataRepository {
  private readonly workspace = new Map<WorkspaceId, WorkspaceState>()
  /** The last used document first. */
  private readonly recentDocuments = new Map<WorkspaceId, RelativePath[]>()
  private readonly documents = new Map<string, DocumentMetadata>()
  private readonly drafts = new Map<string, RecoveryDraft>()
  private readonly temporaryNames = new Map<string, TemporaryName & { path: RelativePath }>()
  private readonly recent: RecentWorkspace[]

  constructor(initial?: {
    workspaceId: WorkspaceId
    state: WorkspaceState
    /** The last used workspace first. */
    recent?: RecentWorkspace[]
  }) {
    if (initial) this.workspace.set(initial.workspaceId, structuredClone(initial.state))
    this.recent = structuredClone(initial?.recent ?? [])
  }

  async migrate(): Promise<void> {}

  async getWorkspaceState(workspaceId: WorkspaceId): Promise<WorkspaceState> {
    return this.workspaceState(workspaceId)
  }

  async setWorkspaceState(workspaceId: WorkspaceId, patch: Partial<WorkspaceState>): Promise<void> {
    this.workspace.set(workspaceId, { ...this.workspaceState(workspaceId), ...patch })
    const used = patch.lastDocumentPath
    if (!used) return
    const others = this.recentPaths(workspaceId).filter((path) => path !== used)
    this.recentDocuments.set(workspaceId, [used, ...others])
  }

  async listRecentDocuments(workspaceId: WorkspaceId): Promise<RelativePath[]> {
    return [...this.recentPaths(workspaceId)]
  }

  private recentPaths(workspaceId: WorkspaceId): RelativePath[] {
    return this.recentDocuments.get(workspaceId) ?? []
  }

  private workspaceState(workspaceId: WorkspaceId): WorkspaceState {
    return (
      this.workspace.get(workspaceId) ?? { lastDocumentPath: null, ...defaultWorkspaceSettings }
    )
  }

  async getDocumentState(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<DocumentMetadata | null> {
    return this.documents.get(key(workspaceId, path)) ?? null
  }

  async upsertDocumentState(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void> {
    this.documents.set(key(workspaceId, state.path), structuredClone(state))
  }

  async getTemporaryName(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<TemporaryName | null> {
    const stored = this.temporaryNames.get(key(workspaceId, path))
    if (!stored) return null
    const { contentHash, modifiedNs, hadText } = stored
    return { contentHash, modifiedNs, hadText }
  }

  async setTemporaryName(
    workspaceId: WorkspaceId,
    path: RelativePath,
    name: TemporaryName | null,
  ): Promise<void> {
    if (name) this.temporaryNames.set(key(workspaceId, path), { ...name, path })
    else this.temporaryNames.delete(key(workspaceId, path))
  }

  async moveDocumentState(
    workspaceId: WorkspaceId,
    from: RelativePath,
    to: RelativePath,
  ): Promise<void> {
    this.moveRecords(this.documents, workspaceId, from, to)
    this.moveRecords(this.drafts, workspaceId, from, to)
    this.moveRecords(this.temporaryNames, workspaceId, from, to)
    if (nameOf(from) !== nameOf(to)) this.temporaryNames.delete(key(workspaceId, to))
    this.recentDocuments.set(
      workspaceId,
      this.recentPaths(workspaceId)
        .filter((path) => within(path, from) || !within(path, to))
        .map((path) => (within(path, from) ? `${to}${path.slice(from.length)}` : path)),
    )
    const { lastDocumentPath: last } = this.workspaceState(workspaceId)
    if (last && within(last, from))
      await this.setWorkspaceState(workspaceId, {
        lastDocumentPath: `${to}${last.slice(from.length)}`,
      })
    else if (last && within(last, to))
      await this.setWorkspaceState(workspaceId, { lastDocumentPath: null })
  }

  /** Records already at the destination are stale, and are replaced as the database does. */
  private moveRecords<T extends { path: RelativePath }>(
    records: Map<string, T>,
    workspaceId: WorkspaceId,
    from: RelativePath,
    to: RelativePath,
  ): void {
    const moved: T[] = []
    for (const [recordKey, record] of Array.from(records)) {
      if (!recordKey.startsWith(`${workspaceId}\0`)) continue
      if (within(record.path, from))
        moved.push({ ...record, path: `${to}${record.path.slice(from.length)}` })
      else if (!within(record.path, to)) continue
      records.delete(recordKey)
    }
    for (const record of moved) records.set(key(workspaceId, record.path), record)
  }

  async deleteEntryState(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    for (const records of [this.documents, this.drafts, this.temporaryNames])
      for (const recordKey of records.keys())
        if (within(recordKey, key(workspaceId, path))) records.delete(recordKey)
    this.recentDocuments.set(
      workspaceId,
      this.recentPaths(workspaceId).filter((recent) => !within(recent, path)),
    )
  }

  async getRecoveryDraft(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<RecoveryDraft | null> {
    const draft = this.drafts.get(key(workspaceId, path))
    return draft ? { ...draft, markdownBytes: draft.markdownBytes.slice() } : null
  }

  async upsertRecoveryDraft(workspaceId: WorkspaceId, draft: RecoveryDraft): Promise<void> {
    const previous = this.drafts.get(key(workspaceId, draft.path))
    this.drafts.set(key(workspaceId, draft.path), {
      ...draft,
      createdAt: previous?.createdAt ?? draft.createdAt,
      markdownBytes: draft.markdownBytes.slice(),
    })
  }

  async commitSuccessfulSave(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void> {
    await this.upsertDocumentState(workspaceId, state)
    this.drafts.delete(key(workspaceId, state.path))
  }

  async discardRecoveryDraft(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    this.drafts.delete(key(workspaceId, path))
  }

  async listRecentWorkspaces(): Promise<RecentWorkspace[]> {
    return structuredClone(this.recent)
  }

  async forgetRecentWorkspace(path: string): Promise<void> {
    const index = this.recent.findIndex(({ canonicalPath }) => canonicalPath === path)
    if (index >= 0) this.recent.splice(index, 1)
  }
}
