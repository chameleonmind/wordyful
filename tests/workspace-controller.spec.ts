// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryScheduler } from '../src/adapters/in-memory/scheduler'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { WorkspaceController } from '../src/application/workspace-controller'
import { defaultWorkspaceSettings } from '../src/domain/contracts'
import { selection, settle, stubEditor, stubWindow } from './application-support'

import type {
  CloseDecision,
  EditorPort,
  RecentWorkspace,
  WindowAdapter,
  WorkspaceFilesystem,
} from '../src/domain/contracts'

const encoder = new TextEncoder()
async function openWorkspace({
  watchAvailable = true,
  editor = stubEditor(),
  window = stubWindow(),
  metadata = new InMemoryMetadataRepository(),
  scheduler = new InMemoryScheduler(),
  setScrollTop = (_value: number) => {},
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
    metadata,
    window,
    scheduler,
    editor,
    getScrollTop: () => 0,
    setScrollTop,
  })
  await controller.openWorkspace()
  await controller.openDocument('Draft.md', false)
  expect(controller.current.activePath).toBe('Draft.md')
  const scan = vi.spyOn(filesystem, 'scan')
  return { controller, filesystem, scan }
}

interface WorkspaceInput {
  blur: () => void
  edit: () => void
  moveCursor: () => void
}

/** Opens Draft.md with a window that can blur and an editor that can be typed in. */
async function openWithInput() {
  let blur = () => {}
  let changed: Parameters<EditorPort['onChange']>[0] = () => {}
  let cursor = 1
  const metadata = new InMemoryMetadataRepository()
  const { controller, filesystem } = await openWorkspace({
    metadata,
    editor: {
      ...stubEditor(),
      serialize: () => ({ ok: true, markdown: '# Edited\n' }),
      getSelection: () => ({ ...selection, anchor: cursor, head: cursor }),
      onChange: (listener) => {
        changed = listener
        return () => {}
      },
    },
    window: {
      ...stubWindow(),
      onBlur: (listener) => {
        blur = listener
        return () => {}
      },
    },
  })
  await controller.start()
  const input: WorkspaceInput = {
    blur: () => blur(),
    edit: () => changed({ revision: 1 }),
    moveCursor: () => (cursor = 6),
  }
  return { controller, filesystem, metadata, input }
}

const paths = (controller: WorkspaceController) =>
  controller.current.entries.map(({ path }) => path)

const novel: RecentWorkspace = {
  canonicalPath: '/writing/Novel',
  displayName: 'Novel',
  lastOpenedAt: '2026-12-02T10:00:00.000Z',
  available: true,
}
const notes: RecentWorkspace = {
  canonicalPath: '/writing/Notes',
  displayName: 'Notes',
  lastOpenedAt: '2026-12-01T10:00:00.000Z',
  available: true,
}

/** An app that was used before, as it is when a window opens. */
function launch({
  autoOpen = true,
  recent = [novel, notes],
  lastDocumentPath = 'Part/Draft.md' as string | null,
  documents = { 'Another.md': '# Another\n', 'Part/Draft.md': '# Draft\n' } as Record<
    string,
    string
  >,
} = {}) {
  const filesystem = new InMemoryWorkspaceFilesystem({
    documents: Object.fromEntries(
      Object.entries(documents).map(([path, markdown]) => [path, encoder.encode(markdown)]),
    ),
  })
  const metadata = new InMemoryMetadataRepository({
    workspaceId: filesystem.descriptor.id,
    state: { ...defaultWorkspaceSettings, lastDocumentPath },
    recent,
  })
  return { ...launchOn({ filesystem, metadata }, autoOpen), filesystem, metadata }
}

/** Starting the app again with the same disk and metadata is a second call. */
function launchOn(
  disk: { filesystem: InMemoryWorkspaceFilesystem; metadata: InMemoryMetadataRepository },
  autoOpen = true,
) {
  const window = stubWindow()
  const controller = new WorkspaceController({
    ...disk,
    window,
    scheduler: new InMemoryScheduler(),
    editor: stubEditor(),
    getScrollTop: () => 0,
    setScrollTop: () => {},
    autoOpen,
  })
  return { controller, window }
}

/** Every screen the window shows, in order. */
function screensOf(controller: WorkspaceController) {
  const screens: string[] = []
  controller.subscribe(({ screen }) => {
    if (screens.at(-1) !== screen) screens.push(screen)
  })
  return screens
}

describe('WorkspaceController starting the app', () => {
  it('opens the last used workspace with its last used document, and nothing before it', async () => {
    const { controller, filesystem } = launch()
    const reopen = vi.spyOn(filesystem, 'reopenWorkspace')
    const screens = screensOf(controller)

    await controller.start()

    expect(reopen.mock.calls).toEqual([['/writing/Novel']])
    expect(controller.current.activePath).toBe('Part/Draft.md')
    expect(screens).toEqual(['workspace-opening', 'document-loading', 'document-editable'])
    controller.dispose()
  })

  /** Asks for a new document while the last used one is loading. */
  async function createWhileLoading({ controller, metadata }: ReturnType<typeof launch>) {
    const { getDocumentState } = metadata
    let goOn = () => {}
    const load = vi.spyOn(metadata, 'getDocumentState')
    load.mockImplementationOnce(async (...document) => {
      await new Promise<void>((resolve) => (goOn = resolve))
      return getDocumentState.apply(metadata, document)
    })
    const started = controller.start()
    await vi.waitFor(() => expect(load).toHaveBeenCalled())
    expect(controller.current.screen).toBe('document-loading')
    const created = controller.createDocument()
    // Long enough to create one, if it does not wait.
    await new Promise((resolve) => setTimeout(resolve, 30))
    goOn()
    await started
    return created
  }

  it('creates a new document after the last used one has loaded, not in the middle', async () => {
    const launched = launch()
    expect(await createWhileLoading(launched)).toBe(true)
    expect(launched.controller.current.activePath).toBe('Part/Untitled.md')
    launched.controller.dispose()
  })

  it('creates none when the last used document turns out to have a recovery draft', async () => {
    const launched = launch()
    const { controller, filesystem, metadata } = launched
    await metadata.upsertRecoveryDraft(filesystem.descriptor.id, {
      path: 'Part/Draft.md',
      baseHash: '',
      markdownBytes: encoder.encode('Recovered\n'),
      createdAt: '',
      updatedAt: '',
    })
    expect(await createWhileLoading(launched)).toBe(false)
    expect(controller.current.activePath).toBe('Part/Draft.md')
    expect(controller.current.recoveryDraft).toBeDefined()
    expect(paths(controller)).not.toContain('Part/Untitled.md')
    controller.dispose()
  })

  it('goes on saying why the workspace is unavailable when a new document is asked for', async () => {
    const { controller, filesystem } = launch({ lastDocumentPath: null })
    await controller.start()
    const reason = { code: 'NOT_FOUND', message: 'The workspace was moved.' } as const
    vi.spyOn(filesystem, 'scan').mockRejectedValue(reason)
    await controller.refreshTree()
    vi.spyOn(filesystem, 'createDocument').mockRejectedValue({
      code: 'NOT_FOUND',
      message: 'Gone.',
    })
    expect(await controller.createDocument()).toBe(false)
    expect(controller.current).toMatchObject({ screen: 'fatal-workspace-error', error: reason })
    controller.dispose()
  })

  it('shows the welcome screen when no workspace was used yet', async () => {
    const { controller } = launch({ recent: [] })
    const screens = screensOf(controller)
    await controller.start()
    expect(screens).toEqual(['workspace-opening', 'welcome'])
    controller.dispose()
  })

  it('shows the welcome screen when the recent workspaces cannot be read', async () => {
    const { controller, metadata } = launch()
    metadata.listRecentWorkspaces = () => Promise.reject(new Error('database is locked'))
    await controller.start()
    expect(controller.current).toMatchObject({ screen: 'welcome', metadataDegraded: true })
    controller.dispose()
  })

  it('shows the welcome screen in a window opened for another workspace', async () => {
    const { controller, filesystem } = launch({ autoOpen: false })
    const reopen = vi.spyOn(filesystem, 'reopenWorkspace')
    const screens = screensOf(controller)

    await controller.start()

    expect(screens).toEqual(['welcome'])
    expect(controller.current.recentWorkspaces).toEqual([novel, notes])
    expect(reopen).not.toHaveBeenCalled()
    controller.dispose()
  })
})

describe('WorkspaceController when the workspace cannot be opened', () => {
  const gone = { code: 'NOT_FOUND', message: 'The workspace was moved.' }

  it('starts on the welcome screen, names the workspace, and opens no other', async () => {
    const { controller, filesystem } = launch()
    const reopen = vi.spyOn(filesystem, 'reopenWorkspace').mockRejectedValue(gone)

    await controller.start()

    expect(reopen).toHaveBeenCalledTimes(1)
    expect(controller.current).toMatchObject({
      screen: 'welcome',
      openFailure: '“Novel” could not be opened. The workspace was moved.',
      recentWorkspaces: [novel, notes],
    })
    controller.dispose()
  })

  it('stays on the welcome screen, where another attempt can succeed', async () => {
    const { controller, filesystem } = launch({ autoOpen: false })
    await controller.start()
    vi.spyOn(filesystem, 'reopenWorkspace').mockRejectedValueOnce(gone)

    await controller.openWorkspace(notes.canonicalPath)
    expect(controller.current).toMatchObject({
      screen: 'welcome',
      openFailure: '“Notes” could not be opened. The workspace was moved.',
    })

    await controller.openWorkspace(notes.canonicalPath)
    expect(controller.current.screen).toBe('document-editable')
    expect(controller.current.openFailure).toBeUndefined()
    controller.dispose()
  })

  it.each([
    [
      { ...gone, path: '/writing/Essays' },
      '“Essays” could not be opened. The workspace was moved.',
    ],
    [gone, 'The workspace could not be opened. The workspace was moved.'],
  ])('names a chosen workspace if it can', async (failure, message) => {
    const { controller, filesystem } = launch({ autoOpen: false })
    await controller.start()
    vi.spyOn(filesystem, 'openWorkspace').mockRejectedValueOnce(failure)
    await controller.openWorkspace()
    expect(controller.current).toMatchObject({ screen: 'welcome', openFailure: message })
    controller.dispose()
  })

  it('drops the message once a workspace is removed from the list', async () => {
    const { controller, filesystem } = launch()
    vi.spyOn(filesystem, 'reopenWorkspace').mockRejectedValue(gone)
    await controller.start()
    await controller.forgetRecentWorkspace(novel.canonicalPath)
    expect(controller.current.recentWorkspaces).toEqual([notes])
    expect(controller.current.openFailure).toBeUndefined()
    controller.dispose()
  })

  it('opens one workspace when two are chosen at once', async () => {
    const { controller, filesystem } = launch({ autoOpen: false })
    await controller.start()
    const reopen = vi.spyOn(filesystem, 'reopenWorkspace')
    await Promise.all([
      controller.openWorkspace(novel.canonicalPath),
      controller.openWorkspace(notes.canonicalPath),
    ])
    expect(reopen.mock.calls).toEqual([[novel.canonicalPath]])
    expect(controller.current.screen).toBe('document-editable')
    controller.dispose()
  })
})

describe('WorkspaceController when the contents of the workspace cannot be read', () => {
  const unreadable = { code: 'PERMISSION_DENIED', message: 'Wordyful may not read it.' }

  /** Neither the tree nor the metadata inside the workspace can be read. */
  async function launchUnreadable() {
    const app = launch()
    const scan = vi.spyOn(app.filesystem, 'scan').mockRejectedValue(unreadable)
    const migrate = vi.spyOn(app.metadata, 'migrate').mockRejectedValue(new Error('no access'))
    const read = vi.spyOn(app.metadata, 'getWorkspaceState').mockRejectedValue(new Error('no'))
    await app.controller.start()
    return {
      ...app,
      makeReadable: () => [scan, migrate, read].forEach((spy) => spy.mockRestore()),
    }
  }

  it('says that the workspace is unavailable', async () => {
    const { controller } = await launchUnreadable()
    expect(controller.current).toMatchObject({
      screen: 'fatal-workspace-error',
      error: unreadable,
    })
    controller.dispose()
  })

  it.each(['refreshTree', 'refreshWorkspace'] as const)(
    'opens the last used document once %s can read them',
    async (retry) => {
      const { controller, makeReadable } = await launchUnreadable()
      await controller[retry]()
      expect(controller.current.screen).toBe('fatal-workspace-error')

      makeReadable()
      await controller[retry]()

      expect(controller.current).toMatchObject({
        screen: 'document-editable',
        activePath: 'Part/Draft.md',
        metadataDegraded: false,
      })
      controller.dispose()
    },
  )

  it('opens the workspace when a change outside makes them readable', async () => {
    const { controller, filesystem, makeReadable } = await launchUnreadable()
    makeReadable()
    await filesystem.createDocument(filesystem.descriptor.id, 'New.md')
    await vi.waitFor(() => expect(controller.current.activePath).toBe('Part/Draft.md'))
    expect(paths(controller)).toContain('New.md')
    controller.dispose()
  })

  it('keeps typewriter mode as it was set while they could not be read', async () => {
    const { controller, metadata, makeReadable } = await launchUnreadable()
    const store = vi.spyOn(metadata, 'setWorkspaceState').mockRejectedValue(new Error('no'))
    await controller.setTypewriterMode(false)
    store.mockRestore()
    makeReadable()
    await controller.refreshTree()
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      typewriterEnabled: false,
    })
    controller.dispose()
  })

  it('opens the last used document of one that becomes readable while it opens', async () => {
    const { controller, filesystem, metadata } = launch()
    let readable = false
    const scan = filesystem.scan.bind(filesystem)
    vi.spyOn(filesystem, 'scan').mockImplementation((id) => {
      readable = true
      return scan(id)
    })
    const getWorkspaceState = metadata.getWorkspaceState.bind(metadata)
    vi.spyOn(metadata, 'getWorkspaceState').mockImplementation(async (id) => {
      if (!readable) throw { code: 'DATABASE_FAILED', message: 'Metadata is unavailable.' }
      return getWorkspaceState(id)
    })
    await controller.start()
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Part/Draft.md',
      metadataDegraded: false,
    })
    controller.dispose()
  })
})

describe('WorkspaceController when an open workspace becomes unavailable', () => {
  it('does not call it ready when it disappears while its document opens', async () => {
    const { controller, filesystem } = launch()
    const watch = vi.spyOn(filesystem, 'watch')
    vi.spyOn(filesystem, 'readDocument').mockImplementationOnce(async () => {
      watch.mock.calls[0]![1]({ type: 'root-unavailable', reason: 'missing' })
      throw { code: 'NOT_FOUND', message: 'The file or folder no longer exists.' }
    })
    await controller.start()
    expect(controller.current).toMatchObject({
      screen: 'fatal-workspace-error',
      error: { message: expect.stringContaining('The workspace was moved') },
    })

    await controller.refreshTree()
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Part/Draft.md',
    })
    controller.dispose()
  })

  it.each([
    [
      'missing',
      'NOT_FOUND',
      'The workspace was moved, renamed or deleted, or its drive is not connected.',
    ],
    ['permission', 'PERMISSION_DENIED', 'Wordyful does not have permission to read the workspace.'],
    ['watcher-error', 'NOT_FOUND', 'Wordyful can no longer see changes in the workspace.'],
  ] as const)('gives only the reason (%s)', async (reason, code, message) => {
    const { controller, filesystem } = launch()
    const watch = vi.spyOn(filesystem, 'watch')
    await controller.start()
    watch.mock.calls[0]![1]({ type: 'root-unavailable', reason })
    expect(controller.current).toMatchObject({
      screen: 'fatal-workspace-error',
      error: { code, message },
    })
    controller.dispose()
  })
})

describe('WorkspaceController with a last used document', () => {
  async function relaunch({ filesystem, metadata }: ReturnType<typeof launch>) {
    const { controller } = launchOn({ filesystem, metadata })
    await controller.start()
    return controller
  }

  it.each([
    ['it is gone', 'Gone.md'],
    ['there never was one', null],
  ])('opens no document when %s', async (_, lastDocumentPath) => {
    const { controller } = launch({ lastDocumentPath })
    const screens = screensOf(controller)
    await controller.start()
    expect(screens).toEqual(['workspace-opening', 'workspace-empty'])
    expect(controller.current.activePath).toBeUndefined()
    expect(controller.current.openFailure).toBeUndefined()
    controller.dispose()
  })

  it('names the document when it cannot be read, until another one opens', async () => {
    const { controller, filesystem } = launch()
    vi.spyOn(filesystem, 'readDocument').mockRejectedValueOnce({
      code: 'PERMISSION_DENIED',
      message: 'Wordyful no longer has permission to access this item.',
    })
    await controller.start()
    expect(controller.current).toMatchObject({
      screen: 'workspace-empty',
      openFailure:
        '“Part/Draft” could not be opened. Wordyful no longer has permission to access this item.',
    })

    expect(controller.current.activePath).toBeUndefined()

    await controller.createDocument()
    expect(controller.current.openFailure).toBeUndefined()
    controller.dispose()
  })

  it('names the document when its folder cannot be read', async () => {
    const { controller, filesystem } = launch()
    filesystem.unreadableDirectories.add('Part')
    vi.spyOn(filesystem, 'readDocument').mockRejectedValueOnce({
      code: 'PERMISSION_DENIED',
      message: 'Wordyful no longer has permission to access this item.',
    })
    await controller.start()
    expect(controller.current.screen).toBe('workspace-empty')
    expect(controller.current.openFailure).toMatch('“Part/Draft” could not be opened.')
    controller.dispose()
  })

  it('opens no document when only another spelling of its name is left', async () => {
    const { controller, filesystem } = launch()
    const read = filesystem.readDocument.bind(filesystem)
    // Like a volume that ignores letter case.
    vi.spyOn(filesystem, 'readDocument').mockImplementation(async (id, path) => ({
      ...(await read(id, path === 'Part/Draft.md' ? 'Part/draft.md' : path)),
      path,
    }))
    await filesystem.renameEntry(filesystem.descriptor.id, 'Part/Draft.md', 'Part/draft.md')
    await controller.start()
    expect(controller.current.screen).toBe('workspace-empty')
    expect(controller.current.openFailure).toBeUndefined()
    controller.dispose()
  })

  it('counts a read-only document', async () => {
    const app = launch({ documents: { 'Draft.md': '# Draft\n', 'Cover.md': '![](cover.png)\n' } })
    await app.controller.start()
    await app.controller.openDocument('Draft.md')
    await app.controller.openDocument('Cover.md')
    app.controller.dispose()

    const controller = await relaunch(app)
    expect(controller.current).toMatchObject({
      screen: 'document-read-only',
      activePath: 'Cover.md',
    })
    controller.dispose()
  })

  it.each([
    ['renamed', 'renameEntry', 'Part/Draft.md', 'Part/Final.md', 'Part/Final.md'],
    ['moved', 'moveEntry', 'Part/Draft.md', 'Draft.md', 'Draft.md'],
    ['in a renamed folder', 'renameEntry', 'Part', 'Book', 'Book/Draft.md'],
  ] as const)('keeps one that was %s', async (_, relocate, from, to, path) => {
    const app = launch()
    await app.controller.start()
    expect(await app.controller[relocate](from, to)).toBe(true)
    app.controller.dispose()

    const controller = await relaunch(app)
    expect(controller.current.activePath).toBe(path)
    controller.dispose()
  })
})

describe('WorkspaceController recent documents', () => {
  const recentPaths = (controller: WorkspaceController) =>
    controller.current.recentDocuments.map(({ path }) => path)

  it('lists the documents that were open, the last used one first', async () => {
    const { controller } = await openWorkspace()
    expect(recentPaths(controller)).toEqual(['Draft.md'])
    await controller.openDocument('Other.md')
    expect(recentPaths(controller)).toEqual(['Other.md', 'Draft.md'])
    await controller.openDocument('Draft.md')
    expect(recentPaths(controller)).toEqual(['Draft.md', 'Other.md'])
    controller.dispose()
  })

  it('counts a read-only document', async () => {
    const { controller } = launch({
      documents: { 'Draft.md': '# Draft\n', 'Cover.md': '![](cover.png)\n' },
      lastDocumentPath: 'Draft.md',
    })
    await controller.start()
    await controller.openDocument('Cover.md')
    expect(controller.current.screen).toBe('document-read-only')
    expect(recentPaths(controller)).toEqual(['Cover.md', 'Draft.md'])
    controller.dispose()
  })

  it('lists ten, and fills up with older ones when some are gone', async () => {
    const names = Array.from({ length: 13 }, (_, index) => `${index + 1}.md`)
    const { controller, filesystem } = launch({
      documents: Object.fromEntries(names.map((name) => [name, '# Text\n'])),
      lastDocumentPath: null,
    })
    await controller.start()
    for (const name of names) await controller.openDocument(name)
    expect(recentPaths(controller)).toEqual(names.slice(3).reverse())

    // In Finder, which the workspace watch reports.
    await filesystem.trashEntry(filesystem.descriptor.id, '12.md')
    await filesystem.trashEntry(filesystem.descriptor.id, '11.md')
    await settle()
    expect(recentPaths(controller)).toEqual(
      ['13', '10', '9', '8', '7', '6', '5', '4', '3', '2'].map((name) => `${name}.md`),
    )
    controller.dispose()
  })

  it.each([
    ['renamed', 'renameEntry', 'Part/Draft.md', 'Part/Final.md', 'Part/Final.md'],
    ['moved', 'moveEntry', 'Part/Draft.md', 'Draft.md', 'Draft.md'],
    ['in a renamed folder', 'renameEntry', 'Part', 'Book', 'Book/Draft.md'],
  ] as const)('keeps the place of one that was %s', async (_, relocate, from, to, path) => {
    const { controller } = launch()
    await controller.start()
    await controller.openDocument('Another.md')
    expect(recentPaths(controller)).toEqual(['Another.md', 'Part/Draft.md'])

    expect(await controller[relocate](from, to)).toBe(true)
    expect(recentPaths(controller)).toEqual(['Another.md', path])
    controller.dispose()
  })

  it.each([
    ['trashed', 'Part/Draft.md'],
    ['in a trashed folder', 'Part'],
  ])('forgets one that was %s', async (_, trashed) => {
    const { controller, filesystem } = launch()
    await controller.start()
    await controller.openDocument('Another.md')
    expect(await controller.trashEntry(trashed)).toBe(true)
    expect(recentPaths(controller)).toEqual(['Another.md'])

    // Another document that gets the same path was not open yet.
    if (trashed === 'Part') await filesystem.createDirectory(filesystem.descriptor.id, 'Part')
    await filesystem.createDocument(filesystem.descriptor.id, 'Part/Draft.md')
    await settle()
    expect(paths(controller)).toContain('Part/Draft.md')
    expect(recentPaths(controller)).toEqual(['Another.md'])
    controller.dispose()
  })

  it('has those of the last time before a document opens', async () => {
    const app = launch({ lastDocumentPath: null })
    await app.controller.start()
    await app.controller.openDocument('Another.md')
    app.controller.dispose()
    // The last used document is gone, so none opens.
    await app.metadata.setWorkspaceState(app.filesystem.descriptor.id, {
      lastDocumentPath: 'Gone.md',
    })

    const { controller } = launchOn(app)
    await controller.start()
    expect(controller.current.screen).toBe('workspace-empty')
    expect(recentPaths(controller)).toEqual(['Another.md'])
    controller.dispose()
  })

  it('has those another window used once it reads them again', async () => {
    const app = launch()
    await app.controller.start()
    const { controller: other } = launchOn(app)
    await other.start()
    await other.openDocument('Another.md')

    await app.controller.refreshRecentDocuments()
    expect(recentPaths(app.controller)).toEqual(['Another.md', 'Part/Draft.md'])
    other.dispose()
    app.controller.dispose()
  })

  it('has the open document, even if another window used ten others since', async () => {
    const others = Array.from({ length: 10 }, (_, index) => `${index + 1}.md`)
    const app = launch({
      documents: Object.fromEntries(['Draft.md', ...others].map((name) => [name, '# Text\n'])),
      lastDocumentPath: 'Draft.md',
    })
    await app.controller.start()
    const { controller: other } = launchOn(app)
    await other.start()
    for (const name of others) await other.openDocument(name)

    await app.controller.refreshRecentDocuments()
    expect(recentPaths(app.controller)).toEqual([...others.slice(1).reverse(), 'Draft.md'])
    other.dispose()
    app.controller.dispose()
  })

  it.each([
    ['an editable', '# Draft\n', '# Changed\n'],
    ['a read-only', '![](cover.png)\n', '![](other.png)\n'],
  ])('does not count it as a use when %s document reloads', async (_, before, after) => {
    const app = launch({ documents: { 'Another.md': '# Another\n', 'Part/Draft.md': before } })
    await app.controller.start()
    const { controller: other } = launchOn(app)
    await other.start()
    await other.openDocument('Another.md')

    await app.filesystem.replaceExternally('Part/Draft.md', encoder.encode(after))
    await vi.waitFor(() => expect(app.controller.current.externalReloaded).toBe(true))
    await app.controller.refreshRecentDocuments()
    expect(recentPaths(app.controller)).toEqual(['Another.md', 'Part/Draft.md'])
    other.dispose()
    app.controller.dispose()
  })

  it('keeps the newer list when an older read finishes last', async () => {
    const { controller, metadata } = launch()
    await controller.start()
    let finishOlder = (_paths: string[]) => {}
    vi.spyOn(metadata, 'listRecentDocuments').mockImplementationOnce(
      () => new Promise((resolve) => (finishOlder = resolve)),
    )
    const older = controller.refreshRecentDocuments()
    await controller.openDocument('Another.md')
    finishOlder(['Part/Draft.md'])
    await older
    expect(recentPaths(controller)).toEqual(['Another.md', 'Part/Draft.md'])
    controller.dispose()
  })

  it('opens documents when the list cannot be read', async () => {
    const { controller, metadata } = launch()
    vi.spyOn(metadata, 'listRecentDocuments').mockRejectedValue(new Error('database is locked'))
    await controller.start()
    expect(await controller.openDocument('Another.md')).toBe(true)
    expect(await controller.renameEntry('Another.md', 'Other.md')).toBe(true)
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Other.md',
      metadataDegraded: true,
      error: undefined,
    })
    // It takes no database to know which one is open.
    expect(recentPaths(controller)).toEqual(['Other.md'])
    controller.dispose()
  })

  it('adds only the open document when a use cannot be stored', async () => {
    const { controller, metadata } = launch()
    await controller.start()
    vi.spyOn(metadata, 'setWorkspaceState').mockRejectedValue(new Error('database is locked'))
    expect(await controller.openDocument('Another.md')).toBe(true)
    expect(recentPaths(controller)).toEqual(['Part/Draft.md', 'Another.md'])
    expect(controller.current.metadataDegraded).toBe(true)
    controller.dispose()
  })
})

describe('WorkspaceController restoring the scroll position', () => {
  it('scrolls on the frame after the document loads', async () => {
    const metadata = new InMemoryMetadataRepository()
    await metadata.upsertDocumentState('memory-workspace', {
      path: 'Draft.md',
      cursorAnchor: 1,
      cursorHead: 1,
      scrollTop: 240,
      wordCount: 1,
      readingTimeMinutes: 1,
      lastKnownHash: '',
      lastModifiedNs: '0',
      sizeBytes: 8,
      lastOpenedAt: '',
      updatedAt: '',
    })
    const scheduler = new InMemoryScheduler()
    const setScrollTop = vi.fn<(value: number) => void>()
    const { controller } = await openWorkspace({ metadata, scheduler, setScrollTop })
    expect(setScrollTop).not.toHaveBeenCalled()

    scheduler.runFrame()

    expect(setScrollTop.mock.calls).toEqual([[240]])
    controller.dispose()
  })

  it('starts a document without a stored position at the top', async () => {
    const scheduler = new InMemoryScheduler()
    const setScrollTop = vi.fn<(value: number) => void>()
    const { controller } = await openWorkspace({ scheduler, setScrollTop })

    scheduler.runFrame()

    expect(setScrollTop.mock.calls).toEqual([[0]])
    controller.dispose()
  })

  it('leaves a reloaded document without a stored position where it is', async () => {
    const scheduler = new InMemoryScheduler()
    const setScrollTop = vi.fn<(value: number) => void>()
    const { controller, filesystem } = await openWorkspace({ scheduler, setScrollTop })
    scheduler.runFrame()
    setScrollTop.mockClear()

    await filesystem.replaceExternally('Draft.md', encoder.encode('# External\n'))
    await vi.waitFor(() => expect(controller.current.externalReloaded).toBe(true))
    scheduler.runFrame()

    expect(setScrollTop).not.toHaveBeenCalled()
    controller.dispose()
  })
})

describe('WorkspaceController typewriter mode', () => {
  /** An editor that lists the typewriter settings and document loads it was given, in order. */
  function recordingEditor() {
    const calls: string[] = []
    const editor: EditorPort = {
      ...stubEditor(),
      load: async () => void calls.push('load'),
      setTypewriterMode: (enabled) => void calls.push(enabled ? 'on' : 'off'),
    }
    return { calls, editor }
  }

  it('is on by default', async () => {
    const { calls, editor } = recordingEditor()
    const { controller } = await openWorkspace({ editor })
    expect(calls).toEqual(['on', 'load'])
    expect(controller.current.typewriterEnabled).toBe(true)
    controller.dispose()
  })

  it('applies the stored setting before the first document loads', async () => {
    const metadata = new InMemoryMetadataRepository()
    await metadata.setWorkspaceState('memory-workspace', { typewriterEnabled: false })
    const { calls, editor } = recordingEditor()
    const { controller } = await openWorkspace({ editor, metadata })
    expect(calls).toEqual(['off', 'load'])
    expect(controller.current.typewriterEnabled).toBe(false)
    controller.dispose()
  })

  it('uses the default when the setting cannot be read', async () => {
    const metadata = new InMemoryMetadataRepository()
    metadata.getWorkspaceState = () => Promise.reject(new Error('database is locked'))
    const { calls, editor } = recordingEditor()
    const { controller } = await openWorkspace({ editor, metadata })
    expect(calls).toEqual(['on', 'load'])
    expect(controller.current.typewriterEnabled).toBe(true)
    controller.dispose()
  })

  it('applies a change at once and keeps it for the next time the workspace opens', async () => {
    const metadata = new InMemoryMetadataRepository()
    const { calls, editor } = recordingEditor()
    const { controller } = await openWorkspace({ editor, metadata })

    const stored = controller.setTypewriterMode(false)
    expect(calls).toEqual(['on', 'load', 'off'])
    expect(controller.current.typewriterEnabled).toBe(false)
    await stored
    controller.dispose()

    const { controller: reopened } = await openWorkspace({ metadata })
    expect(reopened.current.typewriterEnabled).toBe(false)
    reopened.dispose()
  })

  it('keeps a change that cannot be stored, and says so until one is stored', async () => {
    const { controller, metadata, input } = await openWithInput()
    const store = metadata.setWorkspaceState.bind(metadata)
    metadata.setWorkspaceState = () => Promise.reject(new Error('disk is full'))

    await controller.setTypewriterMode(false)
    expect(controller.current).toMatchObject({ typewriterEnabled: false, metadataDegraded: true })

    // Typing and saving go on, but the setting is still not stored.
    input.edit()
    await controller.manualSave()
    expect(controller.current).toMatchObject({ typewriterEnabled: false, metadataDegraded: true })

    metadata.setWorkspaceState = store
    await controller.setTypewriterMode(true)
    expect(controller.current).toMatchObject({ typewriterEnabled: true, metadataDegraded: false })
    controller.dispose()
  })

  it('stores changes in the order they were made', async () => {
    const metadata = new InMemoryMetadataRepository()
    const { controller } = await openWorkspace({ metadata })
    const store = metadata.setWorkspaceState.bind(metadata)
    // The first write is still under way when the second change is made.
    let finishFirst = () => {}
    metadata.setWorkspaceState = async (...change) => {
      metadata.setWorkspaceState = store
      await new Promise<void>((resolve) => (finishFirst = resolve))
      await store(...change)
    }

    const changes = [controller.setTypewriterMode(false), controller.setTypewriterMode(true)]
    await settle()
    finishFirst()
    await Promise.all(changes)

    const stored = await metadata.getWorkspaceState('memory-workspace')
    expect(stored.typewriterEnabled).toBe(true)
    controller.dispose()
  })

  it.each(['migrate', 'getWorkspaceState'] as const)(
    'keeps a change made during %s',
    async (step) => {
      const metadata = new InMemoryMetadataRepository()
      metadata.getWorkspaceState = async () => ({
        ...defaultWorkspaceSettings,
        lastDocumentPath: null,
      })
      const run = metadata[step].bind(metadata) as () => Promise<never>
      let finish = () => {}
      metadata[step] = async () => {
        await new Promise<void>((resolve) => (finish = resolve))
        return run()
      }
      const controller = new WorkspaceController({
        filesystem: new InMemoryWorkspaceFilesystem({ documents: {} }),
        metadata,
        window: stubWindow(),
        scheduler: new InMemoryScheduler(),
        editor: stubEditor(),
        getScrollTop: () => 0,
        setScrollTop: () => {},
      })
      const opened = controller.openWorkspace()
      await settle()

      await controller.setTypewriterMode(false)
      finish()
      await opened

      expect(controller.current.typewriterEnabled).toBe(false)
      controller.dispose()
    },
  )

  it('does nothing without a workspace', async () => {
    const { calls, editor } = recordingEditor()
    const controller = new WorkspaceController({
      filesystem: new InMemoryWorkspaceFilesystem({ documents: {} }),
      metadata: new InMemoryMetadataRepository(),
      window: stubWindow(),
      scheduler: new InMemoryScheduler(),
      editor,
      getScrollTop: () => 0,
      setScrollTop: () => {},
    })
    await controller.setTypewriterMode(false)
    expect(calls).toEqual([])
    expect(controller.current.typewriterEnabled).toBe(true)
    controller.dispose()
  })
})

describe('WorkspaceController failed saves', () => {
  it('keeps saying so while the writer types on, until a save succeeds', async () => {
    const { controller, filesystem, input } = await openWithInput()
    const write = filesystem.atomicWrite.bind(filesystem)
    filesystem.atomicWrite = () => Promise.reject(new Error('disk is full'))
    input.edit()
    input.blur()
    await vi.waitFor(() => expect(controller.current.saveState).toBe('failed'))
    expect(controller.current.saveFailed).toBe(true)

    input.edit()
    expect(controller.current.saveState).not.toBe('failed')
    expect(controller.current.saveFailed).toBe(true)

    filesystem.atomicWrite = write
    input.blur()
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'))
    expect(controller.current.saveFailed).toBe(false)
    controller.dispose()
  })

  it('keeps saying why after something else changes in the workspace', async () => {
    const { controller, filesystem, input } = await openWithInput()
    const error = { code: 'WRITE_FAILED', message: 'The disk is full.' } as const
    filesystem.atomicWrite = () => Promise.reject(error)
    input.edit()
    input.blur()
    await vi.waitFor(() => expect(controller.current.saveState).toBe('failed'))

    await filesystem.createDocument('memory-workspace', 'From elsewhere.md')
    await controller.refreshTree()
    expect(paths(controller)).toContain('From elsewhere.md')
    expect(controller.current).toMatchObject({ saveState: 'failed', error })

    // Once the workspace is back, its own error is gone, but this one is not.
    const scan = vi.spyOn(filesystem, 'scan')
    scan.mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'The workspace was moved.' })
    await controller.refreshTree()
    expect(controller.current.error?.code).toBe('NOT_FOUND')
    await controller.refreshTree()
    expect(controller.current).toMatchObject({ saveState: 'failed', error })
    controller.dispose()
  })
})

describe('WorkspaceController fading title bar', () => {
  it('is on by default, and a change is kept for the next time the workspace opens', async () => {
    const metadata = new InMemoryMetadataRepository()
    const { controller } = await openWorkspace({ metadata })
    expect(controller.current.titleBarFadeEnabled).toBe(true)

    const stored = controller.setTitleBarFade(false)
    expect(controller.current.titleBarFadeEnabled).toBe(false)
    await stored
    controller.dispose()

    const { controller: reopened } = await openWorkspace({ metadata })
    expect(reopened.current).toMatchObject({ titleBarFadeEnabled: false, typewriterEnabled: true })
    reopened.dispose()
  })

  it('counts as unstored until it is stored itself, whatever happens to typewriter mode', async () => {
    const metadata = new InMemoryMetadataRepository()
    const { controller } = await openWorkspace({ metadata })
    const store = metadata.setWorkspaceState.bind(metadata)
    metadata.setWorkspaceState = () => Promise.reject(new Error('disk is full'))
    await controller.setTitleBarFade(false)
    expect(controller.current).toMatchObject({ titleBarFadeEnabled: false, metadataDegraded: true })

    metadata.setWorkspaceState = store
    await controller.setTypewriterMode(false)
    expect(controller.current).toMatchObject({ titleBarFadeEnabled: false, metadataDegraded: true })
    await controller.setTitleBarFade(false)
    expect(controller.current.metadataDegraded).toBe(false)
    controller.dispose()
  })

  it('keeps a change made while the settings are read, and takes the other one as stored', async () => {
    const metadata = new InMemoryMetadataRepository()
    let finish = () => {}
    metadata.getWorkspaceState = async () => {
      await new Promise<void>((resolve) => (finish = resolve))
      return { ...defaultWorkspaceSettings, lastDocumentPath: null, typewriterEnabled: false }
    }
    const controller = new WorkspaceController({
      filesystem: new InMemoryWorkspaceFilesystem({ documents: {} }),
      metadata,
      window: stubWindow(),
      scheduler: new InMemoryScheduler(),
      editor: stubEditor(),
      getScrollTop: () => 0,
      setScrollTop: () => {},
    })
    const opened = controller.openWorkspace()
    await settle()

    await controller.setTitleBarFade(false)
    finish()
    await opened

    expect(controller.current).toMatchObject({
      titleBarFadeEnabled: false,
      typewriterEnabled: false,
    })
    controller.dispose()
  })
})

describe('WorkspaceController sorting the documents', () => {
  it('is by name, until a change that is kept for the next time the workspace opens', async () => {
    const metadata = new InMemoryMetadataRepository()
    const { controller } = await openWorkspace({ metadata })
    expect(controller.current.documentSort).toBe('name')

    const stored = controller.setDocumentSort('changed')
    expect(controller.current.documentSort).toBe('changed')
    await stored
    controller.dispose()

    const { controller: reopened } = await openWorkspace({ metadata })
    expect(reopened.current).toMatchObject({ documentSort: 'changed', typewriterEnabled: true })
    reopened.dispose()
  })
})

describe('WorkspaceController knowing when documents were last changed', () => {
  const changed = ({ current }: WorkspaceController, path: string) =>
    current.entries.find((entry) => entry.path === path)?.modifiedNs

  it('has the date of its own save, which no scan follows', async () => {
    const { controller, filesystem, input } = await openWithInput()
    const scan = vi.spyOn(filesystem, 'scan')
    const before = changed(controller, 'Draft.md')
    input.edit()
    expect(await controller.manualSave()).toBe(true)

    const { modifiedNs } = await filesystem.readDocument('memory-workspace', 'Draft.md')
    expect(modifiedNs).not.toBe(before)
    expect(changed(controller, 'Draft.md')).toBe(modifiedNs)
    expect(scan).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('keeps that date when a scan from before the save finishes after it', async () => {
    const { controller, filesystem, input } = await openWithInput()
    const older = await filesystem.scan('memory-workspace')
    let finish = () => {}
    vi.spyOn(filesystem, 'scan').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (finish = resolve))
      return older
    })
    const scanned = controller.refreshTree()
    input.edit()
    await controller.manualSave()
    const saved = changed(controller, 'Draft.md')
    finish()
    await scanned
    expect(changed(controller, 'Draft.md')).toBe(saved)
    controller.dispose()
  })
})

describe('WorkspaceController having the text of the open document', () => {
  it('has it while the document is open, and not once it was trashed', async () => {
    const { controller } = await openWorkspace()
    expect(controller.hasOpenText).toBe(true)
    await controller.renameEntry('Draft.md', 'Chapter.md')
    expect(controller.hasOpenText).toBe(true)
    await controller.trashEntry('Chapter.md')
    expect(controller.hasOpenText).toBe(false)
    controller.dispose()
  })

  it('has it while the workspace is unavailable', async () => {
    const { controller, scan } = await openWorkspace()
    scan.mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'The workspace was moved.' })
    await controller.refreshTree()
    expect(controller.current.screen).toBe('fatal-workspace-error')
    expect(controller.hasOpenText).toBe(true)
    controller.dispose()
  })

  it('does not have it while the next document loads, whatever changes meanwhile', async () => {
    const { controller, filesystem } = await openWorkspace()
    const read = filesystem.readDocument.bind(filesystem)
    let finish = () => {}
    vi.spyOn(filesystem, 'readDocument').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (finish = resolve))
      return read(...args)
    })
    const opened = controller.openDocument('Other.md')
    await settle()
    await controller.refreshTree()
    expect(controller.current.screen).toBe('document-loading')
    expect(controller.hasOpenText).toBe(false)
    finish()
    await opened
    expect(controller.hasOpenText).toBe(true)
    controller.dispose()
  })

  it('goes back to the document before one that could not be read', async () => {
    const { controller } = await openWorkspace()
    expect(await controller.openDocument('Missing.md')).toBe(false)
    expect(controller.current).toMatchObject({
      screen: 'fatal-workspace-error',
      activePath: 'Draft.md',
    })
    expect(controller.hasOpenText).toBe(true)
    await controller.refreshTree()
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Draft.md',
    })
    controller.dispose()
  })

  it('does not load that document again when it is chosen', async () => {
    const { controller, filesystem } = await openWorkspace()
    await controller.openDocument('Missing.md')
    const read = vi.spyOn(filesystem, 'readDocument')
    expect(await controller.openDocument('Draft.md', false)).toBe(true)
    expect(read).not.toHaveBeenCalled()
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Draft.md',
    })
    controller.dispose()
  })

  it('follows that document when it is renamed, and lets go of it in the Trash', async () => {
    const { controller } = await openWorkspace()
    await controller.openDocument('Missing.md')
    expect(await controller.renameEntry('Draft.md', 'Chapter.md')).toBe(true)
    expect(controller.current.activePath).toBe('Chapter.md')

    await controller.openDocument('Missing.md')
    expect(await controller.trashEntry('Chapter.md')).toBe(true)
    await controller.refreshTree()
    expect(controller.current).toMatchObject({ screen: 'workspace-empty', activePath: undefined })
    expect(controller.hasOpenText).toBe(false)
    controller.dispose()
  })

  it('does not have it once it was trashed while the next document failed to load', async () => {
    const { controller, filesystem } = await openWorkspace()
    let fail = () => {}
    vi.spyOn(filesystem, 'readDocument').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (fail = resolve))
      throw { code: 'PERMISSION_DENIED', message: 'It may not be read.' }
    })
    const opened = controller.openDocument('Other.md')
    await settle()
    const trashed = controller.trashEntry('Draft.md')
    await settle()
    fail()
    expect(await opened).toBe(false)
    expect(await trashed).toBe(true)
    await controller.refreshTree()
    expect(controller.hasOpenText).toBe(false)
    expect(controller.current).toMatchObject({ screen: 'workspace-empty', activePath: undefined })
    controller.dispose()
  })

  it('goes back to no document if the one before was trashed', async () => {
    const { controller } = await openWorkspace()
    await controller.trashEntry('Draft.md')
    expect(await controller.openDocument('Missing.md')).toBe(false)
    await controller.refreshTree()
    expect(controller.current).toMatchObject({ screen: 'workspace-empty', activePath: undefined })
    controller.dispose()
  })
})

it('names the open document in the window title, and only the workspace without one', async () => {
  const window = { ...stubWindow(), setTitle: vi.fn(async () => {}) }
  const { controller } = await openWorkspace({ window })
  expect(window.setTitle).toHaveBeenLastCalledWith('Draft — Manuscript — Wordyful')
  await controller.trashEntry('Draft.md')
  expect(window.setTitle).toHaveBeenLastCalledWith('Manuscript — Wordyful')
  controller.dispose()
})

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

describe('WorkspaceController with an unreadable folder', () => {
  it('keeps the readable tree and names a folder it could not read', async () => {
    const { controller, filesystem } = await openWorkspace()
    await filesystem.createDirectory(filesystem.descriptor.id, 'Locked')
    await filesystem.createDocument(filesystem.descriptor.id, 'Locked/Secret.md')
    filesystem.unreadableDirectories.add('Locked')

    await controller.refreshTree()
    expect(controller.current.screen).toBe('document-editable')
    expect(paths(controller)).toEqual(['Locked', 'Draft.md', 'Other.md'])
    expect(controller.current.skippedPaths).toEqual(['Locked'])

    filesystem.unreadableDirectories.clear()
    await controller.refreshTree()
    expect(paths(controller)).toContain('Locked/Secret.md')
    expect(controller.current.skippedPaths).toEqual([])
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
    const scheduler = new InMemoryScheduler()
    const { controller, filesystem } = await openWorkspace({
      scheduler,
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
      scheduler,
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

  it('does not stay blocked after a later attempt saves but leaves the window open', async () => {
    const target = await openUnserializable()
    const { controller } = target
    expect(await target.requestClose()).toBe('cancel')

    // Another window can still keep the app from quitting, and this one with it.
    target.makeSerializable()
    expect(await target.requestClose()).toBe('close')
    expect(controller.current).toMatchObject({ closeBlocked: false, saveState: 'clean' })
    controller.dispose()
  })

  it('gives up a blocked close when an edit follows, so a later close can succeed', async () => {
    const target = await openUnserializable()
    const { controller } = target
    expect(await target.requestClose()).toBe('cancel')

    target.makeSerializable()
    target.edit(2)
    expect(controller.current.closeBlocked).toBe(false)
    target.scheduler.advance(750)
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'))

    expect(target.close).not.toHaveBeenCalled()
    expect(await target.requestClose()).toBe('close')
    controller.dispose()
  })
})

describe('WorkspaceController when the editor cannot load a document', () => {
  async function openWithFailingEditor() {
    let failing = false
    let edit = (_event: { revision: number }) => {}
    const load = vi.fn<EditorPort['load']>(async ({ mode }) => {
      if (failing && mode === 'editable') throw new Error('No match for node.')
    })
    const { controller, filesystem } = await openWorkspace({
      editor: {
        ...stubEditor(),
        load,
        onChange: (listener) => {
          edit = listener
          return () => {}
        },
      },
    })
    await controller.start()
    failing = true
    const expectProtected = (path: string, source: string) => {
      expect(controller.current).toMatchObject({
        screen: 'document-read-only',
        activePath: path,
        saveState: 'clean',
        diagnostics: [{ category: 'editor-failure' }],
      })
      expect(load.mock.lastCall![0]).toMatchObject({ mode: 'read-only-unsupported', source })
    }
    return {
      controller,
      filesystem,
      load,
      edit: () => edit({ revision: 1 }),
      expectProtected,
      recover() {
        failing = false
      },
    }
  }

  it('shows the source read-only, without a save session, until it can be loaded', async () => {
    const target = await openWithFailingEditor()
    const { controller } = target

    expect(await controller.openDocument('Other.md')).toBe(true)
    target.expectProtected('Other.md', '# Other\n')
    expect(controller.current.error).toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
      detail: 'No match for node.',
    })

    target.edit()
    expect(controller.current.saveState).toBe('clean')
    await controller.refreshTree()
    target.expectProtected('Other.md', '# Other\n')

    target.recover()
    await controller.openDocument('Other.md')
    expect(controller.current).toMatchObject({ screen: 'document-editable', diagnostics: [] })
    controller.dispose()
  })

  it('keeps a document opened while the editor was still failing on another', async () => {
    const target = await openWithFailingEditor()
    const { controller } = target
    let fail = () => {}
    target.load.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error('Too late.')))),
    )
    target.load.mockClear()
    const slow = controller.openDocument('Other.md')
    await vi.waitFor(() => expect(target.load).toHaveBeenCalled())
    target.recover()
    await controller.openDocument('Draft.md')
    target.edit()
    fail()

    expect(await slow).toBe(false)
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Draft.md',
      saveState: 'dirty',
    })
    controller.dispose()
  })

  it.each(['refreshWorkspace', 'manualSave', 'reloadFromDisk'] as const)(
    'protects the open document when %s reloads it',
    async (reload) => {
      const target = await openWithFailingEditor()
      const { controller, filesystem } = target
      const write = vi.spyOn(filesystem, 'atomicWrite')
      const { contentHash } = await filesystem.readDocument('memory-workspace', 'Draft.md')
      await filesystem.atomicWrite({
        workspaceId: 'memory-workspace',
        path: 'Draft.md',
        bytes: encoder.encode('# Changed outside\n'),
        expectedHash: contentHash,
        revision: 0,
      })
      write.mockClear()

      await controller[reload]()

      target.expectProtected('Draft.md', '# Changed outside\n')
      await controller.manualSave()
      expect(write).not.toHaveBeenCalled()
      controller.dispose()
    },
  )
})

describe('WorkspaceController opening a document in the default editor', () => {
  async function openReadOnly() {
    const target = await openWorkspace()
    await target.filesystem.replaceExternally('Other.md', encoder.encode('![Cover](cover.png)\n'))
    await target.controller.openDocument('Other.md')
    expect(target.controller.current.screen).toBe('document-read-only')
    return target
  }

  it('opens the active document and changes nothing in Wordyful', async () => {
    const { controller, filesystem } = await openReadOnly()
    const open = vi.spyOn(filesystem, 'openInDefaultEditor')
    const write = vi.spyOn(filesystem, 'atomicWrite')
    const before = controller.current

    await expect(controller.openInDefaultEditor()).resolves.toBeUndefined()

    expect(open).toHaveBeenCalledExactlyOnceWith(filesystem.descriptor.id, 'Other.md')
    expect(write).not.toHaveBeenCalled()
    expect(controller.current).toEqual(before)
    controller.dispose()
  })

  it('returns why the document could not be opened and leaves the state alone', async () => {
    const { controller, filesystem } = await openReadOnly()
    vi.spyOn(filesystem, 'openInDefaultEditor').mockRejectedValue(new Error('no application'))
    const before = controller.current

    await expect(controller.openInDefaultEditor()).resolves.toMatchObject({
      code: 'PLATFORM_UNAVAILABLE',
      detail: 'no application',
    })
    expect(controller.current).toEqual(before)
    controller.dispose()
  })
})

describe('WorkspaceController opening a workspace window', () => {
  it('returns why the window could not be opened and leaves the state alone', async () => {
    const window: WindowAdapter = {
      ...stubWindow(),
      openWorkspaceWindow: () => Promise.reject(new Error('not allowed')),
    }
    const { controller } = await openWorkspace({ window })
    const before = controller.current

    await expect(controller.openWorkspaceWindow()).resolves.toMatchObject({
      code: 'PLATFORM_UNAVAILABLE',
      detail: 'not allowed',
    })
    expect(controller.current).toEqual(before)
  })

  it('returns nothing when the window opened', async () => {
    const { controller } = await openWorkspace()
    await expect(controller.openWorkspaceWindow()).resolves.toBeUndefined()
  })
})

describe('WorkspaceController with an undecided recovery draft', () => {
  async function openWithDraft() {
    const metadata = new InMemoryMetadataRepository()
    await metadata.upsertRecoveryDraft('memory-workspace', {
      path: 'Draft.md',
      baseHash: 'base',
      markdownBytes: encoder.encode('# Unsaved\n'),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
    let blur = () => {}
    let requestClose: () => Promise<CloseDecision> = async () => 'cancel'
    const window: WindowAdapter = {
      ...stubWindow(),
      onBlur: (handler) => {
        blur = handler
        return () => {}
      },
      requestClose: (handler) => {
        requestClose = handler
        return () => {}
      },
    }
    const { controller, filesystem } = await openWorkspace({ metadata, window })
    await controller.start()
    expect(controller.current.recoveryDraft).toBeDefined()
    return {
      controller,
      filesystem,
      metadata,
      blur: () => blur(),
      requestClose: () => requestClose(),
      changeOutside: async (markdown: string) => {
        const { contentHash } = await filesystem.readDocument('memory-workspace', 'Draft.md')
        await filesystem.atomicWrite({
          workspaceId: 'memory-workspace',
          path: 'Draft.md',
          bytes: encoder.encode(markdown),
          expectedHash: contentHash,
          revision: 0,
        })
        await controller.refreshWorkspace()
      },
      storedDraft: () => metadata.getRecoveryDraft('memory-workspace', 'Draft.md'),
    }
  }

  it.each(['blur', 'close', 'switch'] as const)(
    'keeps the draft and still stores the position on %s',
    async (reason) => {
      const target = await openWithDraft()
      expect(await target.metadata.getDocumentState('memory-workspace', 'Draft.md')).toBeNull()

      if (reason === 'blur') target.blur()
      else if (reason === 'close') expect(await target.requestClose()).toBe('close')
      else expect(await target.controller.openDocument('Other.md')).toBe(true)

      await vi.waitFor(async () =>
        expect(
          await target.metadata.getDocumentState('memory-workspace', 'Draft.md'),
        ).toMatchObject({ cursorAnchor: 1, cursorHead: 1 }),
      )
      await settle()
      expect(await target.storedDraft()).not.toBeNull()
      target.controller.dispose()
    },
  )

  it('stops asking on another document, and asks again on return', async () => {
    const target = await openWithDraft()

    await target.controller.openDocument('Other.md')
    expect(target.controller.current.recoveryDraft).toBeUndefined()

    await target.controller.openDocument('Draft.md')
    expect(target.controller.current.recoveryDraft?.path).toBe('Draft.md')
    target.controller.dispose()
  })

  it("asks about the next document's own draft", async () => {
    const target = await openWithDraft()
    await target.metadata.upsertRecoveryDraft('memory-workspace', {
      path: 'Other.md',
      baseHash: 'base',
      markdownBytes: encoder.encode('# Other unsaved\n'),
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    })

    await target.controller.openDocument('Other.md')
    expect(target.controller.current.recoveryDraft?.path).toBe('Other.md')
    target.controller.dispose()
  })

  it('stops asking when a new document is created', async () => {
    const target = await openWithDraft()
    await target.controller.createDocument()
    expect(target.controller.current.activePath).toBe('Untitled.md')
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    target.controller.dispose()
  })

  it('stops asking when the next document cannot be read', async () => {
    const target = await openWithDraft()
    expect(await target.controller.openDocument('Missing.md')).toBe(false)
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    target.controller.dispose()
  })

  it('ignores a draft that is found after another document was opened', async () => {
    const target = await openWithDraft()
    await target.controller.openDocument('Other.md')

    const lookUp = target.metadata.getRecoveryDraft.bind(target.metadata)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const lookUps = vi
      .spyOn(target.metadata, 'getRecoveryDraft')
      .mockImplementation(async (workspaceId, path) => {
        if (path === 'Draft.md') await held
        return lookUp(workspaceId, path)
      })
    const slow = target.controller.openDocument('Draft.md')
    await vi.waitFor(() => expect(lookUps).toHaveBeenCalled())
    await target.controller.openDocument('Other.md')
    release()
    await slow

    expect(target.controller.current.activePath).toBe('Other.md')
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    target.controller.dispose()
  })

  it('keeps asking while the same document reloads, until disk matches the draft', async () => {
    const target = await openWithDraft()
    const prompts: boolean[] = []
    target.controller.subscribe((state) => prompts.push(Boolean(state.recoveryDraft)))

    await target.changeOutside('# Changed outside\n')
    expect(target.controller.current.externalReloaded).toBe(true)
    expect(prompts).not.toContain(false)

    await target.changeOutside('# Unsaved\n')
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    expect(await target.storedDraft()).toBeNull()
    target.controller.dispose()
  })

  it('deletes the draft once the user restores it as a copy', async () => {
    const target = await openWithDraft()
    expect(await target.controller.restoreRecoveryAsCopy()).toBe(true)
    expect(target.controller.current.activePath).toBe('Draft (Wordyful copy).md')
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    expect(await target.storedDraft()).toBeNull()
    target.controller.dispose()
  })

  it('stops asking after a restore during which the document reloaded', async () => {
    const target = await openWithDraft()
    const filesystem: WorkspaceFilesystem = target.filesystem
    vi.spyOn(filesystem, 'saveCopy').mockImplementation(async () => {
      await target.changeOutside('# Changed outside\n')
      return { kind: 'external', displayPath: '/elsewhere/Draft.md' }
    })

    expect(await target.controller.restoreRecoveryAsCopy()).toBe(true)
    expect(target.controller.current.externalReloaded).toBe(true)
    expect(target.controller.current.recoveryDraft).toBeUndefined()
    expect(await target.storedDraft()).toBeNull()
    target.controller.dispose()
  })

  it("keeps another document's prompt that appears while a restore finishes", async () => {
    const target = await openWithDraft()
    await target.metadata.upsertRecoveryDraft('memory-workspace', {
      path: 'Other.md',
      baseHash: 'base',
      markdownBytes: encoder.encode('# Other unsaved\n'),
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    })
    const discard = target.metadata.discardRecoveryDraft.bind(target.metadata)
    vi.spyOn(target.metadata, 'discardRecoveryDraft').mockImplementation(
      async (workspaceId, path) => {
        // The copy is open by now, so the dialog is gone and the user can move on.
        if (target.controller.current.activePath !== 'Draft.md')
          await target.controller.openDocument('Other.md')
        await discard(workspaceId, path)
      },
    )

    expect(await target.controller.restoreRecoveryAsCopy()).toBe(true)
    expect(target.controller.current.activePath).toBe('Other.md')
    expect(target.controller.current.recoveryDraft?.path).toBe('Other.md')
    target.controller.dispose()
  })

  it('deletes the draft once the user discards it', async () => {
    const target = await openWithDraft()
    await target.controller.discardRecovery()
    expect(await target.storedDraft()).toBeNull()
    target.controller.dispose()
  })
})

describe('WorkspaceController moving onto a path with stale metadata', () => {
  it('does not give a renamed document the draft of one removed outside the app', async () => {
    const metadata = new InMemoryMetadataRepository()
    await metadata.upsertRecoveryDraft('memory-workspace', {
      path: 'Gone.md',
      baseHash: 'base',
      markdownBytes: encoder.encode('# Gone\n'),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
    const { controller } = await openWorkspace({ metadata })

    expect(await controller.renameEntry('Other.md', 'Gone.md')).toBe(true)
    expect(await controller.openDocument('Gone.md')).toBe(true)
    await settle()
    expect(controller.current.recoveryDraft).toBeUndefined()
    expect(await metadata.getRecoveryDraft('memory-workspace', 'Gone.md')).toBeNull()
    controller.dispose()
  })
})

describe('WorkspaceController relocating the open document after a save', () => {
  it.each([
    ['renaming it', 'renameEntry', 'Part/Draft.md', 'Part/Renamed.md', 'Part/Renamed.md'],
    ['moving it', 'moveEntry', 'Part/Draft.md', 'Draft.md', 'Draft.md'],
    ['renaming its folder', 'renameEntry', 'Part', 'Chapter', 'Chapter/Draft.md'],
  ] as const)('reopens at the latest position after %s', async (_, relocate, from, to, path) => {
    let changed: Parameters<EditorPort['onChange']>[0] = () => {}
    let cursor = 1
    const editor: EditorPort = {
      ...stubEditor(),
      serialize: () => ({ ok: true, markdown: '# Edited\n' }),
      getSelection: () => ({ ...selection, anchor: cursor, head: cursor }),
      onChange: (listener) => {
        changed = listener
        return () => {}
      },
    }
    const metadata = new InMemoryMetadataRepository()
    const controller = new WorkspaceController({
      filesystem: new InMemoryWorkspaceFilesystem({
        documents: {
          'Part/Draft.md': encoder.encode('# Draft\n'),
          'Other.md': encoder.encode('# Other\n'),
        },
      }),
      metadata,
      window: stubWindow(),
      scheduler: new InMemoryScheduler(),
      editor,
      getScrollTop: () => 0,
      setScrollTop: () => {},
    })
    await controller.start()
    await controller.openWorkspace()
    await controller.openDocument('Part/Draft.md')
    changed({ revision: 1 })
    expect(await controller.manualSave()).toBe(true)

    expect(await controller[relocate](from, to)).toBe(true)
    cursor = 6
    expect(await controller.openDocument('Other.md')).toBe(true)
    const load = vi.spyOn(editor, 'load')
    expect(await controller.openDocument(path)).toBe(true)

    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: path, selection: { anchor: 6, head: 6 } }),
    )
    expect(await metadata.getDocumentState('memory-workspace', 'Part/Draft.md')).toBeNull()
    controller.dispose()
  })

  /** Opens Draft.md, and holds a rename open at the chosen step while `during` runs. */
  async function openWithRenameHeld(
    step: 'the file has moved' | 'its metadata moves' | 'its metadata has moved',
    during: (input: WorkspaceInput) => void,
  ) {
    const target = await openWithInput()
    const { filesystem, metadata, input } = target
    const hold = async () => {
      during(input)
      await settle()
    }
    const rename = filesystem.renameEntry.bind(filesystem)
    vi.spyOn(filesystem, 'renameEntry').mockImplementation(async (...args) => {
      await rename(...args)
      if (step === 'the file has moved') await hold()
    })
    const move = metadata.moveDocumentState.bind(metadata)
    vi.spyOn(metadata, 'moveDocumentState').mockImplementation(async (...args) => {
      if (step === 'its metadata moves') await hold()
      await move(...args)
      if (step === 'its metadata has moved') await hold()
    })
    return target
  }

  it.each(['the file has moved', 'its metadata moves', 'its metadata has moved'] as const)(
    'stores the latest position under the new path when the window blurs as %s',
    async (step) => {
      const { controller, metadata } = await openWithRenameHeld(step, ({ blur, moveCursor }) => {
        moveCursor()
        blur()
      })

      expect(await controller.renameEntry('Draft.md', 'Renamed.md')).toBe(true)
      await settle()

      expect(await metadata.getDocumentState('memory-workspace', 'Draft.md')).toBeNull()
      expect(await metadata.getDocumentState('memory-workspace', 'Renamed.md')).toMatchObject({
        cursorAnchor: 6,
      })
      controller.dispose()
    },
  )

  it('saves text typed during a rename under the new path, without a conflict', async () => {
    const { controller, filesystem, metadata } = await openWithRenameHeld(
      'the file has moved',
      ({ blur, edit }) => {
        edit()
        blur()
      },
    )

    expect(await controller.renameEntry('Draft.md', 'Renamed.md')).toBe(true)
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'))

    const saved = await filesystem.readDocument('memory-workspace', 'Renamed.md')
    expect(new TextDecoder().decode(saved.bytes)).toBe('# Edited\n')
    expect(await metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).toBeNull()
    controller.dispose()
  })

  it('shows no conflict when the user saves during a rename', async () => {
    const target = await openWithRenameHeld(
      'the file has moved',
      () => void controller.manualSave(),
    )
    const { controller } = target
    const saveStates = new Set<string>()
    controller.subscribe(({ saveState }) => saveStates.add(saveState))

    expect(await controller.renameEntry('Draft.md', 'Renamed.md')).toBe(true)
    await settle()

    expect([...saveStates]).toEqual(['clean'])
    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Renamed.md',
    })
    controller.dispose()
  })

  it('saves text typed during a rename that fails under the old path', async () => {
    const { controller, filesystem, input } = await openWithInput()
    vi.spyOn(filesystem, 'renameEntry').mockImplementation(async () => {
      await settle()
      input.edit()
      input.blur()
      await settle()
      throw { code: 'ALREADY_EXISTS', message: 'An item with this name already exists.' }
    })

    expect(await controller.renameEntry('Draft.md', 'Other.md')).toBe(false)
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'))

    const saved = await filesystem.readDocument('memory-workspace', 'Draft.md')
    expect(new TextDecoder().decode(saved.bytes)).toBe('# Edited\n')
    controller.dispose()
  })
})

describe('WorkspaceController trashing the open document', () => {
  const actions = {
    'the window blurs': ({ blur }: WorkspaceInput) => blur(),
    'the window blurs after typing': ({ blur, edit }: WorkspaceInput) => {
      edit()
      blur()
    },
    'the user saves': (_: WorkspaceInput, controller: WorkspaceController) =>
      void controller.manualSave(),
    'the user saves after typing': ({ edit }: WorkspaceInput, controller: WorkspaceController) => {
      edit()
      void controller.manualSave()
    },
  }
  type Action = keyof typeof actions

  it.each(
    (['its file is trashed', 'its metadata is deleted'] as const).flatMap((step) =>
      (Object.keys(actions) as Action[]).map((action) => [action, step] as const),
    ),
  )('stores nothing and shows no conflict when %s as %s', async (action, step) => {
    const { controller, filesystem, metadata, input } = await openWithInput()
    const hold = async () => {
      actions[action](input, controller)
      await settle()
    }
    const trash = filesystem.trashEntry.bind(filesystem)
    vi.spyOn(filesystem, 'trashEntry').mockImplementation(async (...args) => {
      await trash(...args)
      if (step === 'its file is trashed') await hold()
    })
    const forget = metadata.deleteEntryState.bind(metadata)
    vi.spyOn(metadata, 'deleteEntryState').mockImplementation(async (...args) => {
      await forget(...args)
      if (step === 'its metadata is deleted') await hold()
    })
    const saveStates = new Set<string>()
    controller.subscribe(({ saveState }) => saveStates.add(saveState))

    expect(await controller.trashEntry('Draft.md')).toBe(true)
    await settle()

    expect(await metadata.getDocumentState('memory-workspace', 'Draft.md')).toBeNull()
    expect(await metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).toBeNull()
    expect(saveStates).not.toContain('conflicted')
    expect(saveStates).not.toContain('failed')
    expect(controller.current).toMatchObject({
      screen: 'workspace-empty',
      activePath: undefined,
      saveState: 'clean',
      error: undefined,
    })
    controller.dispose()
  })

  it('keeps another document open that was chosen during the trash', async () => {
    const { controller, filesystem } = await openWithInput()
    const trash = filesystem.trashEntry.bind(filesystem)
    let opened: Promise<boolean> | undefined
    vi.spyOn(filesystem, 'trashEntry').mockImplementation(async (...args) => {
      await settle()
      opened = controller.openDocument('Other.md')
      await settle()
      await trash(...args)
    })

    expect(await controller.trashEntry('Draft.md')).toBe(true)
    expect(await opened).toBe(true)
    await settle()

    expect(controller.current).toMatchObject({
      screen: 'document-editable',
      activePath: 'Other.md',
    })
    controller.dispose()
  })

  it('saves text typed during a trash that fails', async () => {
    const { controller, filesystem, metadata, input } = await openWithInput()
    vi.spyOn(filesystem, 'trashEntry').mockImplementation(async () => {
      await settle()
      input.edit()
      input.blur()
      await settle()
      throw { code: 'PLATFORM_UNAVAILABLE', message: 'The trash is unavailable.' }
    })

    expect(await controller.trashEntry('Draft.md')).toBe(false)
    await vi.waitFor(() => expect(controller.current.saveState).toBe('clean'))

    const saved = await filesystem.readDocument('memory-workspace', 'Draft.md')
    expect(new TextDecoder().decode(saved.bytes)).toBe('# Edited\n')
    expect(controller.current.activePath).toBe('Draft.md')
    expect(await metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).toBeNull()
    controller.dispose()
  })
})

describe('WorkspaceController opening the document that is already open', () => {
  it.each([
    ['editable', '# Other\n', 'document-editable'],
    ['read-only', '![Cover](cover.png)\n', 'document-read-only'],
  ])('leaves the open document as it is when it is %s', async (_, markdown, screen) => {
    const editor = stubEditor()
    const { controller, filesystem } = await openWorkspace({ editor })
    await filesystem.replaceExternally('Other.md', encoder.encode(markdown))
    await controller.openDocument('Other.md')
    const load = vi.spyOn(editor, 'load')
    const focus = vi.spyOn(editor, 'focus')
    const read = vi.spyOn(filesystem, 'readDocument')

    expect(await controller.openDocument('Other.md', false)).toBe(true)
    expect(focus).not.toHaveBeenCalled()
    expect(await controller.openDocument('Other.md')).toBe(true)
    expect(focus).toHaveBeenCalledTimes(1)

    expect(load).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(controller.current.screen).toBe(screen)
    controller.dispose()
  })

  it('leaves a renamed document as it is', async () => {
    const editor = stubEditor()
    const { controller } = await openWorkspace({ editor })
    await controller.renameEntry('Draft.md', 'Renamed.md')
    const load = vi.spyOn(editor, 'load')

    expect(await controller.openDocument('Renamed.md')).toBe(true)
    expect(load).not.toHaveBeenCalled()
    controller.dispose()
  })

  it.each([false, true])(
    'tries again when the document could not be read (tree refreshed: %s)',
    async (refreshed) => {
      const { controller, filesystem } = await openWorkspace()
      vi.spyOn(filesystem, 'readDocument').mockRejectedValueOnce({
        code: 'IO_FAILED',
        message: 'The document could not be read.',
      })
      expect(await controller.openDocument('Other.md')).toBe(false)
      expect(controller.current.activePath).toBe('Draft.md')
      // The refresh replaces the error screen although the document never loaded.
      if (refreshed) await controller.refreshTree()

      const read = vi.spyOn(filesystem, 'readDocument')
      expect(await controller.openDocument('Other.md')).toBe(true)
      expect(read).toHaveBeenCalledWith('memory-workspace', 'Other.md')
      expect(controller.current.screen).toBe('document-editable')
      controller.dispose()
    },
  )
})
