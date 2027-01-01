import type { EntryKind, RelativePath } from './contracts'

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

/** Whether every system allows this name. Rust has the same rules, and checks them again. */
export function isPortableName(name: string): boolean {
  return !(/[\\/:*?"<>|\p{Cc}]/u.test(name) || /[. ]$/u.test(name) || reserved.test(name))
}

/** The name for what the writer entered, with the extension of a document, or null if it has none. */
export function validatedName(rawName: string, kind: EntryKind): string | null {
  let name = rawName.trim().normalize('NFC')
  if (!name || !isPortableName(name)) return null
  if (kind === 'document') {
    if (!name.includes('.')) name += '.md'
    else if (!/\.md$/iu.test(name)) return null
  }
  return name
}
