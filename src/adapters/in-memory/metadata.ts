import type {
  DocumentMetadata,
  MetadataRepository,
  RecentWorkspace,
  RecoveryDraft,
  RelativePath,
  WorkspaceId,
  WorkspaceState,
} from '../../domain/contracts'

const key = (workspaceId: WorkspaceId, path: RelativePath) => `${workspaceId}\0${path}`

export class InMemoryMetadataRepository implements MetadataRepository {
  private readonly workspace = new Map<WorkspaceId, WorkspaceState>()
  private readonly documents = new Map<string, DocumentMetadata>()
  private readonly drafts = new Map<string, RecoveryDraft>()
  private readonly recent: RecentWorkspace[] = []

  constructor(initial?: { workspaceId: WorkspaceId; state: WorkspaceState }) {
    if (initial) this.workspace.set(initial.workspaceId, structuredClone(initial.state))
  }

  async migrate(): Promise<void> {}

  async getWorkspaceState(workspaceId: WorkspaceId): Promise<WorkspaceState> {
    return this.workspace.get(workspaceId) ?? { lastDocumentPath: null, typewriterEnabled: true }
  }

  async setWorkspaceState(workspaceId: WorkspaceId, patch: Partial<WorkspaceState>): Promise<void> {
    this.workspace.set(workspaceId, { ...(await this.getWorkspaceState(workspaceId)), ...patch })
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

  async moveDocumentState(
    workspaceId: WorkspaceId,
    from: RelativePath,
    to: RelativePath,
  ): Promise<void> {
    for (const [recordKey, state] of Array.from(this.documents)) {
      if (!recordKey.startsWith(`${workspaceId}\0`)) continue
      if (state.path !== from && !state.path.startsWith(`${from}/`)) continue
      this.documents.delete(recordKey)
      const path = `${to}${state.path.slice(from.length)}`
      this.documents.set(key(workspaceId, path), { ...state, path })
    }
    for (const [recordKey, draft] of Array.from(this.drafts)) {
      if (!recordKey.startsWith(`${workspaceId}\0`)) continue
      if (draft.path !== from && !draft.path.startsWith(`${from}/`)) continue
      this.drafts.delete(recordKey)
      const path = `${to}${draft.path.slice(from.length)}`
      this.drafts.set(key(workspaceId, path), { ...draft, path })
    }
  }

  async deleteEntryState(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    for (const recordKey of this.documents.keys())
      if (
        recordKey === key(workspaceId, path) ||
        recordKey.startsWith(`${key(workspaceId, path)}/`)
      )
        this.documents.delete(recordKey)
    for (const recordKey of this.drafts.keys())
      if (
        recordKey === key(workspaceId, path) ||
        recordKey.startsWith(`${key(workspaceId, path)}/`)
      )
        this.drafts.delete(recordKey)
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
