import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import type { InvokeArgs } from '@tauri-apps/api/core'
import type {
  AppError,
  AppErrorCode,
  AtomicWriteRequest,
  ExternalSaveResult,
  FileSnapshot,
  RelativePath,
  TreeSnapshot,
  WatchStatus,
  WorkspaceDescriptor,
  WorkspaceEvent,
  WorkspaceFilesystem,
  WorkspaceId,
} from '../../domain/contracts'
import { normalizeAppError } from '../../domain/contracts'
import { decodeFrame, encodeFrame } from './frame'

import type { WireFrame } from './frame'

/** A snapshot without its bytes, which follow it in the frame. */
type WireSnapshot = Omit<FileSnapshot, 'bytes'>

function snapshot(frame: WireFrame): FileSnapshot {
  const { metadata, bytes } = decodeFrame<WireSnapshot>(frame)
  return { ...metadata, bytes }
}

async function command<T>(name: string, args?: InvokeArgs, fallback?: AppErrorCode): Promise<T> {
  try {
    return await invoke<T>(name, args)
  } catch (error) {
    throw normalizeAppError(error, fallback)
  }
}

/** Resolves to `null` if the user dismissed the dialog the command showed. */
async function unlessCancelled<T>(result: Promise<T>): Promise<T | null> {
  try {
    return await result
  } catch (error) {
    if ((error as AppError).code === 'CANCELLED') return null
    throw error
  }
}

export class TauriWorkspaceFilesystem implements WorkspaceFilesystem {
  readonly canOpenInDefaultEditor = true
  private watchReady?: Promise<WatchStatus>
  async openWorkspace(): Promise<WorkspaceDescriptor | null> {
    // Rust shows the folder picker, so the webview never names the folder to open.
    return unlessCancelled(command<WorkspaceDescriptor>('choose_workspace'))
  }

  async reopenWorkspace(path: string): Promise<WorkspaceDescriptor> {
    return command('reopen_workspace', { path })
  }

  async scan(workspaceId: WorkspaceId): Promise<TreeSnapshot> {
    await this.watchReady
    return command('scan_workspace', { workspaceId }, 'READ_FAILED')
  }

  async readDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot> {
    return snapshot(await command<WireFrame>('read_document', { workspaceId, path }, 'READ_FAILED'))
  }

  async createDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot> {
    return snapshot(await command<WireFrame>('create_document', { workspaceId, path }))
  }

  async createDirectory(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('create_directory', { workspaceId, path })
  }

  async renameEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void> {
    await command('rename_entry', { workspaceId, from, to })
  }

  async moveEntry(workspaceId: WorkspaceId, from: RelativePath, to: RelativePath): Promise<void> {
    await command('move_entry', { workspaceId, from, to })
  }

  async trashEntry(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('trash_entry', { workspaceId, path })
  }

  async removeEmptyDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('remove_empty_document', { workspaceId, path })
  }

  async openInDefaultEditor(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('open_in_default_editor', { workspaceId, path }, 'PLATFORM_UNAVAILABLE')
  }

  async atomicWrite(request: AtomicWriteRequest): Promise<FileSnapshot> {
    const { bytes, ...metadata } = request
    return snapshot(await command<WireFrame>('atomic_write', encodeFrame(metadata, bytes)))
  }

  async saveCopy(
    workspaceId: WorkspaceId,
    bytes: Uint8Array,
    suggestedName: string,
  ): Promise<ExternalSaveResult | null> {
    // Rust shows the save dialog, so the destination never passes through the webview.
    const frame = await unlessCancelled(
      command<WireFrame>('save_copy', encodeFrame({ workspaceId, suggestedName }, bytes)),
    )
    if (!frame) return null
    const { metadata: result, bytes: saved } = decodeFrame<
      { kind: 'workspace'; snapshot: WireSnapshot } | { kind: 'external'; displayPath: string }
    >(frame)
    return result.kind === 'workspace'
      ? { kind: 'workspace', snapshot: { ...result.snapshot, bytes: saved } }
      : result
  }

  watch(
    workspaceId: WorkspaceId,
    listener: (event: WorkspaceEvent) => void,
    onStatus: (status: WatchStatus) => void,
  ): () => void {
    let disposed = false
    let stop = () => {}
    const listening = listen<{ workspaceId: string; event: WorkspaceEvent }>(
      'workspace-event',
      ({ payload }) => {
        if (!disposed && payload.workspaceId === workspaceId) listener(payload.event)
      },
    ).then((unlisten) => {
      if (disposed) unlisten()
      else stop = unlisten
    })
    // Scans wait on this, so it must never reject: a watch that cannot start leaves the
    // workspace usable, only without live updates.
    const started = Promise.all([listening, command('watch_workspace', { workspaceId })]).then(
      (): WatchStatus => 'live',
      (): WatchStatus => 'unavailable',
    )
    // Registered before any scan awaits `started`, so the status is reported first.
    void started.then((status) => {
      if (!disposed) onStatus(status)
    })
    this.watchReady = started
    return () => {
      disposed = true
      stop()
    }
  }
}
