import type { EntryKind, RelativePath, TreeEntry } from './contracts'

const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu

export function nameOf(path: RelativePath): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The folder of an entry, or null at the top of the workspace. */
export function parentOf(path: RelativePath): RelativePath | null {
  const index = path.lastIndexOf('/')
  return index === -1 ? null : path.slice(0, index)
}

export function joinPath(parent: RelativePath | null, name: string): RelativePath {
  return parent ? `${parent}/${name}` : name
}

/** Whether a path is that of an entry itself, or of something in it. */
export function isWithin(path: RelativePath, entry: RelativePath): boolean {
  return path === entry || path.startsWith(`${entry}/`)
}

/** Whether every system allows this name. Rust has the same rules, and checks them again. */
export function isPortableName(name: string): boolean {
  return !(/[\\/:*?"<>|\p{Cc}]/u.test(name) || /[. ]$/u.test(name) || reserved.test(name))
}

/** The path of a document as the writer sees it, without the extension that every document has. */
export function displayPath(path: RelativePath): string {
  return path.replace(/\.md$/iu, '')
}

/** The name of an entry as the writer sees it. */
export function displayName({ name, kind }: Pick<TreeEntry, 'name' | 'kind'>): string {
  return kind === 'document' ? displayPath(name) : name
}

/**
 * The path that something in `parent` gets with the name that the writer entered, or why it cannot
 * have that name. `current` is what gets the name, unless it is new.
 */
export function checkName(
  entered: string,
  {
    kind,
    parent,
    entries,
    current,
  }: {
    kind: EntryKind
    parent: RelativePath | null
    entries: TreeEntry[]
    current?: TreeEntry
  },
): { path: RelativePath } | { problem: string } {
  const trimmed = entered.trim()
  // It may have a name that could not be given today.
  if (current && trimmed === displayName(current)) return { path: current.path }
  if (!trimmed) return { problem: 'Enter a name.' }
  if (trimmed.startsWith('.'))
    return { problem: 'Names cannot start with a dot, because Wordyful hides those items.' }
  const name = trimmed.normalize('NFC')
  if (!isPortableName(name))
    return {
      problem: 'Choose a portable name without reserved characters or trailing punctuation.',
    }
  // The writer does not see the extension, so whatever else follows a dot belongs to the name.
  const path = joinPath(parent, kind === 'document' && !/\.md$/iu.test(name) ? `${name}.md` : name)
  const isTaken = entries.some(
    (entry) =>
      entry.path !== current?.path &&
      entry.path.localeCompare(path, undefined, { sensitivity: 'accent' }) === 0,
  )
  return isTaken ? { problem: 'An item with this name already exists here.' } : { path }
}
