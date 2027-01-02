// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryScheduler } from '../src/adapters/in-memory/scheduler'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { WorkspaceController } from '../src/application/workspace-controller'
import { settle, stubEditor, stubWindow } from './application-support'

import type { CloseDecision, EditorPort } from '../src/domain/contracts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface Disk {
  filesystem: InMemoryWorkspaceFilesystem
  metadata: InMemoryMetadataRepository
}

/**
 * A window with an editor to write in. Another one on the same `disk` is a second window, or the
 * first one after the app started again if it is `launched`.
 */
async function openWindow(disk: Partial<Disk> & { files?: string[] } = {}, launched = false) {
  const filesystem =
    disk.filesystem ??
    new InMemoryWorkspaceFilesystem({
      documents: Object.fromEntries(
        (disk.files ?? ['Other.md']).map((path) => [path, encoder.encode('# Other\n')]),
      ),
    })
  const metadata = disk.metadata ?? new InMemoryMetadataRepository()
  const scheduler = new InMemoryScheduler()
  let markdown = ''
  let endsInEmptyBlock = true
  let revision = 0
  let changed: Parameters<EditorPort['onChange']>[0] = () => {}
  let requestClose = async (): Promise<CloseDecision> => 'cancel'
  let blur = () => {}
  const editor: EditorPort = {
    ...stubEditor(),
    load: async (input) => {
      markdown = input.mode === 'editable' ? input.markdown : ''
      endsInEmptyBlock = markdown === ''
    },
    serialize: () => ({ ok: true, markdown }),
    endsInEmptyBlock: () => endsInEmptyBlock,
    onChange: (listener) => {
      changed = listener
      return () => {}
    },
  }
  const window = {
    ...stubWindow(),
    setTitle: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onBlur: (listener: () => void) => {
      blur = listener
      return () => {}
    },
    requestClose: (handler: () => Promise<CloseDecision>) => {
      requestClose = handler
      return () => {}
    },
  }
  const controller = new WorkspaceController({
    filesystem,
    metadata,
    window,
    scheduler,
    editor,
    getScrollTop: () => 0,
    setScrollTop: () => {},
    autoOpen: launched,
  })
  if (launched)
    vi.spyOn(metadata, 'listRecentWorkspaces').mockResolvedValueOnce([
      { canonicalPath: '/writing/Novel', displayName: 'Novel', lastOpenedAt: '', available: true },
    ])
  await controller.start()
  if (!launched) await controller.openWorkspace()

  /** The document has this text now. A `⏎` at the end is an empty paragraph after Enter. */
  const write = (text: string) => {
    endsInEmptyBlock = text === '' || text.endsWith('⏎')
    markdown = text && `${text.replace(/⏎$/u, '')}\n`
    changed({ revision: ++revision })
  }
  const saved = async () => {
    const ended = /clean|conflicted|failed/u
    await vi.waitFor(() => expect(controller.current.saveState).toMatch(ended), { interval: 1 })
    await settle()
  }
  /** Lets the time pass after which the text is saved. */
  const pause = async () => {
    scheduler.advance(750)
    await saved()
  }
  const id = filesystem.descriptor.id
  return {
    controller,
    filesystem,
    metadata,
    scheduler,
    editor,
    window,
    write,
    saved,
    pause,
    close: () => requestClose(),
    blur: async () => {
      blur()
      await saved()
    },
    /** The documents on disk. */
    documents: async () =>
      (await filesystem.scan(id)).entries
        .filter(({ kind }) => kind === 'document')
        .map(({ path }) => path),
    textOf: async (path: string) => decoder.decode((await filesystem.readDocument(id, path)).bytes),
  }
}

type Window = Awaited<ReturnType<typeof openWindow>>

/** A window with a new document open. */
async function startDocument(disk?: Parameters<typeof openWindow>[0]): Promise<Window> {
  const opened = await openWindow(disk)
  expect(await opened.controller.createDocument()).toBe(true)
  expect(opened.controller.current.activePath).toBe('Untitled.md')
  return opened
}

describe('creating a document', () => {
  it('opens an empty one with a temporary name, ready to type', async () => {
    const { controller, editor, textOf } = await openWindow({ files: [] })
    const focus = vi.spyOn(editor, 'focus')

    expect(await controller.createDocument()).toBe(true)

    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Untitled.md',
    })
    expect(controller.current.entries.map(({ path }) => path)).toEqual(['Untitled.md'])
    expect(await textOf('Untitled.md')).toBe('')
    expect(focus).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('uses the lowest free number', async () => {
    const { controller } = await openWindow({ files: ['Untitled.md', 'Untitled-02.md'] })
    await controller.createDocument()
    expect(controller.current.activePath).toBe('Untitled-01.md')
    controller.dispose()
  })

  it('skips a number that is taken but not in the tree yet', async () => {
    const { controller, filesystem } = await openWindow({ files: ['Untitled.md'] })
    vi.spyOn(filesystem, 'scan').mockResolvedValue({ entries: [], skipped: [] })
    await filesystem.createDocument(filesystem.descriptor.id, 'Untitled-01.md')
    await controller.createDocument()
    expect(controller.current.activePath).toBe('Untitled-02.md')
    controller.dispose()
  })

  it.each([
    ['in the folder of the open document', undefined, 'Part/Untitled.md'],
    ['in the folder that is asked for', 'Notes', 'Notes/Untitled.md'],
    ['at the top of the workspace', null, 'Untitled.md'],
  ])('puts it %s', async (_, folder, path) => {
    const { controller } = await openWindow({ files: ['Part/Draft.md', 'Notes/Idea.md'] })
    await controller.openDocument('Part/Draft.md')
    await controller.createDocument(folder)
    expect(controller.current.activePath).toBe(path)
    controller.dispose()
  })

  it('says why it could not, and leaves the open document', async () => {
    const { controller, filesystem } = await openWindow()
    await controller.openDocument('Other.md')
    const error = { code: 'PERMISSION_DENIED', message: 'Wordyful may not.' } as const
    vi.spyOn(filesystem, 'createDocument').mockRejectedValue(error)
    expect(await controller.createDocument()).toBe(false)
    expect(controller.current).toMatchObject({ activePath: 'Other.md', error })
    controller.dispose()
  })

  it('creates one when it is asked twice at once', async () => {
    const { controller, documents } = await openWindow({ files: [] })
    await Promise.all([controller.createDocument(), controller.createDocument()])
    expect(await documents()).toEqual(['Untitled.md'])
    controller.dispose()
  })

  describe('while the writer types on in the open document', () => {
    async function createWhileTyping() {
      const opened = await openWindow()
      const { controller, filesystem, write } = opened
      await controller.openDocument('Other.md')
      const { scan } = filesystem
      vi.spyOn(filesystem, 'scan').mockImplementationOnce(async (...workspace) => {
        write('Typed on')
        return scan.apply(filesystem, workspace)
      })
      return opened
    }

    it('saves that text there', async () => {
      const { controller, textOf } = await createWhileTyping()
      expect(await controller.createDocument()).toBe(true)
      expect(controller.current.activePath).toBe('Untitled.md')
      expect(await textOf('Other.md')).toBe('Typed on\n')
      controller.dispose()
    })

    it('stays there if that text cannot be saved, and leaves no empty document', async () => {
      const { controller, filesystem, editor, documents } = await createWhileTyping()
      const error = { code: 'WRITE_FAILED', message: 'The disk is full.' } as const
      vi.spyOn(filesystem, 'atomicWrite').mockRejectedValue(error)
      expect(await controller.createDocument()).toBe(false)
      expect(controller.current).toMatchObject({
        activePath: 'Other.md',
        saveState: 'failed',
        error,
      })
      expect(editor.serialize()).toEqual({ ok: true, markdown: 'Typed on\n' })
      expect(await documents()).toEqual(['Other.md'])
      controller.dispose()
    })
  })

  // Otherwise the one that was loading would take its place, with what was typed by then.
  it('waits for a document that is still loading', async () => {
    const { controller, filesystem } = await openWindow({ files: ['Part/Other.md'] })
    const { readDocument } = filesystem
    let goOn = () => {}
    const read = vi.spyOn(filesystem, 'readDocument')
    read.mockImplementationOnce(async (...file) => {
      await new Promise<void>((resolve) => (goOn = resolve))
      return readDocument.apply(filesystem, file)
    })
    const opened = controller.openDocument('Part/Other.md')
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    const created = controller.createDocument()
    // Long enough to create one, if it does not wait.
    await new Promise((resolve) => setTimeout(resolve, 30))
    goOn()
    expect(await Promise.all([opened, created])).toEqual([true, true])
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Part/Untitled.md',
    })
    controller.dispose()
  })

  it('waits for every document that is still loading, not only the latest', async () => {
    const { controller, filesystem } = await openWindow({ files: ['Slow.md', 'Other.md'] })
    const { readDocument } = filesystem
    let goOn = () => {}
    const read = vi.spyOn(filesystem, 'readDocument')
    read.mockImplementationOnce(async (...file) => {
      await new Promise<void>((resolve) => (goOn = resolve))
      return readDocument.apply(filesystem, file)
    })
    const slow = controller.openDocument('Slow.md')
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    await controller.openDocument('Other.md')
    const created = controller.createDocument()
    // Long enough to create one, if it does not wait.
    await new Promise((resolve) => setTimeout(resolve, 30))
    goOn()
    await Promise.all([slow, created])
    expect(controller.current.activePath).toBe('Untitled.md')
    controller.dispose()
  })
})

describe('naming a new document', () => {
  it('uses its opening with the autosave that follows it', async () => {
    const opened = await startDocument()
    const { controller, window, write, pause, documents, textOf } = opened

    write('Mr. Smith')
    await pause()
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])

    write('Mr. Smith arrived.')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    await pause()
    expect(await documents()).toEqual(['Mr. Smith arrived.md', 'Other.md'])
    expect(await textOf('Mr. Smith arrived.md')).toBe('Mr. Smith arrived.\n')
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Mr. Smith arrived.md',
      saveState: 'clean',
      error: undefined,
    })
    expect(window.setTitle).toHaveBeenLastCalledWith('Mr. Smith arrived — Manuscript — Wordyful')
    controller.dispose()
  })

  it('takes Enter as the end of the opening', async () => {
    const { controller, write, pause } = await startDocument()
    write('Shopping list')
    await pause()
    expect(controller.current.activePath).toBe('Untitled.md')
    write('Shopping list⏎')
    await pause()
    expect(controller.current.activePath).toBe('Shopping list.md')
    controller.dispose()
  })

  it('reads the opening when the writer pauses, not when it was first complete', async () => {
    const { controller, write, pause } = await startDocument()
    write('It rainde.')
    write('It rained.')
    await pause()
    expect(controller.current.activePath).toBe('It rained.md')
    controller.dispose()
  })

  it('stays in its folder and numbers a name that is taken', async () => {
    const { controller, write, pause } = await openWindow({
      files: ['Part/Shopping list.md', 'Part/Shopping list-01.md'],
    })
    await controller.openDocument('Part/Shopping list.md')
    await controller.createDocument()
    write('Shopping list⏎')
    await pause()
    expect(controller.current.activePath).toBe('Part/Shopping list-02.md')
    controller.dispose()
  })

  it('happens once, whatever the text becomes', async () => {
    const { controller, write, pause } = await startDocument()
    write('It rained.')
    await pause()
    for (const text of ['It poured.', '# Chapter 1\n\nIt poured.', '']) {
      write(text)
      await pause()
      expect(controller.current.activePath).toBe('It rained.md')
    }
    await controller.openDocument('Other.md')
    expect(controller.current.entries.map(({ path }) => path)).toContain('It rained.md')
    controller.dispose()
  })

  it('happens once for a document called Untitled by its text', async () => {
    const { controller, metadata, filesystem, write, pause } = await startDocument()
    write('# Untitled⏎')
    await pause()
    expect(controller.current.activePath).toBe('Untitled.md')
    expect(await metadata.getTemporaryName(filesystem.descriptor.id, 'Untitled.md')).toBeNull()
    write('# Chapter 1⏎')
    await pause()
    expect(controller.current.activePath).toBe('Untitled.md')
    controller.dispose()
  })

  it('leaves the text, the caret and the scroll position alone', async () => {
    const { controller, editor, write, pause } = await startDocument()
    const load = vi.spyOn(editor, 'load')
    const focus = vi.spyOn(editor, 'focus')
    const screens = new Set<string>()
    controller.subscribe(({ screen }) => screens.add(screen))
    write('It rained.')
    await pause()
    expect(controller.current.activePath).toBe('It rained.md')
    expect(load).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect([...screens]).toEqual(['document-editable'])
    controller.dispose()
  })

  it('never shows a tree with its new name before it has it', async () => {
    const { controller, write, pause } = await startDocument()
    write('It rained.')
    const tooEarly: unknown[] = []
    controller.subscribe(({ entries, activePath }) => {
      if (activePath === 'Untitled.md' && entries.some(({ path }) => path === 'It rained.md'))
        tooEarly.push(entries)
    })
    await pause()
    expect(tooEarly).toEqual([])
    expect(controller.current.activePath).toBe('It rained.md')
    controller.dispose()
  })

  it('saves what is typed during the rename under the new name', async () => {
    const { controller, filesystem, write, pause, scheduler, documents, textOf } =
      await startDocument()
    const rename = filesystem.renameEntry.bind(filesystem)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const renaming = vi.spyOn(filesystem, 'renameEntry').mockImplementation(async (...args) => {
      await held
      await rename(...args)
    })
    write('It rained.')
    await pause()
    expect(renaming).toHaveBeenCalledOnce()

    write('It rained. It poured.')
    scheduler.advance(750)
    await settle()
    release()
    await pause()

    expect(await documents()).toEqual(['It rained.md', 'Other.md'])
    expect(await textOf('It rained.md')).toBe('It rained. It poured.\n')
    expect(controller.current).toMatchObject({ saveState: 'clean', error: undefined })
    controller.dispose()
  })

  it('tries again with the next save when the rename fails, and shows no error', async () => {
    const { controller, filesystem, write, pause } = await startDocument()
    vi.spyOn(filesystem, 'renameEntry').mockRejectedValueOnce({
      code: 'PERMISSION_DENIED',
      message: 'Wordyful may not.',
    })
    write('It rained.')
    await pause()
    expect(controller.current).toMatchObject({
      activePath: 'Untitled.md',
      saveState: 'clean',
      error: undefined,
    })
    write('It rained. It poured.')
    await pause()
    expect(controller.current.activePath).toBe('It rained.md')
    controller.dispose()
  })

  it('shows no error when only the metadata cannot follow', async () => {
    const { controller, metadata, write, pause } = await startDocument()
    vi.spyOn(metadata, 'moveDocumentState').mockRejectedValue(new Error('Database failure.'))
    const errors: unknown[] = []
    controller.subscribe(({ error }) => error && errors.push(error))
    write('It rained.')
    await pause()
    expect(controller.current.activePath).toBe('It rained.md')
    expect(errors).toEqual([])
    controller.dispose()
  })

  it('waits while the document is in conflict', async () => {
    const { controller, filesystem, write, pause, documents } = await startDocument()
    await filesystem.replaceExternally('Untitled.md', encoder.encode('From elsewhere.\n'))
    write('It rained.')
    await pause()
    expect(controller.current).toMatchObject({
      screen: 'document-conflicted',
      activePath: 'Untitled.md',
    })
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })
})

describe('leaving a new document', () => {
  it('names it with what is there when another one opens', async () => {
    const { controller, write, documents, textOf } = await startDocument()
    write('Shopping list')
    await controller.openDocument('Other.md')
    expect(controller.current.activePath).toBe('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Shopping list.md'])
    expect(await textOf('Shopping list.md')).toBe('Shopping list\n')
    controller.dispose()
  })

  it('names it when the next new one is created', async () => {
    const { controller, write, documents } = await startDocument()
    write('Shopping list')
    await controller.createDocument()
    expect(controller.current.activePath).toBe('Untitled.md')
    expect(await documents()).toEqual(['Other.md', 'Shopping list.md', 'Untitled.md'])
    controller.dispose()
  })

  it('names it when the window closes', async () => {
    const { controller, write, close, documents } = await startDocument()
    write('Shopping list')
    expect(await close()).toBe('close')
    expect(await documents()).toEqual(['Other.md', 'Shopping list.md'])
    controller.dispose()
  })

  it('closes the window even if it cannot be named', async () => {
    const { controller, filesystem, write, close, documents } = await startDocument()
    vi.spyOn(filesystem, 'renameEntry').mockRejectedValue(new Error('Disk failure.'))
    write('Shopping list')
    expect(await close()).toBe('close')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })

  it('names it when a save that kept the window open works after all', async () => {
    const { controller, filesystem, window, write, close, documents } = await startDocument()
    vi.spyOn(filesystem, 'atomicWrite').mockRejectedValueOnce({
      code: 'WRITE_FAILED',
      message: 'The disk is full.',
    })
    write('Shopping list')
    expect(await close()).toBe('cancel')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    expect(await controller.retrySave()).toBe(true)
    expect(window.close).toHaveBeenCalledOnce()
    expect(await documents()).toEqual(['Other.md', 'Shopping list.md'])
    controller.dispose()
  })

  it('keeps the window open for text that is typed during the rename', async () => {
    const { controller, filesystem, window, write, close, pause, textOf } = await startDocument()
    vi.spyOn(filesystem, 'atomicWrite').mockRejectedValueOnce({
      code: 'WRITE_FAILED',
      message: 'The disk is full.',
    })
    write('Shopping list')
    expect(await close()).toBe('cancel')

    const rename = filesystem.renameEntry.bind(filesystem)
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const renaming = vi.spyOn(filesystem, 'renameEntry').mockImplementation(async (...args) => {
      await held
      await rename(...args)
    })
    const retrying = controller.retrySave()
    await vi.waitFor(() => expect(renaming).toHaveBeenCalledOnce(), { interval: 1 })
    write('Shopping list for Sunday')
    release()
    expect(await retrying).toBe(true)

    expect(window.close).not.toHaveBeenCalled()
    await pause()
    expect(await textOf('Shopping list.md')).toBe('Shopping list for Sunday\n')
    controller.dispose()
  })

  it('names one that the app could not name before it closed', async () => {
    const first = await startDocument()
    vi.spyOn(first.filesystem, 'renameEntry').mockRejectedValueOnce(new Error('Disk failure.'))
    first.write('Shopping list')
    await first.close()
    first.controller.dispose()
    expect(await first.documents()).toEqual(['Other.md', 'Untitled.md'])

    const again = await openWindow(first, true)
    expect(again.controller.current.activePath).toBe('Untitled.md')
    await again.controller.openDocument('Other.md')
    expect(await again.documents()).toEqual(['Other.md', 'Shopping list.md'])
    again.controller.dispose()
  })

  it('does not happen by opening the documents screen, which only saves it', async () => {
    const { controller, write, saved, textOf } = await startDocument()
    write('Shopping list')
    expect(await controller.saveForDocumentsScreen()).toBe(true)
    await saved()
    expect(controller.current.activePath).toBe('Untitled.md')
    expect(await textOf('Untitled.md')).toBe('Shopping list\n')
    controller.dispose()
  })

  it('does not happen by switching to another app or saving', async () => {
    const { controller, write, blur } = await startDocument()
    write('Shopping list')
    await blur()
    expect(controller.current).toMatchObject({ saveState: 'clean', activePath: 'Untitled.md' })
    expect(await controller.manualSave()).toBe(true)
    expect(controller.current.activePath).toBe('Untitled.md')
    controller.dispose()
  })
})

describe('chosen names', () => {
  /** Types a complete opening and returns what the document is called then. */
  async function nameAfterTyping({ controller, write, pause }: Window) {
    write('It rained.')
    await pause()
    return controller.current.activePath
  }

  it.each(['Untitled.md', 'Part/Untitled-01.md'])(
    'stay when Wordyful did not give them: %s',
    async (path) => {
      const opened = await openWindow({ files: [path] })
      await opened.controller.openDocument(path)
      expect(await nameAfterTyping(opened)).toBe(path)
      opened.controller.dispose()
    },
  )

  it.each(['Draft.md', 'Untitled-07.md'])('are those the writer gives: %s', async (name) => {
    const opened = await startDocument()
    expect(await opened.controller.renameEntry('Untitled.md', name)).toBe(true)
    expect(await nameAfterTyping(opened)).toBe(name)
    opened.controller.dispose()
  })

  it('are not those of a document that is only moved', async () => {
    const opened = await startDocument({ files: ['Part/Draft.md'] })
    await opened.controller.moveEntry('Untitled.md', 'Part/Untitled.md')
    await opened.controller.renameEntry('Part', 'Book')
    expect(await nameAfterTyping(opened)).toBe('Book/It rained.md')
    opened.controller.dispose()
  })

  it('win over the automatic one that is due at the same time', async () => {
    const { controller, write, documents } = await startDocument()
    write('It rained.')
    expect(await controller.renameEntry('Untitled.md', 'Draft.md')).toBe(true)
    await settle()
    expect(controller.current.activePath).toBe('Draft.md')
    expect(await documents()).toEqual(['Draft.md', 'Other.md'])
    controller.dispose()
  })

  it('are told from temporary ones after the app starts again', async () => {
    const first = await startDocument()
    first.write('Shopping list')
    await first.pause()
    await first.controller.renameEntry('Other.md', 'Untitled-01.md')
    first.controller.dispose()

    const again = await openWindow(first)
    expect(again.controller.current.activePath).toBe('Untitled.md')
    expect(await nameAfterTyping(again)).toBe('It rained.md')
    await again.controller.openDocument('Untitled-01.md')
    expect(await nameAfterTyping(again)).toBe('Untitled-01.md')
    again.controller.dispose()
  })

  it('are those of another file that took the path', async () => {
    const first = await startDocument()
    first.controller.dispose()
    // Empty like the one before, but not the one that Wordyful made.
    await first.filesystem.trashEntry(first.filesystem.descriptor.id, 'Untitled.md')
    await first.filesystem.createDocument(first.filesystem.descriptor.id, 'Untitled.md')

    const again = await openWindow(first)
    await again.controller.openDocument('Untitled.md')
    expect(await nameAfterTyping(again)).toBe('Untitled.md')
    again.controller.dispose()
  })

  it('are all those of a workspace without its database, except in the window', async () => {
    const metadata = new InMemoryMetadataRepository()
    vi.spyOn(metadata, 'getTemporaryName').mockRejectedValue(new Error('Database failure.'))
    vi.spyOn(metadata, 'setTemporaryName').mockRejectedValue(new Error('Database failure.'))
    const first = await startDocument({ metadata, files: ['Untitled-01.md'] })
    expect(await nameAfterTyping(first)).toBe('It rained.md')
    await first.controller.openDocument('Untitled-01.md')
    expect(await nameAfterTyping(first)).toBe('Untitled-01.md')
    first.controller.dispose()
  })
})

describe('a new document that stays empty', () => {
  it('only gets the caret when another new one is asked for', async () => {
    const { controller, editor, write, pause, documents } = await startDocument()
    const focus = vi.spyOn(editor, 'focus')
    const load = vi.spyOn(editor, 'load')
    expect(await controller.createDocument(null)).toBe(true)
    // Enter alone is no text.
    write('⏎')
    await pause()
    expect(await controller.createDocument()).toBe(true)
    expect(focus).toHaveBeenCalledTimes(2)
    expect(load).not.toHaveBeenCalled()
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })

  it('is removed when another new one is asked for in another folder', async () => {
    const { controller, metadata, filesystem, documents } = await startDocument({
      files: ['Other.md', 'Part/Draft.md'],
    })
    expect(await controller.createDocument('Part')).toBe(true)
    expect(controller.current.activePath).toBe('Part/Untitled.md')
    expect(await documents()).toEqual(['Other.md', 'Part/Draft.md', 'Part/Untitled.md'])
    expect(await metadata.getTemporaryName(filesystem.descriptor.id, 'Untitled.md')).toBeNull()

    // This one is in the folder now, so it only gets the caret.
    expect(await controller.createDocument('Part')).toBe(true)
    expect(await controller.createDocument()).toBe(true)
    expect(await documents()).toEqual(['Other.md', 'Part/Draft.md', 'Part/Untitled.md'])

    expect(await controller.createDocument(null)).toBe(true)
    expect(await documents()).toEqual(['Other.md', 'Untitled.md', 'Part/Draft.md'])
    controller.dispose()
  })

  it('stays when the new one in another folder cannot be created', async () => {
    const { controller, documents } = await startDocument()
    expect(await controller.createDocument('Gone')).toBe(false)
    expect(controller.current).toMatchObject({
      activePath: 'Untitled.md',
      error: { code: 'NOT_FOUND' },
    })
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })

  it('is removed when another document opens, without the Trash', async () => {
    const { controller, filesystem, metadata, documents } = await startDocument()
    const trash = vi.spyOn(filesystem, 'trashEntry')
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md'])
    expect(controller.current.entries.map(({ path }) => path)).toEqual(['Other.md'])
    expect(controller.current.recentDocuments.map(({ path }) => path)).toEqual(['Other.md'])
    expect(controller.current).toMatchObject({ activePath: 'Other.md', error: undefined })
    const id = filesystem.descriptor.id
    expect(await metadata.getTemporaryName(id, 'Untitled.md')).toBeNull()
    expect(await metadata.getDocumentState(id, 'Untitled.md')).toBeNull()
    expect(trash).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('is removed after the app started again, too', async () => {
    const first = await startDocument()
    expect(await first.close()).toBe('close')
    expect(await first.documents()).toEqual(['Other.md', 'Untitled.md'])
    first.controller.dispose()

    const again = await openWindow(first)
    expect(again.controller.current.activePath).toBe('Untitled.md')
    await again.controller.createDocument()
    expect(await again.documents()).toEqual(['Other.md', 'Untitled.md'])
    await again.controller.openDocument('Other.md')
    expect(await again.documents()).toEqual(['Other.md'])
    again.controller.dispose()
  })

  it('stays if it ever had text', async () => {
    const { controller, write, pause, documents } = await startDocument()
    write('Shopping')
    write('')
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])

    await controller.openDocument('Untitled.md')
    write('⏎')
    await pause()
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })

  it('stays if the writer chose its name', async () => {
    const { controller, documents } = await startDocument()
    await controller.renameEntry('Untitled.md', 'Draft.md')
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Draft.md', 'Other.md'])
    controller.dispose()
  })

  it('stays if the next document cannot be read', async () => {
    const { controller, documents } = await startDocument()
    expect(await controller.openDocument('Missing.md')).toBe(false)
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md'])
    controller.dispose()
  })

  it('stays if it has text that was not put there in this window', async () => {
    const { controller, filesystem, documents } = await startDocument()
    const remove = vi.spyOn(filesystem, 'removeEmptyDocument')
    // Too late for the window to notice.
    remove.mockImplementationOnce(async (...args) => {
      await filesystem.replaceExternally('Untitled.md', encoder.encode('From elsewhere.\n'))
      return filesystem.removeEmptyDocument(...args)
    })
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    expect(controller.current.error).toBeUndefined()
    controller.dispose()
  })

  it('is removed when another document is opened while it is created', async () => {
    const { controller, documents } = await openWindow()
    await Promise.all([controller.createDocument(), controller.openDocument('Other.md')])
    expect(controller.current.activePath).toBe('Other.md')
    expect(await documents()).toEqual(['Other.md'])
    controller.dispose()
  })

  it('stays if another file took its path', async () => {
    const { controller, filesystem, documents } = await startDocument()
    vi.spyOn(filesystem, 'scan').mockResolvedValueOnce({
      entries: controller.current.entries,
      skipped: [],
    })
    // Empty like the one before, but not the one that Wordyful made.
    await filesystem.trashEntry(filesystem.descriptor.id, 'Untitled.md')
    await filesystem.createDocument(filesystem.descriptor.id, 'Untitled.md')
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })

  it('stays if an unsaved version of it was kept', async () => {
    const metadata = new InMemoryMetadataRepository()
    await metadata.upsertRecoveryDraft('memory-workspace', {
      path: 'Untitled.md',
      baseHash: 'base',
      markdownBytes: encoder.encode('Unsaved.\n'),
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    })
    const { controller, documents } = await startDocument({ metadata })
    expect(controller.current.recoveryDraft?.path).toBe('Untitled.md')
    await controller.openDocument('Other.md')
    expect(await documents()).toEqual(['Other.md', 'Untitled.md'])
    controller.dispose()
  })
})

describe('a new document that is deleted elsewhere', () => {
  const trash = ({ filesystem }: Window) =>
    filesystem.trashEntry(filesystem.descriptor.id, 'Untitled.md')

  it('closes while it is empty', async () => {
    const opened = await startDocument()
    await trash(opened)
    await settle()
    expect(opened.controller.current).toMatchObject({
      screen: 'workspace-empty',
      activePath: undefined,
    })
    opened.controller.dispose()
  })

  it('closes when it is saved, if the window did not notice', async () => {
    const opened = await startDocument()
    vi.spyOn(opened.filesystem, 'scan').mockResolvedValue({
      entries: opened.controller.current.entries,
      skipped: [],
    })
    await trash(opened)
    await settle()
    expect(opened.controller.current.activePath).toBe('Untitled.md')
    expect(await opened.controller.manualSave()).toBe(true)
    expect(opened.controller.current).toMatchObject({
      screen: 'workspace-empty',
      activePath: undefined,
    })
    opened.controller.dispose()
  })

  it('stays open with its text', async () => {
    const opened = await startDocument()
    opened.write('Shopping list')
    await opened.pause()
    await trash(opened)
    await settle()
    expect(opened.controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Untitled.md',
    })
    opened.controller.dispose()
  })
})

describe('a new document in two windows', () => {
  async function twoWindows() {
    const first = await startDocument()
    const second = await openWindow(first)
    expect(second.controller.current.activePath).toBe('Untitled.md')
    return { first, second }
  }

  it('leaves the other window without a document once it is removed', async () => {
    const { first, second } = await twoWindows()
    await first.controller.openDocument('Other.md')
    await settle()
    expect(second.controller.current).toMatchObject({
      screen: 'workspace-empty',
      activePath: undefined,
      error: undefined,
    })
    await second.controller.createDocument()
    expect(second.controller.current.activePath).toBe('Untitled.md')
    expect(await second.documents()).toEqual(['Other.md', 'Untitled.md'])
    first.controller.dispose()
    second.controller.dispose()
  })

  it('keeps text that the other window has not saved', async () => {
    const { first, second } = await twoWindows()
    second.write('Shopping list')
    await first.controller.openDocument('Other.md')
    await settle()
    expect(second.controller.current).toMatchObject({ activePath: 'Untitled.md' })
    await second.pause()
    // It can be saved as a copy from here.
    expect(second.controller.current).toMatchObject({
      screen: 'document-conflicted',
      activePath: 'Untitled.md',
      conflictDialogOpen: true,
    })
    first.controller.dispose()
    second.controller.dispose()
  })

  it('is not named by the window that only shows it', async () => {
    const first = await startDocument()
    first.write('Shopping list')
    await first.pause()
    const second = await openWindow(first)
    expect(second.controller.current.activePath).toBe('Untitled.md')
    await second.controller.openDocument('Other.md')
    expect(await first.documents()).toEqual(['Other.md', 'Untitled.md'])

    first.write('Shopping list⏎')
    await first.pause()
    expect(first.controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Shopping list.md',
    })
    first.controller.dispose()
    second.controller.dispose()
  })

  it('stays if the other window could not save its text, which is also kept', async () => {
    const { first, second } = await twoWindows()
    const { filesystem, metadata } = first
    vi.spyOn(filesystem, 'atomicWrite').mockRejectedValueOnce({
      code: 'WRITE_FAILED',
      message: 'The disk is full.',
    })
    second.write('Shopping list')
    await second.pause()
    expect(second.controller.current.saveState).toBe('failed')

    await first.controller.openDocument('Other.md')
    expect(await first.documents()).toEqual(['Other.md', 'Untitled.md'])
    const draft = await metadata.getRecoveryDraft(filesystem.descriptor.id, 'Untitled.md')
    expect(decoder.decode(draft?.markdownBytes)).toBe('Shopping list\n')
    first.controller.dispose()
    second.controller.dispose()
  })

  it('stays if the other window had text in it', async () => {
    const { first, second } = await twoWindows()
    second.write('Shopping')
    second.write('')
    await second.pause()
    await first.controller.openDocument('Other.md')
    expect(await first.documents()).toEqual(['Other.md', 'Untitled.md'])
    first.controller.dispose()
    second.controller.dispose()
  })
})
