import type { EditorCommand, FormattingId, FormattingState } from './contracts'

/** Something that can be done to the text, with the name every control uses for it. */
export interface FormattingItem {
  id: FormattingId
  name: string
  /** A style is of whole blocks, and a format of the text in them. */
  kind: 'style' | 'format' | 'insertion'
  /** As ProseMirror writes it. `Mod` is Command on macOS and Ctrl elsewhere. */
  shortcut?: string
  /** What it does. A link needs a destination first, so `EditorPort.requestLink` asks for it. */
  command: EditorCommand
}

/**
 * All of them, in the order of the Format menu. That menu is built in Rust, before there is a page.
 * A test in `src-tauri/src/format_menu.rs` fails if its items are not the same.
 */
export const formattingItems: readonly FormattingItem[] = [
  {
    id: 'paragraph',
    name: 'Paragraph',
    kind: 'style',
    shortcut: 'Mod-Alt-0',
    command: { type: 'set-block', block: 'paragraph' },
  },
  {
    id: 'heading-1',
    name: 'Heading 1',
    kind: 'style',
    shortcut: 'Mod-Alt-1',
    command: { type: 'set-block', block: 'heading', level: 1 },
  },
  {
    id: 'heading-2',
    name: 'Heading 2',
    kind: 'style',
    shortcut: 'Mod-Alt-2',
    command: { type: 'set-block', block: 'heading', level: 2 },
  },
  {
    id: 'heading-3',
    name: 'Heading 3',
    kind: 'style',
    shortcut: 'Mod-Alt-3',
    command: { type: 'set-block', block: 'heading', level: 3 },
  },
  {
    id: 'quote',
    name: 'Quote',
    kind: 'style',
    command: { type: 'set-block', block: 'blockquote' },
  },
  {
    id: 'bullet-list',
    name: 'Bullet List',
    kind: 'style',
    shortcut: 'Mod-Shift-8',
    command: { type: 'toggle-bullet-list' },
  },
  {
    id: 'numbered-list',
    name: 'Numbered List',
    kind: 'style',
    shortcut: 'Mod-Shift-7',
    command: { type: 'toggle-ordered-list' },
  },
  {
    id: 'code-block',
    name: 'Code Block',
    kind: 'style',
    command: { type: 'set-block', block: 'code' },
  },
  {
    id: 'bold',
    name: 'Bold',
    kind: 'format',
    shortcut: 'Mod-b',
    command: { type: 'toggle-strong' },
  },
  {
    id: 'italic',
    name: 'Italic',
    kind: 'format',
    shortcut: 'Mod-i',
    command: { type: 'toggle-emphasis' },
  },
  {
    id: 'inline-code',
    name: 'Inline Code',
    kind: 'format',
    shortcut: 'Mod-e',
    command: { type: 'toggle-inline-code' },
  },
  {
    id: 'link',
    name: 'Link',
    kind: 'format',
    shortcut: 'Mod-k',
    command: { type: 'set-link', href: '' },
  },
  {
    id: 'horizontal-rule',
    name: 'Horizontal Rule',
    kind: 'insertion',
    command: { type: 'insert-thematic-break' },
  },
]

/** The last item of the Format menu. It is not a command for the text. */
export const formattingBarItem = {
  id: 'formatting-bar',
  name: 'Show Formatting Bar',
  shortcut: 'Ctrl-Shift-p',
} as const

/** Whether these are the keys of that shortcut, wherever the focus is. */
export function isFormattingBarShortcut(event: KeyboardEvent): boolean {
  const { ctrlKey, shiftKey, altKey, metaKey, keyCode } = event
  // The code is that of P on every keyboard layout.
  return ctrlKey && shiftKey && !altKey && !metaKey && keyCode === 80
}

/** The styles, from the innermost: a quote or a list can have a heading or a code block in it. */
const stylesFromInnermost: readonly FormattingId[] = [
  'heading-1',
  'heading-2',
  'heading-3',
  'code-block',
  'quote',
  'bullet-list',
  'numbered-list',
  'paragraph',
]

/** The innermost style that all of the selected text has, if there is one. */
export function styleOf(
  items: Record<FormattingId, { state: FormattingState }>,
): FormattingItem | undefined {
  const style = stylesFromInnermost.find((id) => items[id].state === 'active')
  return formattingItems.find(({ id }) => id === style)
}

const macModifiers = [
  ['Ctrl', '⌃'],
  ['Alt', '⌥'],
  ['Shift', '⇧'],
  ['Mod', '⌘'],
] as const

/** A shortcut as the system writes it. */
export function shortcutLabel(shortcut: string, onMac: boolean): string {
  const modifiers = shortcut.split('-')
  const key = modifiers.pop()!.toUpperCase()
  if (!onMac) return [...modifiers, key].join('+').replace('Mod', 'Ctrl')
  const symbols = macModifiers.filter(([name]) => modifiers.includes(name))
  return symbols.map(([, symbol]) => symbol).join('') + key
}
