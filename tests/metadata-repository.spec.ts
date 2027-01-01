import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, describe, expect, it } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { decodeFrame, encodeFrame } from '../src/adapters/tauri/frame'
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
      state: { lastDocumentPath: null, typewriterEnabled: false, titleBarFadeEnabled: false },
    })

    await Promise.all([
      repository.setWorkspaceState('workspace', { lastDocumentPath: 'A.md' }),
      repository.setWorkspaceState('workspace', { typewriterEnabled: true }),
    ])

    await expect(repository.getWorkspaceState('workspace')).resolves.toEqual({
      lastDocumentPath: 'A.md',
      typewriterEnabled: true,
      titleBarFadeEnabled: false,
    })
  })
})

describe('recent documents', () => {
  it('asks Rust for those of the workspace', async () => {
    const calls: unknown[] = []
    mockIPC((command, args) => {
      calls.push([command, args])
      return ['B.md', 'Part/A.md']
    })
    await expect(new TauriMetadataRepository().listRecentDocuments('workspace')).resolves.toEqual([
      'B.md',
      'Part/A.md',
    ])
    expect(calls).toEqual([['list_recent_documents', { workspaceId: 'workspace' }]])
  })

  it('keeps both of two uses recorded together in memory', async () => {
    const repository = new InMemoryMetadataRepository()
    await Promise.all([
      repository.setWorkspaceState('workspace', { lastDocumentPath: 'A.md' }),
      repository.setWorkspaceState('workspace', { lastDocumentPath: 'B.md' }),
    ])
    await expect(repository.listRecentDocuments('workspace')).resolves.toEqual(['B.md', 'A.md'])
  })
})

describe('recovery drafts over IPC', () => {
  const described = { path: 'Növel.md', baseHash: 'base', createdAt: 'then', updatedAt: 'now' }
  const markdownBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff])

  it('sends the Markdown as raw bytes', async () => {
    const calls: [string, unknown][] = []
    mockIPC((command, args) => {
      calls.push([command, args])
    })

    await new TauriMetadataRepository().upsertRecoveryDraft('workspace', {
      ...described,
      markdownBytes,
    })

    const [command, body] = calls[0]!
    expect(command).toBe('upsert_recovery_draft')
    expect(decodeFrame((body as Uint8Array<ArrayBuffer>).buffer)).toEqual({
      metadata: { workspaceId: 'workspace', draft: described },
      bytes: markdownBytes,
    })
  })

  it('returns the draft with its Markdown, or null when there is none', async () => {
    const repository = new TauriMetadataRepository()

    mockIPC(() => encodeFrame(described, markdownBytes).buffer)
    await expect(repository.getRecoveryDraft('workspace', 'Növel.md')).resolves.toEqual({
      ...described,
      markdownBytes,
    })

    mockIPC(() => encodeFrame(null, new Uint8Array()).buffer)
    await expect(repository.getRecoveryDraft('workspace', 'Növel.md')).resolves.toBeNull()
  })
})
