// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { checkName, displayName, displayPath } from '../src/domain/entry-names'

import type { EntryKind, TreeEntry } from '../src/domain/contracts'

const entry = (path: string, kind: EntryKind): TreeEntry => ({
  path,
  kind,
  name: path.split('/').at(-1)!,
  parentPath: path.includes('/') ? path.split('/').slice(0, -1).join('/') : null,
  modifiedNs: null,
})

describe('names as the writer sees them', () => {
  it.each([
    ['Chapter 1.md', 'Chapter 1'],
    ['Draft.MD', 'Draft'],
    ['Version 1.2.md', 'Version 1.2'],
    ['notes.md.md', 'notes.md'],
  ])('leave out the extension of a document: %s', (name, shown) => {
    expect(displayName(entry(name, 'document'))).toBe(shown)
    expect(displayPath(`Part 1/${name}`)).toBe(`Part 1/${shown}`)
  })

  it('are those of folders as they are', () => {
    expect(displayName(entry('Archive.md', 'directory'))).toBe('Archive.md')
  })
})

describe('a name that the writer enters', () => {
  const entries = [
    entry('Drafts', 'directory'),
    entry('Drafts/Draft.MD', 'document'),
    entry('Drafts/Other.md', 'document'),
    entry('Drafts/Old', 'directory'),
    entry('Notes.md', 'document'),
  ]
  const check = (name: string, kind: EntryKind, current?: string) =>
    checkName(name, {
      kind,
      parent: 'Drafts',
      entries,
      current: entries.find(({ path }) => path === current),
    })

  it.each([
    ['Chapter 1', 'Drafts/Chapter 1.md'],
    ['  Chapter 1  ', 'Drafts/Chapter 1.md'],
    ['Chapter 1.md', 'Drafts/Chapter 1.md'],
    // Nobody can see that the document has an extension, so what follows a dot is not another one.
    ['Mr. Smith arrived', 'Drafts/Mr. Smith arrived.md'],
    ['Version 1.2', 'Drafts/Version 1.2.md'],
    // It is free here.
    ['Notes', 'Drafts/Notes.md'],
    ['Cafe\u0301', 'Drafts/Caf\u00e9.md'],
  ])('becomes the path of a document: %s', (name, path) => {
    expect(check(name, 'document')).toEqual({ path })
  })

  it('becomes the path of a folder without any change', () => {
    expect(check('Part 1.5', 'directory')).toEqual({ path: 'Drafts/Part 1.5' })
    expect(checkName('Part 1', { kind: 'directory', parent: null, entries })).toEqual({
      path: 'Part 1',
    })
  })

  it.each([
    ['   ', 'Enter a name.'],
    ['.ideas', 'Names cannot start with a dot, because Wordyful hides those items.'],
    ['Act 1: Storm', 'Choose a portable name without reserved characters or trailing punctuation.'],
    ['a/b', 'Choose a portable name without reserved characters or trailing punctuation.'],
    ['a\u0085b', 'Choose a portable name without reserved characters or trailing punctuation.'],
    ['CON', 'Choose a portable name without reserved characters or trailing punctuation.'],
    ['Wait.', 'Choose a portable name without reserved characters or trailing punctuation.'],
    ['OTHER', 'An item with this name already exists here.'],
  ])('is refused with a reason: %s', (name, problem) => {
    expect(check(name, 'document')).toEqual({ problem })
  })

  it('can be the one it already has, in another case too', () => {
    expect(check('Other', 'document', 'Drafts/Other.md')).toEqual({ path: 'Drafts/Other.md' })
    expect(check('OTHER', 'document', 'Drafts/Other.md')).toEqual({ path: 'Drafts/OTHER.md' })
    expect(check('Old', 'directory', 'Drafts/Old')).toEqual({ path: 'Drafts/Old' })
  })

  it('leaves one alone that the writer did not change, even if it could not be given', () => {
    expect(check('Draft', 'document', 'Drafts/Draft.MD')).toEqual({ path: 'Drafts/Draft.MD' })
    for (const path of ['Act 1: Storm.md', 'Cafe\u0301.md']) {
      const current = entry(path, 'document')
      expect(
        checkName(displayName(current), {
          kind: 'document',
          parent: null,
          entries: [current],
          current,
        }),
      ).toEqual({ path })
    }
  })
})
