import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { WorkspaceController } from '../src/application/workspace-controller'

import type { EditorPort, SelectionSnapshot, WindowAdapter } from '../src/domain/contracts'

const encoder = new TextEncoder()
const selection: SelectionSnapshot = {
  anchor: 1,
  head: 1,
  collapsed: true,
  marks: { strong: 'inactive', emphasis: 'inactive', link: 'inactive', inlineCode: 'inactive' },
  block: { type: 'paragraph' },
}

function stubEditor(): EditorPort {
  return {
    mount: async () => {},
    load: async () => {},
    serialize: () => ({ ok: true, markdown: '# Draft\n' }),
    focus: () => {},
    getScrollTop: () => 0,
    restoreScrollTop: () => {},
    setTypewriterMode: () => {},
    getSelection: () => selection,
    execute: () => ({ applied: false }),
    onChange: () => () => {},
    onSelectionChange: () => () => {},
    destroy: async () => {},
  }
}

function stubWindow(): WindowAdapter {
  return {
    openWorkspaceWindow: async () => {},
    setTitle: async () => {},
    close: async () => {},
    onBlur: () => () => {},
    requestClose: () => () => {},
  }
}

async function openWorkspace() {
  const filesystem = new InMemoryWorkspaceFilesystem({
    documents: {
      'Draft.md': encoder.encode('# Draft\n'),
      'Other.md': encoder.encode('# Other\n'),
    },
  })
  const controller = new WorkspaceController({
    filesystem,
    metadata: new InMemoryMetadataRepository(),
    window: stubWindow(),
    editor: stubEditor(),
    getScrollTop: () => 0,
    setScrollTop: () => {},
  })
  await controller.openWorkspace()
  expect(controller.current.activePath).toBe('Draft.md')
  const scan = vi.spyOn(filesystem, 'scan')
  return { controller, filesystem, scan }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('WorkspaceController watcher events', () => {
  it('does not rescan the tree when only file content changed', async () => {
    const { controller, filesystem, scan } = await openWorkspace()
    await filesystem.replaceExternally('Other.md', encoder.encode('# Changed\n'))
    await settle()
    expect(scan).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('still reloads the active document after an external content change', async () => {
    const { controller, filesystem, scan } = await openWorkspace()
    await filesystem.replaceExternally('Draft.md', encoder.encode('# External\n'))
    await vi.waitFor(() => expect(controller.current.externalReloaded).toBe(true))
    expect(scan).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('rescans the tree once when the tree changed', async () => {
    const { controller, filesystem, scan } = await openWorkspace()
    await filesystem.createDocument(filesystem.descriptor.id, 'New.md')
    await settle()
    expect(scan).toHaveBeenCalledTimes(1)
    expect(controller.current.entries.map(({ path }) => path)).toContain('New.md')
    controller.dispose()
  })

  it('keeps the newer tree when an older scan finishes last', async () => {
    const { controller, filesystem, scan } = await openWorkspace()
    const paths = () => controller.current.entries.map(({ path }) => path)
    const staleSnapshot = await filesystem.scan(filesystem.descriptor.id)
    let finishStaleScan = () => {}
    scan.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStaleScan = () => resolve(staleSnapshot)
        }),
    )
    const staleRefresh = controller.refreshTree()

    await filesystem.createDocument(filesystem.descriptor.id, 'New.md')
    await vi.waitFor(() => expect(paths()).toContain('New.md'))
    finishStaleScan()
    await staleRefresh

    expect(paths()).toContain('New.md')
    controller.dispose()
  })
})
