import { describe, expect, it, vi } from 'vitest'

import { InMemoryMetadataRepository } from '../src/adapters/in-memory/metadata'
import { InMemoryWorkspaceFilesystem } from '../src/adapters/in-memory/workspace'
import { PersistenceCoordinator } from '../src/application/persistence-coordinator'
import { prepareDocument } from '../src/domain/markdown'

import type { AtomicWriteRequest, FileSnapshot } from '../src/domain/contracts'
import type { SelectionSnapshot } from '../src/domain/contracts'

const encoder = new TextEncoder()
const selection: SelectionSnapshot = {
  anchor: 1,
  head: 1,
  collapsed: true,
  marks: { strong: 'inactive', emphasis: 'inactive', link: 'inactive', inlineCode: 'inactive' },
  block: { type: 'paragraph' },
}

async function harness() {
  const filesystem = new InMemoryWorkspaceFilesystem({
    documents: { 'Draft.md': encoder.encode('# Draft\n') },
  })
  const metadata = new InMemoryMetadataRepository()
  let markdown = '# Draft\n'
  const editor = {
    serialize: () => ({ ok: true as const, markdown }),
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
    coordinator,
    states,
    setMarkdown(next: string) {
      markdown = next
    },
  }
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
    const originalWrite = target.filesystem.atomicWrite.bind(target.filesystem)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let writes = 0
    target.filesystem.atomicWrite = async (request: AtomicWriteRequest): Promise<FileSnapshot> => {
      writes += 1
      if (writes === 1) await gate
      return originalWrite(request)
    }

    target.setMarkdown('# Revision one\n')
    target.coordinator.documentChanged(1)
    await vi.advanceTimersByTimeAsync(750)
    target.setMarkdown('# Revision two\n')
    target.coordinator.documentChanged(2)
    await vi.advanceTimersByTimeAsync(750)
    expect(writes).toBe(1)
    expect(target.coordinator.snapshot.saveState).toBe('scheduled')
    release()
    await vi.runAllTimersAsync()
    await vi.waitFor(() => expect(writes).toBe(2))
    expect(target.coordinator.snapshot.saveState).toBe('clean')
    vi.useRealTimers()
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
})
