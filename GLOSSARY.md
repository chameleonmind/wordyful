# Wordyful

The language of a local-first desktop editor that shows Markdown as styled prose and keeps ordinary `.md` files as the real documents.

## Language

### Files

**Workspace**:
One directory the user selected, with everything below it.
_Avoid_: Folder (a directory inside a workspace), project, vault, library

**Last used workspace**:
The workspace whose window had focus most recently. Opening a workspace counts as using it. After a workspace is closed there is none, until one is used again.
_Avoid_: Last opened workspace

**Closing a workspace**:
Taking the workspace out of its window, which stays open and shows the welcome screen. Closing the window or quitting the app does not close the workspace.
_Avoid_: Leaving, switching or exiting a workspace

**Folder**:
A directory inside a workspace.
_Avoid_: Subfolder

**Workspace settings**:
The choices that apply to one workspace and every document in it, such as whether typewriter mode is on. Losing them only brings back the defaults.
_Avoid_: Preferences, options, app settings

**Document**:
A `.md` file in a workspace.
_Avoid_: Note, page

**Last used document**:
The document most recently open in a workspace, read-only ones included. Each workspace has its own.
_Avoid_: Last edited document

**Recent documents**:
The ten documents most recently open in a workspace, read-only ones included, with the last used document first.
_Avoid_: Recent files, history

**Automatic name**:
A name Wordyful gave a document. A new document starts with a temporary name, which the opening words of its text replace once. After that Wordyful does not change the name again.
_Avoid_: Generated name, default name

**Temporary name**:
The automatic name of a document whose text has not given it one yet: `Untitled`, or `Untitled-01` if that is taken.
_Avoid_: Placeholder, draft name

**Chosen name**:
Any name of a document that Wordyful did not give it, such as one the writer entered. Wordyful never changes it, even if it is `Untitled`.
_Avoid_: Custom name, manual name

**Unsupported Markdown**:
Syntax outside the subset Wordyful can edit without changing it. A document that contains any is read-only.

### Saving

**Clean**:
The state of a document whose text in the editor equals what was last loaded or successfully written.
_Avoid_: Saved, synced

**Dirty**:
The state of a document whose text in the editor differs from what was last loaded or successfully written.
_Avoid_: Modified, unsaved

### Writing

**Typewriter mode**:
A way of writing in which the line being typed stays at a fixed height in the window. Only typing moves the text; clicking, moving the caret, selecting, undoing and scrolling leave it where it is.
_Avoid_: Focus mode (dimming the surrounding text, which Wordyful does not do), typewriter scrolling

**Holding the line**:
What typewriter mode does once text is typed or the mode is turned on: it keeps the line with the caret at its height, also while the window is resized. It lets go of the line when the writer clicks, moves the caret or scrolls, until text is typed again.
_Avoid_: Centering, locking, suspended

**Glide**:
A short movement that slows down at the end, in place of a jump. In typewriter mode the text glides to its place and takes the caret with it. The caret also glides on its own when it moves in the text.
_Avoid_: Animation, smooth scrolling

**Style**:
What a block of text is: a paragraph, a heading, a quote, a bullet list, a numbered list or a code block. Styles can be nested, like a heading in a quote. Bold, italic, inline code and links are not styles.
_Avoid_: Block type, format

**Quote**:
The style of text quoted from somewhere else.
_Avoid_: Blockquote

**Numbered list**:
A list whose items have numbers.
_Avoid_: Ordered list

**Horizontal rule**:
A line across the page between two parts of a document.
_Avoid_: Thematic break, divider, separator

**Formatting bar**:
The small bar next to selected text or the caret with the controls for styles, bold, italic, inline code and links. It is only there when the writer asks for it, by selecting text with the pointer or with a shortcut.
_Avoid_: Toolbar, formatting strip, bubble menu

### Window

**Welcome screen**:
What a window without a workspace shows: a way to open one, and the recent workspaces.
_Avoid_: Workspace picker, start screen, home

**Documents screen**:
What a window shows in place of the text when the writer wants to find, open or organize documents: the folders and documents of the workspace, one folder at a time, as a grid of cards or a list.
_Avoid_: Document picker, documents page, file browser, library

**Sidebar**:
The drawer at the left of a window with the recent documents and the actions for the whole workspace. Folders and file operations are on the documents screen.
_Avoid_: Navigator, file browser, file drawer

**Title bar**:
The strip at the top of a window that holds the window's own buttons, those for the sidebar, the documents screen and the workspace settings, the document name and the save status.
_Avoid_: Strip, top bar, toolbar, header

**Stats bar**:
The strip at the bottom of a window that shows one number about the text of the open document, or about the selected part of it: words, characters, characters without spaces, or sentences. It is only there while the pointer is over it, the keyboard focus is in it, or its dropdown is open.
_Avoid_: Strip, status bar, footer, bottom bar, word counter

**Zoomed**:
The state of a window enlarged to fill the screen beside the menu bar and the Dock, for example by double-clicking the title bar.
_Avoid_: Maximized

**Full screen**:
The state of a window that has a screen to itself, without the menu bar and the Dock.
_Avoid_: Maximized, focus mode

**Window placement**:
The size and position of a window, and whether it is zoomed or in full screen. The size and position are those it has when it is neither.
_Avoid_: Window state, geometry, bounds
