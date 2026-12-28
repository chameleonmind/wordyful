import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { PersistenceCoordinator } from '../src/application/persistence-coordinator'
import { prepareDocument } from '../src/domain/markdown'

import type { AtomicWriteRequest, FileSnapshot, SerializeResult } from '../src/domain/contracts'
import type { SelectionSnapshot } from '../src/domain/contracts'

const encoder = new TextEncoder()
const selection: SelectionSnapshot = {
  anchor: 1,
  head: 1,
  collapsed: true,
  marks: { strong: 'inactive', emphasis: 'inactive', link: 'inactive', inlineCode: 'inactive' },
  block: { type: 'paragraph' },
}

async function harness(source = '# Draft\n') {
  const filesystem = new InMemoryWorkspaceFilesystem({
    documents: { 'Draft.md': encoder.encode(source) },
  })
  const metadata = new InMemoryMetadataRepository()
  let serialized: SerializeResult = { ok: true, markdown: '# Draft\n' }
  const editor = {
    serialize: () => serialized,
    getSelection: () => selection,
  }
  const states: string[] = []
  const coordinator = new PersistenceCoordinator({
    filesystem,
    metadata,
    editor,
    onStateChange: ({ saveState }) => states.push(saveState),
  })
  const snapshot = await filesystem.readDocument('memory-workspace', 'Draft.md')
  const prepared = await prepareDocument(snapshot.bytes)
  if (prepared.mode !== 'editable') throw new Error('fixture must be editable')
  coordinator.activate({
    workspaceId: 'memory-workspace',
    path: 'Draft.md',
    envelope: prepared.envelope,
    baseSnapshot: snapshot,
    revision: 0,
  })
  return {
    filesystem,
    metadata,
    editor,
    coordinator,
    states,
    setMarkdown(next: string) {
      serialized = { ok: true, markdown: next }
    },
    failSerialization() {
      serialized = { ok: false, reason: 'serializer-error', detail: 'No match for node.' }
    },
  }
}

/** Records every write's text and holds the first one open until `release()`. */
function gateFirstWrite(target: Awaited<ReturnType<typeof harness>>) {
  const originalWrite = target.filesystem.atomicWrite.bind(target.filesystem)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const writes: string[] = []
  target.filesystem.atomicWrite = async (request: AtomicWriteRequest): Promise<FileSnapshot> => {
    writes.push(new TextDecoder().decode(request.bytes))
    if (writes.length === 1) await gate
    return originalWrite(request)
  }
  return { writes, release: () => release() }
}

describe('PersistenceCoordinator', () => {
  it('uses a 750 ms trailing debounce and writes only the latest revision', async () => {
    vi.useFakeTimers()
    const target = await harness()
    const write = vi.spyOn(target.filesystem, 'atomicWrite')

    for (let revision = 1; revision <= 10; revision += 1) {
      target.setMarkdown(`# Draft ${revision}\n`)
      target.coordinator.documentChanged(revision)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(649)
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(target.coordinator.snapshot.saveState).toBe('clean'))
    expect(
      new TextDecoder().decode(
        (await target.filesystem.readDocument('memory-workspace', 'Draft.md')).bytes,
      ),
    ).toBe('# Draft 10\n')
    vi.useRealTimers()
  })

  it('keeps a newer revision dirty and saves it after an in-flight write', async () => {
    vi.useFakeTimers()
    const target = await harness()
    const gate = gateFirstWrite(target)

    target.setMarkdown('# Revision one\n')
    target.coordinator.documentChanged(1)
    await vi.advanceTimersByTimeAsync(750)
    // Content hashing is real asynchronous work that fake timers do not wait for.
    await vi.waitFor(() => expect(gate.writes).toHaveLength(1))
    target.setMarkdown('# Revision two\n')
    target.coordinator.documentChanged(2)
    await vi.advanceTimersByTimeAsync(750)
    expect(gate.writes).toHaveLength(1)
    expect(target.coordinator.snapshot.saveState).toBe('scheduled')
    gate.release()
    await vi.runAllTimersAsync()
    await vi.waitFor(() => expect(gate.writes).toHaveLength(2))
    await vi.waitFor(() => expect(target.coordinator.snapshot.saveState).toBe('clean'))
    vi.useRealTimers()
  })

  it('does not rewrite the same content when a manual save lands during an autosave', async () => {
    vi.useFakeTimers()
    const target = await harness()
    const gate = gateFirstWrite(target)

    target.setMarkdown('# One\n')
    target.coordinator.documentChanged(1)
    await vi.advanceTimersByTimeAsync(750)
    await vi.waitFor(() => expect(gate.writes).toHaveLength(1))
    target.setMarkdown('# Two\n')
    target.coordinator.documentChanged(2)
    const saved = target.coordinator.flush('manual')
    gate.release()
    expect(await saved).toBe(true)

    const statesAfterSave = target.states.length
    expect(vi.getTimerCount()).toBe(0)
    await vi.runAllTimersAsync()
    expect(target.states.slice(statesAfterSave)).toEqual([])
    expect(gate.writes).toEqual(['# One\n', '# Two\n'])
    expect(target.coordinator.snapshot.saveState).toBe('clean')
    vi.useRealTimers()
  })

  it('writes a newer revision once when a manual save waits on an autosave slower than the debounce', async () => {
    vi.useFakeTimers()
    const target = await harness()
    const gate = gateFirstWrite(target)

    target.setMarkdown('# One\n')
    target.coordinator.documentChanged(1)
    await vi.advanceTimersByTimeAsync(750)
    await vi.waitFor(() => expect(gate.writes).toHaveLength(1))
    target.setMarkdown('# Two\n')
    target.coordinator.documentChanged(2)
    const saved = target.coordinator.flush('manual')
    await vi.advanceTimersByTimeAsync(800)
    gate.release()
    expect(await saved).toBe(true)

    expect(gate.writes).toEqual(['# One\n', '# Two\n'])
    expect(target.coordinator.snapshot.saveState).toBe('clean')
    vi.useRealTimers()
  })

  it('writes once when two manual saves are requested together', async () => {
    const target = await harness()
    const write = vi.spyOn(target.filesystem, 'atomicWrite')
    target.setMarkdown('# Once\n')
    target.coordinator.documentChanged(1)

    const results = await Promise.all([
      target.coordinator.flush('manual'),
      target.coordinator.flush('manual'),
    ])

    expect(results).toEqual([true, true])
    expect(write).toHaveBeenCalledTimes(1)
    expect(target.coordinator.snapshot.saveState).toBe('clean')
  })

  it('turns a dirty external edit into a conflict without overwriting disk', async () => {
    const target = await harness()
    target.setMarkdown('# Local\n')
    target.coordinator.documentChanged(1)
    await target.filesystem.replaceExternally('Draft.md', encoder.encode('# External\n'))

    const result = await target.coordinator.reconcileExternalChange()

    expect(result.kind).toBe('conflict')
    expect(target.coordinator.snapshot.saveState).toBe('conflicted')
    expect(
      new TextDecoder().decode(
        (await target.filesystem.readDocument('memory-workspace', 'Draft.md')).bytes,
      ),
    ).toBe('# External\n')
  })

  it('treats a post-replacement error as success after reading the candidate hash', async () => {
    const target = await harness()
    const originalWrite = target.filesystem.atomicWrite.bind(target.filesystem)
    target.filesystem.atomicWrite = async (request) => {
      await originalWrite(request)
      throw { code: 'WRITE_FAILED', message: 'Directory sync failed.' }
    }
    target.setMarkdown('# Complete candidate\n')
    target.coordinator.documentChanged(1)

    expect(await target.coordinator.flush('manual')).toBe(true)
    expect(target.coordinator.snapshot.saveState).toBe('clean')
    expect(
      new TextDecoder().decode(
        (await target.filesystem.readDocument('memory-workspace', 'Draft.md')).bytes,
      ),
    ).toBe('# Complete candidate\n')
  })

  it.each(['switch', 'close', 'manual'] as const)(
    'fails a %s flush when the editor cannot serialize the document',
    async (reason) => {
      const target = await harness()
      const write = vi.spyOn(target.filesystem, 'atomicWrite')
      target.failSerialization()
      target.coordinator.documentChanged(1)

      expect(await target.coordinator.flush(reason)).toBe(false)
      expect(write).not.toHaveBeenCalled()
      expect(target.coordinator.snapshot).toMatchObject({
        saveState: 'failed',
        error: { code: 'UNSUPPORTED_CONTENT', path: 'Draft.md' },
      })
      expect(await target.coordinator.flush(reason)).toBe(false)

      target.setMarkdown('# Recovered\n')
      expect(await target.coordinator.retry()).toBe(true)
      expect(write).toHaveBeenCalledTimes(1)
      expect(target.coordinator.snapshot).toMatchObject({ saveState: 'clean', error: undefined })
    },
  )

  it('reports an autosave the editor cannot serialize and saves after the next edit', async () => {
    vi.useFakeTimers()
    const target = await harness()
    const write = vi.spyOn(target.filesystem, 'atomicWrite')
    target.failSerialization()
    target.coordinator.documentChanged(1)
    await vi.advanceTimersByTimeAsync(750)
    expect(target.coordinator.snapshot.saveState).toBe('failed')
    expect(write).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    target.setMarkdown('# Next edit\n')
    target.coordinator.documentChanged(2)
    await vi.advanceTimersByTimeAsync(750)
    await vi.waitFor(() => expect(target.coordinator.snapshot.saveState).toBe('clean'))
    expect(write).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('keeps canonical success clean when metadata commit fails', async () => {
    const target = await harness()
    target.metadata.commitSuccessfulSave = async () => {
      throw { code: 'DATABASE_FAILED', message: 'Metadata unavailable.' }
    }
    target.setMarkdown('# Canonical\n')
    target.coordinator.documentChanged(1)

    expect(await target.coordinator.flush('manual')).toBe(true)
    expect(target.coordinator.snapshot).toMatchObject({
      saveState: 'clean',
      metadataDegraded: true,
    })
  })

  it('deletes the saved draft later when the metadata commit fails', async () => {
    const target = await harness()
    vi.spyOn(target.metadata, 'commitSuccessfulSave').mockRejectedValueOnce({
      code: 'DATABASE_FAILED',
      message: 'Metadata unavailable.',
    })
    target.setMarkdown('# Canonical\n')
    target.coordinator.documentChanged(1)
    await target.coordinator.flush('manual')
    expect(await target.metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).not.toBeNull()

    await target.coordinator.flush('blur')

    expect(await target.metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).toBeNull()
    expect(target.coordinator.snapshot.metadataDegraded).toBe(false)
  })

  it('counts the words it saved, not those typed during the save, and serializes once', async () => {
    const target = await harness()
    const gate = gateFirstWrite(target)
    const serialize = vi.spyOn(target.editor, 'serialize')
    const commit = vi.spyOn(target.metadata, 'commitSuccessfulSave')

    target.setMarkdown('Three saved words\n')
    target.coordinator.documentChanged(1)
    const saved = target.coordinator.flush('manual')
    await vi.waitFor(() => expect(gate.writes).toHaveLength(1))
    target.setMarkdown('Three saved words and four more typed\n')
    gate.release()
    await saved

    expect(commit).toHaveBeenCalledTimes(1)
    expect(commit.mock.calls[0]?.[1]).toMatchObject({ wordCount: 3, readingTimeMinutes: 1 })
    expect(serialize).toHaveBeenCalledTimes(1)
  })

  it('counts body words without frontmatter, and without serializing when nothing changed', async () => {
    const target = await harness(
      '\uFEFF---\r\ntitle: Not counted\r\n---\r\nIt’s four words long\r\n',
    )
    const serialize = vi.spyOn(target.editor, 'serialize')

    await target.coordinator.flush('blur')

    const state = await target.metadata.getDocumentState('memory-workspace', 'Draft.md')
    expect(state?.wordCount).toBe(4)
    expect(serialize).not.toHaveBeenCalled()

    target.setMarkdown('Now only\n')
    target.coordinator.documentChanged(1)
    await target.coordinator.flush('manual')

    const saved = await target.metadata.getDocumentState('memory-workspace', 'Draft.md')
    expect(saved?.wordCount).toBe(2)
  })

  it('stores metadata under the new path when a saved document is renamed', async () => {
    const target = await harness()
    target.setMarkdown('# Saved\n')
    target.coordinator.documentChanged(1)
    await target.coordinator.flush('rename')
    await target.filesystem.renameEntry('memory-workspace', 'Draft.md', 'Renamed.md')
    await target.metadata.moveDocumentState('memory-workspace', 'Draft.md', 'Renamed.md')
    target.coordinator.updatePath('Renamed.md')
    vi.spyOn(target.editor, 'getSelection').mockReturnValue({ ...selection, anchor: 5, head: 5 })

    await target.coordinator.flush('blur')

    expect(await target.metadata.getDocumentState('memory-workspace', 'Draft.md')).toBeNull()
    expect(await target.metadata.getDocumentState('memory-workspace', 'Renamed.md')).toMatchObject({
      path: 'Renamed.md',
      cursorAnchor: 5,
      cursorHead: 5,
    })
  })

  it.each(['a rename', 'storing the position', 'writing earlier text'] as const)(
    'saves text typed while a close waits for %s before letting the window close',
    async (step) => {
      const target = await harness()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let relocated: Promise<void> | undefined
      if (step === 'a rename') {
        relocated = target.coordinator.changeEntry(() => gate)
      } else if (step === 'storing the position') {
        vi.spyOn(target.metadata, 'upsertDocumentState').mockImplementationOnce(() => gate)
      } else {
        const write = target.filesystem.atomicWrite.bind(target.filesystem)
        vi.spyOn(target.filesystem, 'atomicWrite').mockImplementationOnce(async (request) => {
          await gate
          return write(request)
        })
        target.setMarkdown('# Earlier\n')
        target.coordinator.documentChanged(1)
      }

      const closing = target.coordinator.flush('close')
      await new Promise((resolve) => setTimeout(resolve, 10))
      target.setMarkdown('# Latest\n')
      target.coordinator.documentChanged(2)
      release()

      expect(await closing).toBe(true)
      await relocated
      expect(target.coordinator.snapshot.saveState).toBe('clean')
      const saved = await target.filesystem.readDocument('memory-workspace', 'Draft.md')
      expect(new TextDecoder().decode(saved.bytes)).toBe('# Latest\n')
    },
  )

  it.each([
    ['nothing was typed', false],
    ['text was typed', true],
  ])('lets a close that waited for a trash through when %s', async (_, typed) => {
    const target = await harness()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const trashed = target.coordinator.changeEntry(async () => {
      await gate
      target.coordinator.deactivate()
    })
    const write = vi.spyOn(target.filesystem, 'atomicWrite')
    if (typed) target.coordinator.documentChanged(1)

    const closing = target.coordinator.flush('close')
    release()

    expect(await closing).toBe(true)
    await trashed
    expect(write).not.toHaveBeenCalled()
    expect(await target.metadata.getDocumentState('memory-workspace', 'Draft.md')).toBeNull()
    expect(await target.metadata.getRecoveryDraft('memory-workspace', 'Draft.md')).toBeNull()
  })

  it('refuses a close when text typed while it waited cannot be saved', async () => {
    const target = await harness()
    vi.spyOn(target.metadata, 'upsertDocumentState').mockImplementationOnce(async () => {
      target.failSerialization()
      target.coordinator.documentChanged(1)
    })

    expect(await target.coordinator.flush('close')).toBe(false)
    expect(target.coordinator.snapshot.saveState).toBe('failed')
  })
})
