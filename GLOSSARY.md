# Wordyful

The language of a local-first desktop editor that shows Markdown as styled prose and keeps ordinary `.md` files as the real documents.

## Language

### Files

**Workspace**:
One directory the user selected, with everything below it.
_Avoid_: Folder (a directory inside a workspace), project, vault, library

**Last used workspace**:
The workspace whose window had focus most recently. Opening a workspace counts as using it.
_Avoid_: Last opened workspace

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

### Window

**Title bar**:
The strip at the top of a window that holds the window's own buttons, the file and settings buttons, the document name and the save status.
_Avoid_: Strip, top bar, toolbar, header

**Zoomed**:
The state of a window enlarged to fill the screen beside the menu bar and the Dock, for example by double-clicking the title bar.
_Avoid_: Maximized

**Full screen**:
The state of a window that has a screen to itself, without the menu bar and the Dock.
_Avoid_: Maximized, focus mode

**Window placement**:
The size and position of a window, and whether it is zoomed or in full screen. The size and position are those it has when it is neither.
_Avoid_: Window state, geometry, bounds
