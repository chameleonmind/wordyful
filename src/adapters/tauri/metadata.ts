import { invoke } from '@tauri-apps/api/core'

import type { InvokeArgs } from '@tauri-apps/api/core'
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
import { normalizeAppError } from '../../domain/contracts'
import { decodeFrame, encodeFrame } from './frame'

import type { WireFrame } from './frame'

/** A draft without its Markdown, which follows it in the frame. */
type WireDraft = Omit<RecoveryDraft, 'markdownBytes'>

async function command<T>(name: string, args?: InvokeArgs): Promise<T> {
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
    await command('set_workspace_state', { workspaceId, patch })
  }

  async listRecentDocuments(workspaceId: WorkspaceId): Promise<RelativePath[]> {
    return command('list_recent_documents', { workspaceId })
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

  async getTemporaryName(
    workspaceId: WorkspaceId,
    path: RelativePath,
  ): Promise<TemporaryName | null> {
    return command('get_temporary_name', { workspaceId, path })
  }

  async setTemporaryName(
    workspaceId: WorkspaceId,
    path: RelativePath,
    name: TemporaryName | null,
  ): Promise<void> {
    await command('set_temporary_name', { workspaceId, path, name })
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
    const frame = await command<WireFrame>('get_recovery_draft', { workspaceId, path })
    const { metadata, bytes } = decodeFrame<WireDraft | null>(frame)
    return metadata ? { ...metadata, markdownBytes: bytes } : null
  }

  async upsertRecoveryDraft(workspaceId: WorkspaceId, draft: RecoveryDraft): Promise<void> {
    const { markdownBytes, ...metadata } = draft
    await command(
      'upsert_recovery_draft',
      encodeFrame({ workspaceId, draft: metadata }, markdownBytes),
    )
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
