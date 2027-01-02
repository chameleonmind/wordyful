// @vitest-environment node
import { describe, expect, it } from 'vitest'

import {
  folderContents,
  foldersAbove,
  itemCounts,
  moveDestinations,
  nearestFolder,
} from '../src/domain/folder-contents'
import { nameOf, parentOf } from '../src/domain/entry-names'

import type { DocumentSort, TreeEntry } from '../src/domain/contracts'

const folder = (path: string): TreeEntry => ({
  path,
  kind: 'directory',
  name: nameOf(path),
  parentPath: parentOf(path),
  modifiedNs: null,
})
const document = (path: string, modifiedNs: string | null = '1'): TreeEntry => ({
  ...folder(path),
  kind: 'document',
  modifiedNs,
})

describe('the contents of a folder', () => {
  const shown = (entries: TreeEntry[], sort: DocumentSort, parent: string | null = null) =>
    folderContents(entries, parent, sort).map(({ name }) => name)

  it('are the folders by name, and then the documents by name', () => {
    const entries = [
      document('beta.md'),
      folder('Research'),
      document('Alpha.md'),
      folder('archive'),
      document('archive/Old.md'),
      folder('archive/Older'),
    ]
    expect(shown(entries, 'name')).toEqual(['archive', 'Research', 'Alpha.md', 'beta.md'])
    expect(shown(entries, 'name', 'archive')).toEqual(['Older', 'Old.md'])
  })

  it('count numbers in names as numbers', () => {
    const entries = [
      document('Chapter 10.md'),
      document('Chapter 2.md'),
      folder('Part 10'),
      folder('Part 9'),
    ]
    expect(shown(entries, 'name')).toEqual(['Part 9', 'Part 10', 'Chapter 2.md', 'Chapter 10.md'])
  })

  it('do not count the extension as part of the name', () => {
    expect(shown([document('Draft-2.md'), document('Draft.md')], 'name')).toEqual([
      'Draft.md',
      'Draft-2.md',
    ])
  })

  it('can have the last changed document first, with the folders still by name', () => {
    const entries = [
      document('Old.md', '1700000000000000000'),
      document('New.md', '1800000000000000000'),
      document('From before 1970.md', '-500000000'),
      document('Unknown.md', null),
      folder('Research'),
      folder('Archive'),
    ]
    expect(shown(entries, 'changed')).toEqual([
      'Archive',
      'Research',
      'New.md',
      'Old.md',
      'From before 1970.md',
      'Unknown.md',
    ])
  })

  it('are sorted by name where the change was at the same time', () => {
    expect(shown([document('B.md', '5'), document('A.md', '5')], 'changed')).toEqual([
      'A.md',
      'B.md',
    ])
  })
})

it('counts the items directly in each folder', () => {
  const counts = itemCounts([
    folder('Drafts'),
    document('Drafts/One.md'),
    folder('Drafts/Old'),
    document('Drafts/Old/Two.md'),
    folder('Empty'),
  ])
  expect(counts.get(null)).toBe(2)
  expect(counts.get('Drafts')).toBe(2)
  expect(counts.get('Drafts/Old')).toBe(1)
  expect(counts.get('Empty')).toBeUndefined()
})

describe('a folder that may be gone', () => {
  const entries = [folder('Drafts'), folder('Drafts/Old'), document('Notes.md')]

  it.each([
    ['Drafts/Old', 'Drafts/Old'],
    ['Drafts/Old/Older', 'Drafts/Old'],
    ['Drafts/New/Newer', 'Drafts'],
    ['Research/Old', null],
    ['Notes.md', null],
    [null, null],
  ])('%s leads to %s', (path, nearest) => {
    expect(nearestFolder(entries, path)).toBe(nearest)
  })
})

it('names the folders above one, from the top of the workspace', () => {
  expect(foldersAbove('Drafts/Old/Older')).toEqual([null, 'Drafts', 'Drafts/Old'])
  expect(foldersAbove('Drafts')).toEqual([null])
  expect(foldersAbove(null)).toEqual([])
})

it('offers every folder to move something to, except itself and those in it', () => {
  const entries = ['Part 10', 'Part 2', 'Part 2/Old', 'Part 2/Old/Older', 'Part 20', 'Archive']
    .map(folder)
    .concat(document('Notes.md'))
  expect(moveDestinations(entries, 'Part 2')).toEqual(['Archive', 'Part 10', 'Part 20'])
  expect(moveDestinations(entries, 'Notes.md')).toEqual([
    'Archive',
    'Part 2',
    'Part 2/Old',
    'Part 2/Old/Older',
    'Part 10',
    'Part 20',
  ])
})
