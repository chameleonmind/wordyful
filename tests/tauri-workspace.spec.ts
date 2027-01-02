import { beforeEach, describe, expect, it, vi } from 'vitest'

import { decodeFrame, encodeFrame } from '../src/adapters/tauri/frame'
import { TauriWorkspaceFilesystem } from '../src/adapters/tauri/workspace'

import type { TreeSnapshot, WatchStatus } from '../src/domain/contracts'

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))

const tree: TreeSnapshot = { entries: [], skipped: [] }
const watchFailure = {
  code: 'PLATFORM_UNAVAILABLE',
  message: 'The workspace could not be watched.',
}

/** Records watch statuses and scans in the order they happen. */
function recorder({ watchFails = false } = {}) {
  const order: string[] = []
  const onStatus = vi.fn((status: WatchStatus) => order.push(`status:${status}`))
  invoke.mockImplementation(async (name: string) => {
    if (name === 'watch_workspace') {
      if (watchFails) throw watchFailure
      return undefined
    }
    if (name === 'scan_workspace') {
      order.push('scan')
      return tree
    }
    throw new Error(`Unexpected command ${name}`)
  })
  return { order, onStatus }
}

const noBytes = new Uint8Array()

/** What the only call to `invoke`, which must be for `command`, sent as its raw body. */
function sentFrame(command: string) {
  expect(invoke).toHaveBeenCalledExactlyOnceWith(command, expect.any(Uint8Array))
  return decodeFrame((invoke.mock.calls[0]![1] as Uint8Array<ArrayBuffer>).buffer)
}

beforeEach(() => {
  invoke.mockReset()
  listen.mockReset()
  listen.mockResolvedValue(() => {})
})

describe('TauriWorkspaceFilesystem opening', () => {
  const descriptor = { id: 'workspace', displayName: 'Novel', displayPath: '/writing/Novel' }

  it('has Rust show the folder picker and sends it no path', async () => {
    invoke.mockResolvedValue(descriptor)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.openWorkspace()).resolves.toEqual(descriptor)

    expect(invoke).toHaveBeenCalledExactlyOnceWith('choose_workspace', undefined)
  })

  it('returns null when the folder picker is dismissed', async () => {
    invoke.mockRejectedValue({ code: 'CANCELLED', message: 'Cancelled.' })
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.openWorkspace()).resolves.toBeNull()
  })

  it('reports a chosen folder that could not be opened', async () => {
    const failure = { code: 'PERMISSION_DENIED', message: 'No permission.' }
    invoke.mockRejectedValue(failure)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.openWorkspace()).rejects.toEqual(failure)
  })

  it('reopens a recent folder, and reports one Rust refuses', async () => {
    invoke.mockResolvedValueOnce(descriptor)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.reopenWorkspace('/writing/Novel')).resolves.toEqual(descriptor)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('reopen_workspace', { path: '/writing/Novel' })

    const refusal = { code: 'INVALID_PATH', message: 'Not in the recent list.' }
    invoke.mockRejectedValueOnce(refusal)
    await expect(filesystem.reopenWorkspace('/etc')).rejects.toEqual(refusal)
  })
})

describe('TauriWorkspaceFilesystem watch', () => {
  it('reports live once the watch has started, before the first scan', async () => {
    const { order, onStatus } = recorder()
    const filesystem = new TauriWorkspaceFilesystem()
    filesystem.watch('workspace', () => {}, onStatus)

    await expect(filesystem.scan('workspace')).resolves.toEqual(tree)

    expect(order).toEqual(['status:live', 'scan'])
  })

  it('still scans, every time, when the watch cannot start', async () => {
    const { order, onStatus } = recorder({ watchFails: true })
    const filesystem = new TauriWorkspaceFilesystem()
    filesystem.watch('workspace', () => {}, onStatus)

    await expect(filesystem.scan('workspace')).resolves.toEqual(tree)
    await expect(filesystem.scan('workspace')).resolves.toEqual(tree)

    expect(order).toEqual(['status:unavailable', 'scan', 'scan'])
  })

  it('reports unavailable when it cannot listen for watch events', async () => {
    const { order, onStatus } = recorder()
    listen.mockRejectedValue(new Error('event plugin unavailable'))
    const filesystem = new TauriWorkspaceFilesystem()
    filesystem.watch('workspace', () => {}, onStatus)

    await expect(filesystem.scan('workspace')).resolves.toEqual(tree)

    expect(order).toEqual(['status:unavailable', 'scan'])
  })

  it('reports nothing for a watch stopped before it started', async () => {
    const { onStatus } = recorder()
    let failWatch = () => {}
    invoke.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failWatch = () => reject(watchFailure)
        }),
    )
    const filesystem = new TauriWorkspaceFilesystem()
    const stop = filesystem.watch('workspace', () => {}, onStatus)

    stop()
    failWatch()
    await filesystem.scan('workspace')

    expect(onStatus).not.toHaveBeenCalled()
  })
})

describe('TauriWorkspaceFilesystem documents', () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff])
  const described = { path: 'Növel.md', modifiedNs: '1', sizeBytes: 5, contentHash: 'hash' }

  it('reads and creates documents from raw bytes', async () => {
    invoke.mockResolvedValueOnce(encodeFrame(described, bytes).buffer)
    invoke.mockResolvedValueOnce(encodeFrame({ ...described, sizeBytes: 0 }, noBytes).buffer)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.readDocument('workspace', 'Növel.md')).resolves.toEqual({
      ...described,
      bytes,
    })
    await expect(filesystem.createDocument('workspace', 'Növel.md')).resolves.toEqual({
      ...described,
      sizeBytes: 0,
      bytes: noBytes,
    })
  })

  it('saves raw bytes, with everything else in the metadata', async () => {
    invoke.mockResolvedValue(encodeFrame(described, bytes).buffer)
    const filesystem = new TauriWorkspaceFilesystem()
    const target = { workspaceId: 'workspace', path: 'Növel.md', expectedHash: 'base', revision: 3 }

    await expect(filesystem.atomicWrite({ ...target, bytes })).resolves.toEqual({
      ...described,
      bytes,
    })

    expect(sentFrame('atomic_write')).toEqual({ metadata: target, bytes })
  })

  it('removes an empty document, and passes on why Rust kept it', async () => {
    const filesystem = new TauriWorkspaceFilesystem()
    invoke.mockResolvedValueOnce(undefined)
    await filesystem.removeEmptyDocument('workspace', 'Untitled.md')
    expect(invoke).toHaveBeenCalledExactlyOnceWith('remove_empty_document', {
      workspaceId: 'workspace',
      path: 'Untitled.md',
    })

    const kept = { code: 'EXTERNAL_CONFLICT', message: 'The document changed outside Wordyful.' }
    invoke.mockRejectedValueOnce(kept)
    await expect(filesystem.removeEmptyDocument('workspace', 'Untitled.md')).rejects.toEqual(kept)
  })
})

describe('TauriWorkspaceFilesystem saveCopy', () => {
  const bytes = new Uint8Array([104, 105])

  it('sends Rust a suggested name, never a path, and returns the copy it wrote', async () => {
    const saved = {
      path: 'Draft copy.md',
      modifiedNs: '1',
      sizeBytes: 2,
      contentHash: 'hash',
    }
    invoke.mockResolvedValue(encodeFrame({ kind: 'workspace', snapshot: saved }, bytes).buffer)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.saveCopy('workspace', bytes, 'Draft copy.md')).resolves.toEqual({
      kind: 'workspace',
      snapshot: { ...saved, bytes },
    })

    expect(sentFrame('save_copy')).toEqual({
      metadata: { workspaceId: 'workspace', suggestedName: 'Draft copy.md' },
      bytes,
    })
  })

  it('returns only where a copy outside the workspace went', async () => {
    const saved = { kind: 'external', displayPath: '/elsewhere/Draft copy.md' }
    invoke.mockResolvedValue(encodeFrame(saved, noBytes).buffer)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.saveCopy('workspace', bytes, 'Draft copy.md')).resolves.toEqual(saved)
  })

  it('returns null when the save dialog is dismissed', async () => {
    invoke.mockRejectedValue({ code: 'CANCELLED', message: 'Cancelled.' })
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.saveCopy('workspace', bytes, 'Draft copy.md')).resolves.toBeNull()
  })

  it('reports a copy that could not be written', async () => {
    const failure = { code: 'ALREADY_EXISTS', message: 'An item with this name already exists.' }
    invoke.mockRejectedValue(failure)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.saveCopy('workspace', bytes, 'Draft copy.md')).rejects.toEqual(failure)
  })
})

describe('TauriWorkspaceFilesystem openInDefaultEditor', () => {
  it('names the document by workspace and relative path', async () => {
    invoke.mockResolvedValue(null)
    const filesystem = new TauriWorkspaceFilesystem()

    await filesystem.openInDefaultEditor('workspace', 'Parts/One.md')

    expect(filesystem.canOpenInDefaultEditor).toBe(true)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_in_default_editor', {
      workspaceId: 'workspace',
      path: 'Parts/One.md',
    })
  })

  it('passes on why the document could not be opened', async () => {
    const failure = { code: 'NOT_FOUND', message: 'The file or folder no longer exists.' }
    invoke.mockRejectedValue(failure)
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.openInDefaultEditor('workspace', 'a.md')).rejects.toEqual(failure)
  })
})

describe('TauriWorkspaceFilesystem errors', () => {
  it('reports an unexpected failure as a read or a write, whichever was attempted', async () => {
    invoke.mockRejectedValue('unexpected failure')
    const filesystem = new TauriWorkspaceFilesystem()

    await expect(filesystem.scan('workspace')).rejects.toMatchObject({ code: 'READ_FAILED' })
    await expect(filesystem.readDocument('workspace', 'a.md')).rejects.toMatchObject({
      code: 'READ_FAILED',
    })
    await expect(filesystem.createDirectory('workspace', 'Notes')).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    })
  })
})
