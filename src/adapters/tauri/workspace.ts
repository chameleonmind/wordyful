import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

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

interface WireSnapshot extends Omit<FileSnapshot, 'bytes'> {
  bytes: number[] | Uint8Array
}

const snapshot = (value: WireSnapshot): FileSnapshot => ({
  ...value,
  bytes: value.bytes instanceof Uint8Array ? value.bytes : new Uint8Array(value.bytes),
})

async function command<T>(
  name: string,
  args?: Record<string, unknown>,
  fallback?: AppErrorCode,
): Promise<T> {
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
    return snapshot(
      await command<WireSnapshot>('read_document', { workspaceId, path }, 'READ_FAILED'),
    )
  }

  async createDocument(workspaceId: WorkspaceId, path: RelativePath): Promise<FileSnapshot> {
    return snapshot(await command<WireSnapshot>('create_document', { workspaceId, path }))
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

  async openInDefaultEditor(workspaceId: WorkspaceId, path: RelativePath): Promise<void> {
    await command('open_in_default_editor', { workspaceId, path }, 'PLATFORM_UNAVAILABLE')
  }

  async atomicWrite(request: AtomicWriteRequest): Promise<FileSnapshot> {
    return snapshot(
      await command<WireSnapshot>('atomic_write', {
        request: { ...request, bytes: Array.from(request.bytes) },
      }),
    )
  }

  async saveCopy(
    workspaceId: WorkspaceId,
    bytes: Uint8Array,
    suggestedName: string,
  ): Promise<ExternalSaveResult | null> {
    // Rust shows the save dialog, so the destination never passes through the webview.
    const result = await unlessCancelled(
      command<
        { kind: 'workspace'; snapshot: WireSnapshot } | { kind: 'external'; displayPath: string }
      >('save_copy', { workspaceId, suggestedName, bytes: Array.from(bytes) }),
    )
    return result?.kind === 'workspace'
      ? { kind: 'workspace', snapshot: snapshot(result.snapshot) }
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
