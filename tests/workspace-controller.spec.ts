import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { WorkspaceController } from '../src/application/workspace-controller'

import type {
  CloseDecision,
  EditorPort,
  SelectionSnapshot,
  WindowAdapter,
} from '../src/domain/contracts'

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

async function openWorkspace({
  watchAvailable = true,
  editor = stubEditor(),
  window = stubWindow(),
} = {}) {
  const filesystem = new InMemoryWorkspaceFilesystem({
    documents: {
      'Draft.md': encoder.encode('# Draft\n'),
      'Other.md': encoder.encode('# Other\n'),
    },
  })
  filesystem.watchAvailable = watchAvailable
  const controller = new WorkspaceController({
    filesystem,
    metadata: new InMemoryMetadataRepository(),
    window,
    editor,
    getScrollTop: () => 0,
    setScrollTop: () => {},
  })
  await controller.openWorkspace()
  expect(controller.current.activePath).toBe('Draft.md')
  const scan = vi.spyOn(filesystem, 'scan')
  return { controller, filesystem, scan }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const paths = (controller: WorkspaceController) =>
  controller.current.entries.map(({ path }) => path)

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

  it('reloads a read-only document after an external content change', async () => {
    const { controller, filesystem } = await openWorkspace()
    await filesystem.replaceExternally('Other.md', encoder.encode('![Cover](cover.png)\n'))
    await controller.openDocument('Other.md')
    expect(controller.current.screen).toBe('document-read-only')

    await filesystem.replaceExternally('Other.md', encoder.encode('# Other\n'))

    await vi.waitFor(() => expect(controller.current.screen).toBe('document-editable'))
    expect(controller.current.diagnostics).toEqual([])
    expect(controller.current.externalReloaded).toBe(true)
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
    await vi.waitFor(() => expect(paths(controller)).toContain('New.md'))
    finishStaleScan()
    await staleRefresh

    expect(paths(controller)).toContain('New.md')
    controller.dispose()
  })
})

describe('WorkspaceController without live updates', () => {
  it('opens the workspace when the folder watch cannot start', async () => {
    const { controller } = await openWorkspace({ watchAvailable: false })
    expect(controller.current.screen).toBe('document-editable')
    expect(paths(controller)).toEqual(['Draft.md', 'Other.md'])
    expect(controller.current.liveUpdatesUnavailable).toBe(true)
    controller.dispose()
  })

  it('picks up outside changes when refreshed', async () => {
    const { controller, filesystem } = await openWorkspace({ watchAvailable: false })
    await filesystem.createDocument(filesystem.descriptor.id, 'New.md')
    await filesystem.replaceExternally('Draft.md', encoder.encode('# External\n'))
    await settle()
    expect(paths(controller)).not.toContain('New.md')
    expect(controller.current.externalReloaded).toBe(false)

    await controller.refreshWorkspace()

    expect(paths(controller)).toContain('New.md')
    expect(controller.current.externalReloaded).toBe(true)
    expect(controller.current.liveUpdatesUnavailable).toBe(true)
    controller.dispose()
  })

  it('reloads a read-only document fixed outside Wordyful when refreshed', async () => {
    const { controller, filesystem } = await openWorkspace({ watchAvailable: false })
    await filesystem.replaceExternally('Other.md', encoder.encode('![Cover](cover.png)\n'))
    await controller.openDocument('Other.md')
    expect(controller.current.screen).toBe('document-read-only')

    await filesystem.replaceExternally('Other.md', encoder.encode('# Other\n'))
    await controller.refreshWorkspace()

    expect(controller.current.screen).toBe('document-editable')
    expect(controller.current.diagnostics).toEqual([])
    expect(controller.current.externalReloaded).toBe(true)
    controller.dispose()
  })

  it('resumes live updates when a refresh can start the watch', async () => {
    const { controller, filesystem, scan } = await openWorkspace({ watchAvailable: false })
    filesystem.watchAvailable = true

    await controller.refreshWorkspace()
    expect(controller.current.liveUpdatesUnavailable).toBe(false)

    scan.mockClear()
    await filesystem.createDocument(filesystem.descriptor.id, 'New.md')
    await settle()
    expect(scan).toHaveBeenCalledTimes(1)
    expect(paths(controller)).toContain('New.md')
    controller.dispose()
  })
})

describe('WorkspaceController when the editor cannot serialize', () => {
  async function openUnserializable() {
    let serializable = false
    let edit = (_event: { revision: number }) => {}
    let requestClose = async (): Promise<CloseDecision> => 'close'
    const close = vi.fn(async () => {})
    const { controller, filesystem } = await openWorkspace({
      editor: {
        ...stubEditor(),
        serialize: () =>
          serializable
            ? { ok: true, markdown: '# Latest\n' }
            : { ok: false, reason: 'serializer-error', detail: 'No match for node.' },
        onChange: (listener) => {
          edit = listener
          return () => {}
        },
      },
      window: {
        ...stubWindow(),
        close,
        requestClose: (handler) => {
          requestClose = handler
          return () => {}
        },
      },
    })
    await controller.start()
    edit({ revision: 1 })
    return {
      controller,
      filesystem,
      close,
      requestClose: () => requestClose(),
      edit: (revision: number) => edit({ revision }),
      makeSerializable() {
        serializable = true
      },
    }
  }

  it('blocks switching and closing until a retry saves the text', async () => {
    const target = await openUnserializable()
    const { controller, filesystem } = target

    expect(await controller.openDocument('Other.md')).toBe(false)
    expect(controller.current).toMatchObject({ activePath: 'Draft.md', saveState: 'failed' })
    expect(await target.requestClose()).toBe('cancel')
    expect(controller.current).toMatchObject({
      closeBlocked: true,
      error: { code: 'UNSUPPORTED_CONTENT' },
    })

    target.makeSerializable()
    expect(await controller.retrySave()).toBe(true)
    expect(target.close).toHaveBeenCalledTimes(1)
    const saved = await filesystem.readDocument(filesystem.descriptor.id, 'Draft.md')
    expect(new TextDecoder().decode(saved.bytes)).toBe('# Latest\n')
    controller.dispose()
  })

  it('gives up a blocked close when an edit follows, so a later close can succeed', async () => {
    const target = await openUnserializable()
    const { controller } = target
    expect(await target.requestClose()).toBe('cancel')

    target.makeSerializable()
    target.edit(2)
    expect(controller.current.closeBlocked).toBe(false)
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'), 3_000)

    expect(target.close).not.toHaveBeenCalled()
    expect(await target.requestClose()).toBe('close')
    controller.dispose()
  })
})
