import { displayName, isWithin, parentOf } from './entry-names'

import type { DocumentSort, RelativePath, TreeEntry } from './contracts'

/** A folder of the workspace. `null` is the workspace itself. */
export type Folder = RelativePath | null

const names = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

function byName(left: TreeEntry, right: TreeEntry): number {
  return (
    names.compare(displayName(left), displayName(right)) ||
    // The same except for letter case, so that the order never depends on the one before.
    (left.name < right.name ? -1 : 1)
  )
}

function byChange(left: TreeEntry, right: TreeEntry): number {
  const time = ({ modifiedNs }: TreeEntry) => (modifiedNs ? Number(modifiedNs) : -Infinity)
  // Two without a date would differ by NaN.
  return time(left) === time(right) ? byName(left, right) : time(right) - time(left)
}

/** What is directly in a folder: the folders by name, and then the documents. */
export function folderContents(
  entries: TreeEntry[],
  folder: Folder,
  sort: DocumentSort,
): TreeEntry[] {
  const inside = entries.filter(({ parentPath }) => parentPath === folder)
  return [
    ...inside.filter(({ kind }) => kind === 'directory').sort(byName),
    ...inside.filter(({ kind }) => kind === 'document').sort(sort === 'name' ? byName : byChange),
  ]
}

/** How many items are directly in each folder that has any. */
export function itemCounts(entries: TreeEntry[]): Map<Folder, number> {
  const counts = new Map<Folder, number>()
  for (const { parentPath } of entries) counts.set(parentPath, (counts.get(parentPath) ?? 0) + 1)
  return counts
}

/** The folder itself if it exists, or else the nearest one above it that does. */
export function nearestFolder(entries: TreeEntry[], folder: Folder): Folder {
  const folders = new Set(
    entries.filter(({ kind }) => kind === 'directory').map(({ path }) => path),
  )
  let nearest = folder
  while (nearest !== null && !folders.has(nearest)) nearest = parentOf(nearest)
  return nearest
}

/** The folders that a folder is in, from the workspace down. */
export function foldersAbove(folder: Folder): Folder[] {
  if (folder === null) return []
  const parent = parentOf(folder)
  return [...foldersAbove(parent), parent]
}

/** Every folder that an entry can be moved to, which leaves out itself and what is in it. */
export function moveDestinations(entries: TreeEntry[], moved: RelativePath): RelativePath[] {
  return entries
    .filter(({ kind, path }) => kind === 'directory' && !isWithin(path, moved))
    .map(({ path }) => path)
    .sort(names.compare)
}
