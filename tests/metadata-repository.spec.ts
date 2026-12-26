import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, describe, expect, it } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { TauriMetadataRepository } from '../src/adapters/tauri/metadata'

afterEach(() => clearMocks())

describe('setWorkspaceState', () => {
  it('sends only the patch over IPC, for Rust to merge', async () => {
    const calls: unknown[] = []
    mockIPC((command, args) => {
      calls.push([command, args])
    })
    const repository = new TauriMetadataRepository()

    await repository.setWorkspaceState('workspace', { lastDocumentPath: 'A.md' })
    await repository.setWorkspaceState('workspace', { lastDocumentPath: null })

    expect(calls).toEqual([
      ['set_workspace_state', { workspaceId: 'workspace', patch: { lastDocumentPath: 'A.md' } }],
      ['set_workspace_state', { workspaceId: 'workspace', patch: { lastDocumentPath: null } }],
    ])
  })

  it('keeps both of two updates made together in memory', async () => {
    const repository = new InMemoryMetadataRepository({
      workspaceId: 'workspace',
      state: { lastDocumentPath: null, typewriterEnabled: false },
    })

    await Promise.all([
      repository.setWorkspaceState('workspace', { lastDocumentPath: 'A.md' }),
      repository.setWorkspaceState('workspace', { typewriterEnabled: true }),
    ])

    await expect(repository.getWorkspaceState('workspace')).resolves.toEqual({
      lastDocumentPath: 'A.md',
      typewriterEnabled: true,
    })
  })
})
