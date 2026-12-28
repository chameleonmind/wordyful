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
