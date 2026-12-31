import type { EditorCommand, FormattingId } from './contracts'

/** Something that can be done to the text, with the name every control uses for it. */
export interface FormattingItem {
  id: FormattingId
  name: string
  /** What it does. A link needs a destination first, so `EditorPort.requestLink` asks for it. */
  command: EditorCommand
}

/**
 * All of them, in the order of the Format menu. That menu is built in Rust, before there is a page.
 * A test in `src-tauri/src/format_menu.rs` fails if its items are not the same.
 */
export const formattingItems: readonly FormattingItem[] = [
  { id: 'paragraph', name: 'Paragraph', command: { type: 'set-block', block: 'paragraph' } },
  {
    id: 'heading-1',
    name: 'Heading 1',
    command: { type: 'set-block', block: 'heading', level: 1 },
  },
  {
    id: 'heading-2',
    name: 'Heading 2',
    command: { type: 'set-block', block: 'heading', level: 2 },
  },
  {
    id: 'heading-3',
    name: 'Heading 3',
    command: { type: 'set-block', block: 'heading', level: 3 },
  },
  { id: 'quote', name: 'Quote', command: { type: 'set-block', block: 'blockquote' } },
  { id: 'bullet-list', name: 'Bullet List', command: { type: 'toggle-bullet-list' } },
  { id: 'numbered-list', name: 'Numbered List', command: { type: 'toggle-ordered-list' } },
  { id: 'code-block', name: 'Code Block', command: { type: 'set-block', block: 'code' } },
  { id: 'bold', name: 'Bold', command: { type: 'toggle-strong' } },
  { id: 'italic', name: 'Italic', command: { type: 'toggle-emphasis' } },
  { id: 'inline-code', name: 'Inline Code', command: { type: 'toggle-inline-code' } },
  { id: 'link', name: 'Link', command: { type: 'set-link', href: '' } },
  { id: 'horizontal-rule', name: 'Horizontal Rule', command: { type: 'insert-thematic-break' } },
]
