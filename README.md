# Wordyful

Wordyful is a quiet, local-first desktop Markdown editor. It shows Markdown as styled prose with no visible syntax, while your ordinary `.md` files stay the canonical, portable format. There is no proprietary format, no account, and no network connection.

It is built for writers working alone on prose in a folder they control: open a folder, write, and trust that it saves. It favors sustained, distraction-free writing over collaboration or page-layout features.

## Status

Pre-MVP and under active development. macOS is the primary target; Windows and Linux builds are not supported yet.

Against the [delivery roadmap](docs/02-delivery-roadmap.md):

| Slice                                        | State                                                            |
| -------------------------------------------- | ---------------------------------------------------------------- |
| 1. Technical prototype                       | P-01–P-04 recorded in [`docs/prototypes/`](docs/prototypes); P-05 (WKWebView spelling) not yet |
| 2. Application and platform foundation       | In code                                                          |
| 3. Workspace and file lifecycle              | In code                                                          |
| 4. Safe Markdown editor                      | In code                                                          |
| 5. Autosave, metadata, and external changes  | In code                                                          |
| 6. Typewriter mode and formatting controls   | In code                                                          |
| 7. macOS hardening and MVP release           | Not started                                                      |
| 8. Clipboard, export, and broader platforms  | Not started                                                      |

"In code" means the slice's behavior is implemented and covered by automated tests. It has not yet been signed off against every acceptance scenario in `docs/`.

## What it does today

- **Workspaces.** Open any folder as a workspace (or pick a recent one). The documents screen shows its folders and `.md` files, one folder at a time, sorted by name or by last change. You can create, rename, move, and trash documents and folders there. The sidebar lists the documents you used last. A new document opens at once, without asking for a name, and is named after its opening words. One workspace per window.
- **Prose-first editing.** A custom Milkdown/ProseMirror editor with no block handles, slash menus, or visible Markdown punctuation.
- **Safe-by-default Markdown.** A file is editable only if every construct in it round-trips safely. Anything else opens as a protected, read-only source view that explains why and offers to open the file in your default editor, so Wordyful never rewrites syntax it does not understand.
- **Durable autosave.** Saves 750 ms after you stop typing, and also when you switch documents, the window loses focus, the window closes, or you quit the app. Every write is atomic (temp file, fsync, rename) and conditional on the file's content hash, so external edits are never overwritten. On macOS, a file keeps its Finder tags, other extended attributes, access control list, creation date and hidden flag.
- **Conflict handling and recovery.** Clean files reload automatically when they change on disk. If you have unsaved edits when that happens, autosave pauses and you choose to keep editing, save a copy, or reload. A recovery draft is kept until each write succeeds, and Wordyful offers it back if it differs from the file on disk.
- **Formatting next to the text.** Select text with the pointer and a small bar appears next to it, with styles, bold, italic, inline code and links. It is gone as soon as you go on writing. A shortcut opens it from the keyboard, also without selected text. On macOS, the Format menu has the same commands.
- **Typewriter mode.** Keeps the line you are typing at a fixed height in the window. It is on by default, and you can turn it off for a workspace in the workspace settings.
- **A title bar that steps aside.** It holds the document name, the save status and the buttons, and fades out while you type. Move the pointer near the top of the window to bring it back, or turn the fading off for a workspace in the workspace settings.
- **Picks up where you left off.** Starts with the workspace you used last and its last open document, with the cursor where it was. The cursor and scroll position are remembered for each document.

## Supported Markdown

| Editable                                                   | Opens read-only                                         |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| Paragraphs and hard line breaks                            | Headings level 4–6                                      |
| Headings level 1–3                                         | Images                                                  |
| Bold, italic, inline code                                  | Tables, task lists, strikethrough                       |
| Inline links                                               | Reference-style links and definitions                   |
| Blockquotes                                                | Footnotes, math, directives, custom containers          |
| Bullet and ordered lists, including nested lists           | Raw HTML                                                |
| Fenced code blocks, with info string                       | Indented code blocks, definition lists                  |
| Thematic breaks                                            | Invalid UTF-8, unclosed frontmatter, mixed line endings |
| YAML frontmatter, preserved byte-for-byte                  |                                                         |

A UTF-8 byte-order mark and the file's line-ending style (LF or CRLF) are also preserved on save. The full contract is in [`docs/06-editor-and-markdown.md`](docs/06-editor-and-markdown.md).

## Keyboard shortcuts

On Windows and Linux, use Ctrl in place of ⌘.

| Shortcut  | Action                                             |
| --------- | -------------------------------------------------- |
| ⌘N        | New document                                       |
| ⌘S        | Save now (and check the file on disk)              |
| ⌘⇧O       | Open or close the documents screen (Esc closes)    |
| ⌃⌘S       | Open or close the sidebar (macOS only, Esc closes) |
| ⌘,        | Open or close workspace settings (Esc closes)      |
| ⌘B / ⌘I   | Bold / italic                                      |
| ⌘E        | Inline code                                        |
| ⌘K        | Link the selected text, or edit the link there     |
| ⌘⇧7 / ⌘⇧8 | Numbered list / bullet list                        |
| ⌘⌥0       | Paragraph                                          |
| ⌘⌥1–3     | Heading 1–3                                        |
| ⌃⇧P       | Open or close the formatting bar (Esc closes)      |

Markdown input rules also work as you type: `# `–`### `, `> `, `- `, `1. `, ` ``` `, `---`, `*italic*`, `**bold**`, and `` `code` ``.

## Getting started

### Prerequisites

- Node.js 22.22.2 or newer in the 22.x line, 24.15 or newer in 24.x, or 26 and later. pnpm warns about any other version. `.nvmrc` holds the version CI uses, so `nvm use` picks it.
- [pnpm](https://pnpm.io) 10 or newer. It downloads and runs the exact version set as `packageManager` in `package.json`, whichever one you have installed.
- For the desktop app: a stable Rust toolchain, 1.91 or newer (via [rustup](https://rustup.rs)) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your platform (on macOS, the Xcode Command Line Tools)
- For browser tests, which run before each push: Playwright's Chromium and WebKit (`pnpm exec playwright install chromium webkit`)

### Install

```sh
pnpm install
```

pnpm 10 and later block dependency build scripts by default. The one this project needs, `@parcel/watcher`, is approved in `pnpm-workspace.yaml`.

Installing also turns on the Git hook in `.githooks`, which runs the [browser tests and Rust checks before each push](#before-each-push). If you installed the dependencies before the hook was added, run `pnpm run prepare` once to turn it on.

To move the project to another pnpm version, change `packageManager` and run `pnpm install`, which also records the version in `pnpm-lock.yaml`. CI uses the same version.

### Run

```sh
pnpm dev        # Frontend only, at http://localhost:1420
pnpm dev:app    # Full desktop app (Tauri)
```

`pnpm dev` runs entirely in the browser against in-memory adapters. It opens a sample workspace (Drafts, Research, Archive) containing supported, unsupported, frontmatter, and 100,000-word fixture documents. Nothing touches your disk, so this is the fastest loop for UI and editor work.

### Build

```sh
pnpm build                               # Typecheck (app, tests, configs) and production frontend bundle
pnpm tauri build --debug --bundles app   # Debug macOS .app in src-tauri/target/debug/bundle/
```

## Commands

```sh
pnpm dev              # Vite dev server only (browser, in-memory adapters)
pnpm dev:app          # Full Tauri app (tauri dev)
pnpm build            # pnpm typecheck && vite build
pnpm typecheck        # vue-tsc over the app, the tests, and the tool configs

pnpm test             # Vitest (jsdom), tests/*.spec.ts
pnpm test:watch       # Vitest in watch mode
pnpm test:browser     # Playwright, tests/browser/**, against the dev server on 127.0.0.1:1420
pnpm bench:desktop    # Times opening, typing and saving in the real desktop app

pnpm lint             # oxlint --fix, then eslint --fix
pnpm format           # Prettier (src/, tests/, root configs) and cargo fmt

cargo test --manifest-path src-tauri/Cargo.toml     # Rust unit and integration tests
```

Run a single test file or test:

```sh
pnpm vitest run tests/persistence-coordinator.spec.ts -t "test name"
pnpm playwright test tests/browser/typewriter.spec.ts
```

## How it's built

A Vue 3 + TypeScript frontend runs inside a Tauri 2 (Rust) shell. Dependencies point one way:

```
Vue views ──► application services ──► domain types
Milkdown adapter ──► editor port ──────────▲
Tauri client adapters ──► ports ───────────┘
Rust commands ──► filesystem / SQLite / native platform
```

```
src/
├── App.vue                    Shell: wires components to the workspace controller, global shortcuts
├── components/                Documents screen, sidebar, workspace settings, dialogs, status, welcome screen
├── application/               Workflow orchestration: workspace controller, autosave coordinator, runtime wiring
├── domain/
│   ├── contracts.ts           Shared types and port interfaces, including EditorPort (read this first)
│   └── markdown.ts            Envelope split, supported-subset validation, reassembly, hashing
└── adapters/
    ├── tauri/                 Real ports backed by Tauri IPC (the only frontend code that imports @tauri-apps/*)
    ├── milkdown/              The Milkdown/ProseMirror editor behind EditorPort, safe paste, typewriter mode
    └── in-memory/             Deterministic fakes and sample documents used by `pnpm dev` and the tests
src-tauri/src/
├── workspace.rs               Workspace sessions, path containment, scanning, file operations, watcher
├── filesystem_safety.rs       Hash-conditional atomic replacement with fault-injection checkpoints
├── file_metadata.rs           Carries tags, access lists and other metadata over to the replacement (macOS)
├── metadata.rs                Per-workspace and global SQLite stores, migrations
├── frame.rs                   Carries document bytes over IPC next to their JSON metadata
└── error.rs                   AppError and the ErrorCode enum shared by every command
```

Key invariants (full list with requirement IDs in [`docs/04-system-architecture.md`](docs/04-system-architecture.md)):

- **Local-only.** No network requests, no remote assets, no telemetry.
- **The `.md` file is canonical.** SQLite holds only disposable state. Losing or corrupting it must never block recovering a document.
- **Conditional atomic writes.** Every write carries the content hash it expects to replace. If the file has changed since, the write is rejected with `EXTERNAL_CONFLICT`. Content hashes are the authority; timestamps are only hints. The one file not replaced by a rename is one with hard links: it is overwritten in place so that its other names see the change, with a complete temp copy next to it until that is done.
- **Rust owns paths.** The frontend sends workspace-relative paths. Rust resolves them, rejects traversal and symlinks, and enforces containment.
- **Ports, not platform calls.** Components never call `@tauri-apps/*` directly, and Milkdown/ProseMirror objects never cross `EditorPort`.

## Where data lives

| Data                       | Location                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| Your documents             | The `.md` files in the workspace you opened                                                       |
| Per-workspace metadata     | `<workspace>/.wordyful/workspace.db`: workspace settings, recent documents, cursor, scroll, word counts, recovery drafts. Safe to delete. |
| Recent workspaces          | `app.db` in the app data directory (macOS: `~/Library/Application Support/com.protolith-labs.wordyful/`) |

The sidebar lists folders and `.md` files only. Hidden (dot-prefixed) entries and symbolic links are skipped. If the workspace database can't be opened, it is renamed to `workspace.db.invalid-<timestamp>` and rebuilt.

## Testing

- `tests/*.spec.ts` (Vitest, jsdom) exercise domain and application logic against the in-memory adapters, with no Tauri and no real filesystem. The application specs run without jsdom, because that layer must not use browser globals.
- `tests/browser/*.spec.ts` (Playwright) drive the Vite-served app through the real editor and DOM, including a 100,000-word load-and-edit benchmark and typewriter alignment measurements. They run in Chromium, apart from `*.webkit.spec.ts`, which run in WebKit, the engine of the desktop app on macOS. Those compare the drawn caret with the pixels of the system caret.
- `tests/fixtures/markdown/` holds the supported and unsupported Markdown fixtures that define the safe-editing subset.
- `src-tauri/tests/filesystem_safety.rs` covers atomic replacement, stale-hash rejection, symlink refusal, hard links, kept file metadata, and a failure injected at every write checkpoint.

The browser suites run against in-memory adapters, so they do not measure the Tauri IPC or disk path. The desktop benchmark does.

### Desktop benchmark

`pnpm bench:desktop` builds the app in release mode, opens it on a temporary folder, and opens, edits and autosaves the 100,000-word document 21 times. It prints the median and p95 of each step and fails if one is over its budget. The run takes about a minute, and the first one also compiles every Rust dependency in release mode.

- Leave its window visible and focused until it closes. macOS stops drawing a covered window, and losing focus makes the app save early. The benchmark stops with an error if either one affects a measurement.
- It does not touch your own workspaces or the list of recent ones.
- Neither CI nor the pre-push hook runs it. Run it after changing the save path, the IPC or the editor's serialization.
- `src-tauri/benches/save_path.rs` starts the app, and `save_path.js` next to it clicks and types in it. WebDriver, the usual tool for that, does not work with Tauri apps on macOS.

### Before each push

The browser tests and the Rust checks run on your machine, not in CI, because the GitHub Macs they need were often not free or got stuck. `.githooks/pre-push` runs them on every `git push`, and a failure stops the push. Both run at once and take about 15 seconds, or longer when Rust dependencies have to be compiled first.

- The Rust checks are `cargo fmt --check`, Clippy with warnings as errors, and `cargo test`. Every push needs the Rust toolchain, even if it changes no Rust code.
- They test the files in your folder, including uncommitted changes, not the commits being pushed.
- If something already serves port 1420, such as `pnpm dev:app`, the browser tests use that instead of starting a server.
- They run only on macOS. The browser tests press ⌘ shortcuts, which the editor maps to Ctrl elsewhere, and the save path has macOS-only parts. On other platforms the hook says so and lets the push through.
- `git push --no-verify` skips them. Nothing else will run them for you then.

### Continuous integration

`.github/workflows/ci.yml` runs on every push. It never rewrites files: lint and formatting problems fail the run.

| Job              | Runner | Checks                                                                                     |
| ---------------- | ------ | ------------------------------------------------------------------------------------------ |
| Frontend         | Ubuntu | Typecheck, production bundle, oxlint, ESLint, Prettier, Vitest                             |
| Dependency audit | Ubuntu | `pnpm audit --prod` and `cargo audit` fail the run; `pnpm audit` with dev tools only reports |

## Documentation

- [`PRODUCT.md`](PRODUCT.md): who it is for, design principles, and accessibility baseline
- [`docs/`](docs/README.md): the approved specification and the source of truth for behavior. [`docs/README.md`](docs/README.md) is the index and sets the order of precedence.
- [`PRODUCT_PLAN.md`](PRODUCT_PLAN.md): the original concept note, kept for history
