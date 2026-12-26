import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TauriWorkspaceFilesystem } from '../src/adapters/tauri/workspace'

import type { TreeSnapshot, WatchStatus } from '../src/domain/contracts'

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }))

const tree: TreeSnapshot = { generation: 1, entries: [], skipped: [] }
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

beforeEach(() => {
  invoke.mockReset()
  listen.mockReset()
  listen.mockResolvedValue(() => {})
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
