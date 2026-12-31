import { BrowserFieldHistory } from '../adapters/browser-field-history'
import { BrowserScheduler } from '../adapters/browser-scheduler'
import { BrowserWindowAdapter } from '../adapters/browser-window'
import { InMemoryFormatMenu } from '../adapters/in-memory/format-menu'
import { InMemoryMetadataRepository } from '../adapters/in-memory/metadata'
import { InMemoryWorkspaceFilesystem } from '../adapters/in-memory/workspace'
import { TauriFormatMenu } from '../adapters/tauri/format-menu'
import { TauriMetadataRepository } from '../adapters/tauri/metadata'
import { TauriWindowAdapter } from '../adapters/tauri/window'
import { TauriWorkspaceFilesystem } from '../adapters/tauri/workspace'
import { sampleFixtures } from '../adapters/in-memory/fixtures'
import { defaultWorkspaceSettings } from '../domain/contracts'

import type {
  FieldHistory,
  FormatMenu,
  MetadataRepository,
  Scheduler,
  WindowAdapter,
  WorkspaceFilesystem,
} from '../domain/contracts'

export interface ApplicationRuntime {
  filesystem: WorkspaceFilesystem
  metadata: MetadataRepository
  window: WindowAdapter
  formatMenu: FormatMenu
  fieldHistory: FieldHistory
  scheduler: Scheduler
  /** Whether this window starts with the last used workspace. */
  autoOpen: boolean
}

function fixtureBytes(id: string): Uint8Array {
  return sampleFixtures.find((fixture) => fixture.id === id)?.bytes() ?? new Uint8Array()
}

export function createApplicationRuntime(): ApplicationRuntime {
  const tauriInternals = (window as Window & { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__
  if (tauriInternals && Object.keys(tauriInternals).length > 0) {
    const window = new TauriWindowAdapter()
    return {
      filesystem: new TauriWorkspaceFilesystem(),
      metadata: new TauriMetadataRepository(),
      window,
      formatMenu: new TauriFormatMenu(),
      fieldHistory: new BrowserFieldHistory(),
      scheduler: new BrowserScheduler(),
      autoOpen: window.openedAtLaunch,
    }
  }
  return {
    filesystem: new InMemoryWorkspaceFilesystem({
      directories: ['Drafts', 'Research', 'Archive'],
      documents: {
        'Drafts/A portable chapter.md': fixtureBytes('supported'),
        'Drafts/Long-form notes.md': fixtureBytes('typewriter'),
        'Research/Project notes.md': fixtureBytes('frontmatter'),
        'Research/Imported document.md': fixtureBytes('unsupported'),
        'Archive/Early fragment.md': fixtureBytes('mixed-lines'),
        'Archive/Recovered notes.md': fixtureBytes('invalid-utf8'),
        'Archive/Full manuscript.md': fixtureBytes('large'),
      },
    }),
    metadata: new InMemoryMetadataRepository({
      workspaceId: 'memory-workspace',
      state: {
        lastDocumentPath: 'Drafts/A portable chapter.md',
        ...defaultWorkspaceSettings,
      },
      recent: [
        {
          canonicalPath: '~/Documents/Manuscript',
          displayName: 'Manuscript',
          lastOpenedAt: '2026-12-01T10:00:00.000Z',
          available: true,
        },
      ],
    }),
    window: new BrowserWindowAdapter(),
    formatMenu: new InMemoryFormatMenu(),
    fieldHistory: new BrowserFieldHistory(),
    scheduler: new BrowserScheduler(),
    autoOpen: true,
  }
}
