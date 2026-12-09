# Minimalist Local-First Writing App Plan

## Product direction

The app is a minimalist, distraction-free writing editor aimed at writers.

The core idea is to provide a calm desktop writing experience with clean Markdown portability, good rich-text copy/paste, and no lock-in.

The app should be desktop-first, with a possible web version later.

## Core principles

* Local-first
* Desktop-first
* Users own their documents
* Documents should remain portable
* Markdown-compatible
* Minimal styling options
* No visible Markdown syntax while editing
* Easy copy/paste into blogging platforms and Word while preserving styling
* Calm, lightweight writing experience
* No Notion-like block UI
* No unnecessary visual distractions

## Platform direction

The current preferred direction is to start with Tauri, but keep the architecture flexible enough to switch to Electron if needed.

Tauri fits the product values well because it is lightweight, cross-platform, and suitable for a local-first desktop app.

Electron should be chosen if rich editor behavior, spellcheck, clipboard handling, or cross-platform consistency becomes problematic in Tauri.

## When to choose Electron instead

Electron becomes the better choice if the app needs the most predictable behavior across Mac, Windows, and Linux for:

* Rich text editing
* Contenteditable behavior
* Spellcheck
* Grammar suggestions
* Clipboard formats
* Context menus
* Window controls
* Cross-platform UI consistency

Electron is heavier, but safer for text-editor edge cases because it uses Chromium consistently across platforms.

## Current shell decision

The current plan is:

* Start with Tauri
* Prototype the critical editor features early
* Test on Mac, Windows, and Linux
* Keep a platform adapter so switching to Electron later is not too painful

## Frontend stack

The frontend stack should be:

* Vue 3
* Vite
* TypeScript

The app should be structured so most business logic is independent from the desktop shell.

Important areas should be isolated behind adapters:

* File system access
* Clipboard access
* Native window controls
* App settings
* SQLite access
* Platform-specific writing assistance

## Editor choice

The editor choice is Milkdown, using a custom editor setup.

CodeMirror was rejected because the user should not see raw Markdown syntax like heading markers or bold markers.

Tiptap was considered because it has good rich-text editing and floating menus, but Milkdown is a better fit because the app should remain Markdown-native and portable.

## Milkdown direction

Use Milkdown core/custom editor, not Crepe.

Crepe is the prebuilt Milkdown editor that includes more Notion-like behavior, such as block controls and richer prebuilt UI. That is not the desired direction.

The desired editor should have:

* Clean writing surface
* WYSIWYG Markdown editing
* No block handles
* No plus buttons
* No drag handles
* No slash menu by default
* No Notion-like block editing
* Custom toolbar and custom styling

## Document storage model

Markdown files should be the canonical source of truth.

The user’s writing should live in normal Markdown files that can be opened in other editors, including Obsidian, Typora, VS Code, iA Writer, and similar tools.

The app may use JSON internally, but only as a disposable cache.

The principle is:

Markdown is canonical. JSON is cache.

## Suggested file structure

The user’s folder should contain normal Markdown files.

App-specific metadata should live in a hidden app folder inside the writing workspace.

The Markdown files should remain clean and portable.

The app metadata folder can contain:

* SQLite database
* Editor cache
* Search index
* Cursor position
* Scroll position
* Recent files
* Word counts
* Reading time
* App-specific metadata

If the app metadata is deleted, the Markdown files should still be enough to reconstruct and reopen the documents.

## Markdown compatibility constraints

Because portability matters, the editor should support a small and clean document model.

Initial supported content should include:

* Paragraphs
* Headings level 1 to 3
* Bold
* Italic
* Links
* Blockquotes
* Bullet lists
* Ordered lists
* Inline code
* Code blocks
* Horizontal rules
* Frontmatter

Features to avoid early:

* Custom font sizes
* Custom colors
* Font families
* Text alignment
* Complex tables
* Columns
* Embeds
* Comments
* Track changes
* Notion-like blocks
* Arbitrary layout elements

Anything that cannot be represented cleanly in Markdown should be avoided or postponed.

## Save model

The app should not write to disk on every keystroke.

The editor should update immediately in memory, then save with a short debounce.

The save flow should be:

* User edits visually in Milkdown
* App updates editor state
* App serializes editor state to Markdown
* App atomically writes the Markdown file
* App updates SQLite metadata and optional cache

The app should also save on:

* Manual save
* Document switch
* Window blur
* App close

Atomic writes should be used to reduce the chance of document corruption.

## Typewriter mode

The app should support a typewriter mode where the current cursor line stays vertically stable on the page.

The goal is that the “paper” moves while the active writing line remains in place.

For now, this should be only a centered-line behavior.

Do not add paragraph dimming yet.

This should be treated as Typewriter Mode, not Focus Mode.

## Focus mode decision

iA Writer-style dimming of surrounding paragraphs is interesting, but should not be part of the initial version.

Dimming surrounding text is more opinionated and can become annoying for writers who need nearby context.

The initial behavior should be:

* Keep the current line vertically stable
* Do not dim surrounding paragraphs
* Do not isolate the current paragraph
* Do not change opacity of nearby text

A future Focus Mode could optionally add paragraph or sentence dimming.

## Typewriter mode details

The typewriter effect should use real scrolling, not visual transforms.

There should be enough vertical padding above and below the document so the first and last lines can also reach the target position.

The active line probably should not be exactly in the center. A slightly above-center target may feel better because it gives the writer more visible space below the cursor.

The mode should:

* Work only when the editor is focused
* Center only when the selection is collapsed
* Avoid aggressive movement while selecting text
* Avoid smooth scrolling while typing
* Respond to typing, arrow keys, and mouse clicks

## Spellcheck and grammar

Spellcheck and grammar support are important for a writing app.

The current preferred behavior is:

* Enable spellcheck
* Enable grammar check
* Disable autocorrect
* Disable autocapitalization
* Disable smart quotes
* Disable smart dashes
* Disable automatic text replacement
* Disable auto-link detection

The app should underline issues and offer suggestions, but it should not silently mutate the user’s text.

## Tauri spellcheck concern

Tauri uses system webviews:

* Mac uses WKWebView
* Windows uses WebView2
* Linux uses WebKitGTK

Because of that, spellcheck behavior can vary by platform.

The macOS issue seems manageable if WebKit defaults are configured properly before the webview starts.

The Vue app can expose controls, but some behavior needs native shell configuration.

## Writing assistance settings

The app should have a simple writing assistance section.

Recommended default settings:

* Check spelling: on
* Check grammar: on
* Correct spelling automatically: off
* Smart typography: off

Smart typography should include things like smart quotes, smart dashes, and automatic text replacement.

For the first version, smart typography can simply be disabled without exposing too many controls.

## Native writing assistance configuration

Some writing assistance can be controlled at the editor DOM level.

Other behavior, especially on macOS with Tauri, may need native configuration before the webview is created.

The app should treat writing assistance as a platform feature, not only an editor prop.

The Vue UI can control the setting, but the desktop shell may need to apply the actual platform-specific behavior.

## Clipboard and export

Clean copy and export should be a major product differentiator.

The app should support:

* Copy as Markdown
* Copy as rich text
* Copy as HTML
* Export Markdown
* Export HTML
* Export DOCX later

The rich-text copy flow should place both plain text and clean HTML on the clipboard when possible.

The exported HTML should be clean, semantic, and suitable for blogging platforms.

DOCX export can be added later.

## Window chrome and title bar

Both Tauri and Electron support hiding the native title bar and building custom controls in Vue.

Electron has a more mature custom title bar story, especially for frameless windows and platform-specific behavior.

Tauri can also do it, but platform quirks are more likely.

For the first version, it may be better not to fully replace native controls unless the visual identity requires it.

A writing app should feel stable and trustworthy. Native window behavior helps with that.

## Current technology plan

The current plan is:

* Tauri as the desktop shell
* Vue 3 for the app UI
* Vite for build tooling
* TypeScript
* Milkdown custom editor
* Markdown files as canonical documents
* SQLite for metadata and cache
* Optional JSON cache for editor state
* Clean HTML generation for copy/export
* Rich clipboard support
* Typewriter mode
* Spellcheck and grammar enabled
* Autocorrect and smart substitutions disabled

## Prototype priorities

The first prototype should test the riskiest areas early:

* Milkdown custom editor without Crepe
* Markdown round-tripping
* Saving to normal Markdown files
* Reopening Markdown files
* Typewriter mode
* Floating formatting toolbar
* Spellcheck and grammar on macOS
* Spellcheck and grammar on Windows
* Spellcheck and grammar on Linux
* Copy rich text into Word
* Copy rich text into blogging platforms
* Paste from Word and Google Docs
* Large document performance
* Custom title bar only if needed

## Product positioning

The app should feel like a calm writing tool, not a developer Markdown editor and not a Notion clone.

Possible positioning:

A quiet local-first writing app where your words stay in plain Markdown files.

Or:

A minimalist desktop editor for writers who want beautiful writing, clean Markdown, and no lock-in.

## Guiding product rule

The app may enhance the writing experience, but the user’s words should always remain portable plain Markdown files.
