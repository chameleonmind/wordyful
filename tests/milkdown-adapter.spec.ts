import { afterEach, describe, expect, it } from 'vitest'

import { MilkdownEditorAdapter } from '../src/adapters/milkdown/milkdown-adapter'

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
})
