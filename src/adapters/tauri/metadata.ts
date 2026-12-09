import { invoke } from '@tauri-apps/api/core'

import type {
  DocumentMetadata,
  MetadataRepository,
  RecentWorkspace,
  RecoveryDraft,
  RelativePath,
  WorkspaceId,
  WorkspaceState,
} from '../../domain/contracts'
import { normalizeAppError } from '../../domain/contracts'

interface WireDraft extends Omit<RecoveryDraft, 'markdownBytes'> {
  markdownBytes: number[] | Uint8Array
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args)
  } catch (error) {
    throw normalizeAppError(error, 'DATABASE_FAILED')
  }
}

export class TauriMetadataRepository implements MetadataRepository {
  async migrate(workspaceId: WorkspaceId): Promise<void> {
    await command('migrate_metadata', { workspaceId })
  }

  async getWorkspaceState(workspaceId: WorkspaceId): Promise<WorkspaceState> {
    return command('get_workspace_state', { workspaceId })
  }

  async setWorkspaceState(workspaceId: WorkspaceId, patch: Partial<WorkspaceState>): Promise<void> {
    const current = await this.getWorkspaceState(workspaceId)
    await command('set_workspace_state', { workspaceId, patch: { ...current, ...patch } })
  }

  async getDocumentState(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<DocumentMetadata | null> {
    return command('get_document_state', { workspaceId, path })
  }

  async upsertDocumentState(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void> {
    await command('upsert_document_state', { workspaceId, state })
  }

  async moveDocumentState(
    workspaceId: WorkspaceId,
    from: RelativePath,
    to: RelativePath,
  ): Promise<void> {
    await command('move_document_state', { workspaceId, from, to })
  }

  async deleteEntryState(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('delete_entry_state', { workspaceId, path })
  }

  async getRecoveryDraft(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<RecoveryDraft | null> {
    const draft = await command<WireDraft | null>('get_recovery_draft', { workspaceId, path })
    return draft
      ? {
          ...draft,
          markdownBytes:
            draft.markdownBytes instanceof Uint8Array
              ? draft.markdownBytes
              : new Uint8Array(draft.markdownBytes),
        }
      : null
  }

  async upsertRecoveryDraft(workspaceId: WorkspaceId, draft: RecoveryDraft): Promise<void> {
    await command('upsert_recovery_draft', {
      workspaceId,
      draft: { ...draft, markdownBytes: Array.from(draft.markdownBytes) },
    })
  }

  async commitSuccessfulSave(workspaceId: WorkspaceId, state: DocumentMetadata): Promise<void> {
    await command('commit_successful_save', { workspaceId, state })
  }

  async discardRecoveryDraft(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('discard_recovery_draft', { workspaceId, path })
  }

  async listRecentWorkspaces(): Promise<RecentWorkspace[]> {
    return command('list_recent_workspaces')
  }

  async forgetRecentWorkspace(path: string): Promise<void> {
    await command('forget_recent_workspace', { path })
  }
}
