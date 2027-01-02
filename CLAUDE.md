# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Wordyful is a local-first desktop Markdown editor: Vue 3 + TypeScript frontend inside a Tauri 2 (Rust) shell. It presents Markdown as styled prose without visible syntax while keeping ordinary `.md` files as the canonical, portable document format. See `PRODUCT.md` for product intent and `docs/` for the full approved specification (architecture, workspaces, persistence, editor contract, etc. — `docs/README.md` is the index and states doc precedence order).

`docs/` is gitignored on purpose. Keep it up to date when a change affects it, but expect those edits to be missing from `git status`, diffs and PRs; don't investigate why.

## Commands

```sh
pnpm dev              # Vite dev server only (browser, in-memory adapters)
pnpm dev:app          # Full Tauri app (tauri dev)
pnpm build            # pnpm typecheck && vite build
pnpm typecheck        # vue-tsc: app (tsconfig.json), tests + eslint config (tsconfig.test.json), tool configs (tsconfig.node.json)
pnpm tauri build --debug --bundles app

pnpm test             # vitest run (jsdom, tests/**/*.spec.ts, excludes tests/browser)
pnpm test:watch       # vitest watch mode
pnpm test:browser     # playwright, tests/browser/**, against pnpm dev on 127.0.0.1:1420; the pre-push hook runs it
pnpm bench:desktop    # release build of the real app, times open/type/autosave through IPC and disk; opens a window for a minute

pnpm lint             # oxlint --fix then eslint --fix --cache
pnpm format           # prettier (src/, tests/, root *.ts; config in .prettierrc.json) + cargo fmt (rust)
pnpm format:frontend
pnpm format:rust
```

Run a single vitest file/test: `pnpm vitest run tests/persistence-coordinator.spec.ts -t "test name"`.
Run a single playwright spec: `pnpm playwright test tests/browser/typewriter.spec.ts`.
Rust tests: `cargo test --manifest-path src-tauri/Cargo.toml`. The pre-push hook runs them with `cargo fmt --check` and Clippy; CI does not.

App code is typechecked with browser types only (`types: ["vite/client"]`); Node types are limited to tests and tool configs. `tests/fixtures/` is excluded from Prettier because the fixtures are byte-exact inputs.

## Architecture

Dependency direction is one-way and enforced by convention, not just folders:

```
Vue views -> application services -> domain types
Milkdown adapter -> editor port ------^
Tauri client adapters -> ports -------^
Rust commands -> filesystem / SQLite / native platform
```

- `src/domain/contracts.ts` — all shared types and port interfaces (`WorkspaceFilesystem`, `MetadataRepository`, `WindowAdapter`, `EditorPort`, `AppError`, etc.). No behavior, just the contract. Read this file first to understand the system's vocabulary.
- `src/domain/formatting.ts` — the formatting commands with the name and shortcut that every control uses for them. The Format menu in Rust has the same list.
- `src/domain/markdown.ts` — pure Markdown logic: envelope split (BOM, frontmatter, line endings), supported-subset validation and diagnostics, reassembly, and content hashing.
- `src/domain/automatic-name.ts` — the name that the opening words give a new document, and whether they are complete. `entry-names.ts` has the rules for the names of files and folders, which Rust checks again, and how they are shown, without `.md`.
- `src/domain/folder-contents.ts` — what the documents screen shows of the tree: the sorted contents of one folder, item counts and the folders above it. `last-changed.ts` writes the dates.
- `src/application/` — workflow orchestration against the ports (e.g. `persistence-coordinator.ts` implements the 750ms debounced, conflict-aware, hash-verified autosave state machine; `workspace-controller.ts`, `menu-bar.ts`, which keeps the macOS Format menu, Undo and Redo in the Edit menu, New Document in the File menu, and the formatting bar up to date, and runs what is chosen there, `runtime.ts`).
- `src/adapters/tauri/` — real implementations backed by `@tauri-apps/*` IPC calls. **Only this layer (plus bootstrap) may import `@tauri-apps/*`.**
- `src/adapters/in-memory/` — deterministic fakes of the same ports, used so application/domain logic and browser tests run without Tauri, a filesystem, or a real database.
- `src/adapters/milkdown/` — the Milkdown implementation of `EditorPort` (`milkdown-adapter.ts`, `plugins.ts` for the schema/keymaps/safe paste, `blocks.ts`, which changes and turns off headings, lists, quotes and code blocks, `marks.ts`, which does the same for bold, italic and inline code, `link.ts`, `typewriter.ts`, `glide.ts`, which times how typewriter mode moves the text, `wheel.ts`, which ends a trackpad fling when the text changes, `typing.ts`, which tells typing from other changes, `covered-top.ts`, which keeps the caret below the title bar, `selecting.ts`, which tells when the writer selects text with the pointer and when they go on, and measures and highlights the selection, and `caret.ts`, which draws the caret in place of the system one). Milkdown/ProseMirror objects must never leak past `EditorPort` into application or IPC code.
- `src/components/` — presentational Vue components (`TitleBar`, `DocumentsScreen` with `EntryMenu` and `OrganizeDialog`, which hold all file operations, `WorkspaceSidebar` with `RecentDocuments`, `WorkspaceSettings`, `FormattingBar` with `formatting-bar.ts`, which decides when it is there, dialogs, status), and `beside-text.ts`, which places what is next to the text, `move-focus.ts`, which goes around its controls, and `keyboard.ts`, which knows the keys of each system; `App.vue` wires them to the `WorkspaceController`.
- `src-tauri/src/` — Rust commands: `workspace.rs`, `metadata.rs` (SQLite), `filesystem_safety.rs`, `file_metadata.rs` (what a save carries over besides content), `error.rs` (`AppError` and the `ErrorCode` enum, tested against the TypeScript `AppErrorCode` union), `frame.rs`, `menu_bar.rs` (the Format menu, Undo and Redo in the Edit menu, and New Document in the File menu, which show the state of the window in front), `quit.rs` (has every window save before macOS quits the app), `window_controls.rs` (fades the macOS window buttons with the title bar), `windows.rs` (opens every window and remembers the window placement in `app.db`), `window_placement.rs` (calculates placements from the screens, without side effects), plus `lib.rs`/`main.rs`. Rust owns canonical path resolution, containment checks, atomic writes, SQLite, and trash/watcher integration — the frontend never constructs privileged absolute paths.

Key invariants (see `docs/04-system-architecture.md` for full requirement IDs like ARCH-001..009):

- **Local-only**: no network requests, no remote editor assets, no telemetry.
- **Canonical content is the `.md` file itself.** `.wordyful/workspace.db` (SQLite) holds only disposable state (workspace settings, recent documents, cursor position, scroll, recovery drafts, word count, which names are temporary) — its loss or corruption must never block recovering the real document.
- **Conditional atomic writes**: every write carries an `expectedHash`; if disk content has since diverged, the write is rejected with `EXTERNAL_CONFLICT` rather than clobbering it. Timestamps are hints only; content hashes are the authority. Files with hard links are overwritten in place instead of replaced, so their other names keep up (DATA-006).
- **Typed IPC**: commands use serializable request/response DTOs wrapped in a `Result<T, AppError>`-shaped pattern; errors normalize to one of the stable `AppErrorCode`s in `src/domain/contracts.ts`. Document bytes never travel as JSON: commands that carry them use the binary frame in `src-tauri/src/frame.rs` and `src/adapters/tauri/frame.ts`, which must change together.
- Components must not call `@tauri-apps/*` directly — go through the adapter/port.

## Testing model

- `tests/*.spec.ts` (vitest, jsdom) exercise domain/application logic against in-memory adapters — no Tauri, no real filesystem. The application specs (`workspace-controller`, `new-documents` and `persistence-coordinator`) run in the `node` environment, so a browser global in the workspace controller or the autosave coordinator fails them; timers and frames come from the `Scheduler` port.
- `tests/browser/*.spec.ts` (Playwright) drive the actual Vite-served app in a browser; same application workflows but through the real editor/DOM. They run in Chromium, except `*.webkit.spec.ts`, which run in WebKit, the desktop app's engine on macOS. CI runs neither them nor the Rust checks: `.githooks/pre-push` does, on every `git push` from macOS, so don't push with `--no-verify`.
- `tests/fixtures/markdown/` contains supported vs. unsupported Markdown construct fixtures used to validate the editor's safe-editing subset (unsupported syntax must be detected, not silently mangled).
- `src-tauri/tests/filesystem_safety.rs` covers Rust-side path containment/atomic-write guarantees directly.
- `src-tauri/benches/save_path.rs` (`pnpm bench:desktop`) starts the real app and drives its page with `save_path.js`, which relies on the interface's class names and status texts. Neither CI nor the hook runs it.

## Agent skills

### Issue tracker

Issues live in Linear, team `CHA`, project Wordyful. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage roles map to Linear statuses, plus an `agent` label for agent-ready work. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root and ADRs in `docs/adr/`, alongside the specification in `docs/`. See `docs/agents/domain.md`.
