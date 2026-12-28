import { afterEach, describe, expect, it, vi } from 'vitest'

import { MilkdownEditorAdapter } from '../src/adapters/milkdown/milkdown-adapter'
import { parseNormalizedAst, prepareDocument } from '../src/domain/markdown'

import type { Node } from '@milkdown/kit/prose/model'

/** Makes Milkdown's serializer throw on every paragraph until the returned function runs. */
function breakParagraphs(root: HTMLElement): () => void {
  const editor = root.querySelector('.ProseMirror') as HTMLElement & { pmViewDesc: { node: Node } }
  const { toMarkdown } = editor.pmViewDesc.node.type.schema.nodes.paragraph!.spec
  const match = toMarkdown.match
  toMarkdown.match = () => false
  return () => {
    toMarkdown.match = match
  }
}

describe('MilkdownEditorAdapter.load', () => {
  const adapter = new MilkdownEditorAdapter()
  afterEach(() => adapter.destroy())

  // The schema has no image node, so Milkdown fails to create an editor for this text.
  const unloadable = '![Cover](cover.png)\n'

  it('is read-only and empty after the editor could not be created, and loads again', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })

    await expect(
      adapter.load({ mode: 'editable', documentId: 'Other.md', markdown: unloadable }),
    ).rejects.toThrow('image')
    expect(adapter.serialize()).toEqual({ ok: false, reason: 'read-only' })
    expect(adapter.execute({ type: 'toggle-strong' })).toMatchObject({ applied: false })
    expect(root.childElementCount).toBe(0)

    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'Body\n' })
  }, 10_000)

  it('keeps the editor of a later load when an earlier one fails', async () => {
    await adapter.mount(document.createElement('div'))
    const failing = adapter.load({ mode: 'editable', documentId: 'A.md', markdown: unloadable })
    const failure = expect(failing).rejects.toThrow('image')
    await adapter.load({ mode: 'editable', documentId: 'B.md', markdown: 'Body\n' })
    await failure
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'Body\n' })
  }, 10_000)

  it('is not editable while the editor is being created', async () => {
    await adapter.mount(document.createElement('div'))
    const loading = adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    expect(adapter).toHaveProperty('mode', 'read-only-unsupported')
    await loading
    expect(adapter).toHaveProperty('mode', 'editable')
  })

  it('removes an editor that was created but could not be set up', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
      throw new Error('No frame.')
    })
    const loading = adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    await expect(loading).rejects.toThrow('No frame.')
    frame.mockRestore()

    expect(adapter.serialize()).toEqual({ ok: false, reason: 'read-only' })
    expect(root.childElementCount).toBe(0)
  })
})

describe('MilkdownEditorAdapter.serialize', () => {
  const adapter = new MilkdownEditorAdapter()
  afterEach(() => adapter.destroy())

  it('returns a serializer failure instead of throwing, and recovers afterwards', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: '# Title\n\nBody\n' })
    const restore = breakParagraphs(root)

    expect(adapter.serialize()).toMatchObject({ ok: false, reason: 'serializer-error' })

    restore()
    expect(adapter.serialize()).toEqual({ ok: true, markdown: '# Title\n\nBody\n' })
  })

  it('turns a quoted paragraph into a code block that can be opened again', async () => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: '> Quote\n' })
    expect(adapter.execute({ type: 'set-block', block: 'code' })).toEqual({ applied: true })

    const saved = adapter.serialize()
    expect(saved).toEqual({ ok: true, markdown: '> ```\n> Quote\n> ```\n' })
    if (!saved.ok) return
    const reopened = await prepareDocument(new TextEncoder().encode(saved.markdown))
    expect(reopened.mode).toBe('editable')
  })

  it.each([
    ['a quote', '> Text\n>\n> ```ts meta\n> one\n>\n>   two\n> ```\n'],
    ['a list item', '- ```\n  one\n\n    two\n  ```\n- next\n'],
    ['a nested list', '- a\n  - b\n\n    ```\n    one\n      two\n    ```\n'],
  ])('keeps fenced code in %s', async (_, markdown) => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown })

    const saved = adapter.serialize()
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(parseNormalizedAst(saved.markdown)).toEqual(parseNormalizedAst(markdown))
  })

  it.each([
    ['code', '- ```\n  code\n  ```\n\n  after\n'],
    ['a heading', '1. # Title\n\n   after\n'],
    ['a quote', '- > quote\n\n  after\n'],
    ['a list', '- - nested\n\n  after\n'],
    ['a thematic break', '- ***\n\n  after\n'],
  ])('keeps the content of a list item that starts with %s', async (_, markdown) => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown })

    const saved = adapter.serialize()
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(parseNormalizedAst(saved.markdown)).toEqual(parseNormalizedAst(markdown))
  })
})

describe('MilkdownEditorAdapter links', () => {
  const adapter = new MilkdownEditorAdapter()
  const root = document.createElement('div')
  afterEach(() => adapter.destroy())

  async function load(markdown: string, anchor: number, head: number) {
    await adapter.mount(root)
    const selection = { anchor, head }
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown, selection })
  }

  function pressLinkShortcut() {
    const mac = /Mac/.test(navigator.platform)
    root.querySelector('.ProseMirror')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      }),
    )
  }

  it.each([
    ['links selected text without the spaces around it', 'a b c\n', [2, 5], 'a [b](new.md) c\n'],
    ['changes the link around the caret', '[one two](old.md)\n', [3, 3], '[one two](new.md)\n'],
    ['changes the link before the caret', '[one](old.md) two\n', [4, 4], '[one](new.md) two\n'],
    ['changes a whole link', '[one **two**](old.md)\n', [6, 7], '[one **two**](new.md)\n'],
    ['keeps the title', '[one](old.md "Title")\n', [2, 2], '[one](new.md "Title")\n'],
    ['extends a link', 'a [b](old.md) c\n', [1, 6], '[a b c](new.md)\n'],
  ])('%s', async (_, markdown, [anchor, head], expected) => {
    await load(markdown, anchor!, head!)
    expect(adapter.execute({ type: 'set-link', href: ' new.md ' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: expected })
  })

  it('removes the whole link when the destination is empty', async () => {
    await load('[one two](old.md) three\n', 3, 3)
    expect(adapter.execute({ type: 'set-link', href: ' ' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'one two three\n' })
  })

  it('refuses an unsafe destination with a reason, but leaves an existing one alone', async () => {
    const markdown = '[one](<my file.md>)\n'
    await load(markdown, 2, 2)
    const refused = adapter.execute({ type: 'set-link', href: 'javascript:alert(1)' })
    expect(refused).toMatchObject({ applied: false, reason: expect.stringContaining('Enter a') })
    expect(adapter.execute({ type: 'set-link', href: 'my file.md' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown })
  })

  it.each([
    ['at a caret in plain text', 'one [two](old.md)\n', [2, 2]],
    ['in a code block', '```\ncode\n```\n', [1, 4]],
  ])('has nothing to link %s', async (_, markdown, [anchor, head]) => {
    await load(markdown, anchor!, head!)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)
    pressLinkShortcut()
    expect(requested).not.toHaveBeenCalled()
    expect(adapter.execute({ type: 'set-link', href: 'new.md' })).toMatchObject({ applied: false })
  })

  it.each([
    ['a link is set', () => adapter.execute({ type: 'set-link', href: 'new.md' })],
    ['it is cancelled', () => adapter.cancelLinkRequest()],
    ['another version is loaded', () => load('Other\n', 1, 1)],
  ])('asks for a destination until %s', async (_, finish) => {
    await load('one [two](old.md)\n', 1, 4)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)

    pressLinkShortcut()
    expect(requested.mock.calls).toEqual([[{ href: null }]])
    expect(root.querySelector('.link-target')?.textContent).toBe('one')

    await finish()
    expect(requested.mock.calls).toEqual([[{ href: null }], [null]])
    expect(root.querySelector('.link-target')).toBeNull()
    adapter.cancelLinkRequest()
    expect(requested).toHaveBeenCalledTimes(2)
  })

  it('asks with the destination of an existing link', async () => {
    await load('one [two](old.md)\n', 6, 6)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)
    pressLinkShortcut()
    expect(requested).toHaveBeenCalledExactlyOnceWith({ href: 'old.md' })
  })
})
