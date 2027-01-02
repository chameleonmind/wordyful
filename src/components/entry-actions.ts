import type { TreeEntry } from '../domain/contracts'
import type { Folder } from '../domain/folder-contents'

/** What the menu of a document or a folder offers. */
export type EntryAction = 'rename' | 'move' | 'trash'

/** What the menu is next to: its button, or the point that was right-clicked. */
export type MenuAnchor = HTMLElement | { x: number; y: number }

/** What a dialog asks about, before it does it. */
export type EntryTask =
  { action: EntryAction; entry: TreeEntry } | { action: 'create-folder'; parent: Folder }
