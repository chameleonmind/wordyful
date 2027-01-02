use crate::blocking;
use crate::error::{io_error, AppError, ErrorCode};
use crate::filesystem_safety::{
    conditional_atomic_replace, path_lock, read_markdown, reconcile_watch_hint, sha256,
    AtomicWriteRequest as SafeWriteRequest, ContentHash, NoFaults, PendingWrite, WatchDecision,
    WriteFaultInjector,
};
use crate::frame;
use crate::metadata::WorkspaceDatabase;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fmt::Display,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::{
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    ipc::{Request, Response},
    AppHandle, Emitter, Manager, State, Window,
};
use tauri_plugin_dialog::{DialogExt, FilePath};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

struct WorkspaceSession {
    root: PathBuf,
    window_label: String,
    watcher: Option<RecommendedWatcher>,
    self_writes: Arc<SelfWrites>,
    database: Arc<WorkspaceDatabase>,
}

/// This window's last save to each document, kept until its watcher next looks at that file.
///
/// The watcher does not report a change to a document whose fresh read shows exactly what
/// this window last saved to it, so a save does not come back as a change from outside. That
/// holds only while the window's text for the file is that save, so the record goes as soon
/// as that may no longer be true: on the watcher's first look, whatever it finds, and when
/// the window is given other content for the file. A later change back to the saved bytes is
/// then reported like any other. Saves from another window of the same folder are that
/// window's own, and are reported here.
#[derive(Default)]
struct SelfWrites(Mutex<HashMap<PathBuf, PendingWrite>>);

impl SelfWrites {
    fn record(&self, write: PendingWrite) {
        self.writes().insert(write.path.clone(), write);
    }

    /// Notes that the window was given content hashing to `hash` for the document at `path`.
    /// Unless that is its last save there, the window may now show it instead, so the save
    /// stops counting as the window's own.
    fn given(&self, path: &Path, hash: ContentHash) {
        let mut writes = self.writes();
        if writes
            .get(path)
            .is_some_and(|write| write.candidate_new_hash != hash)
        {
            writes.remove(path);
        }
    }

    /// Whether the document at `path`, an absolute path as the watcher reports it, holds
    /// this window's last save to it.
    fn holds_own_write(&self, path: &Path) -> bool {
        // Taken out before the read, so the read holds no lock a save waits on. A save that
        // lands meanwhile records its own write again.
        let Some(write) = self.writes().remove(path) else {
            return false;
        };
        matches!(
            reconcile_watch_hint(path, write.expected_old_hash, Some(&write)),
            Ok(WatchDecision::SelfWrite(_))
        )
    }

    fn writes(&self) -> MutexGuard<'_, HashMap<PathBuf, PendingWrite>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The open workspaces of every window. A window has at most one session, which lasts until
/// the window closes or loads its page again.
///
/// Commands run concurrently, so `sessions` is held only to look a session up or change it,
/// never across filesystem work.
#[derive(Default)]
pub struct WorkspaceManager {
    sessions: Mutex<HashMap<String, WorkspaceSession>>,
}

impl WorkspaceManager {
    fn sessions(&self) -> Result<MutexGuard<'_, HashMap<String, WorkspaceSession>>, AppError> {
        self.sessions
            .lock()
            .map_err(|_| AppError::new(ErrorCode::ReadFailed, "Workspace state is unavailable."))
    }

    /// Returns the ID of the window's session for `root`, starting one if it has none.
    ///
    /// Registering the same folder again keeps the session, so commands already running under
    /// its ID stay valid and its watcher keeps reporting.
    pub(crate) fn register(&self, window_label: &str, root: &Path) -> Result<String, AppError> {
        let mut sessions = self.sessions()?;
        if let Some((id, existing)) = sessions
            .iter()
            .find(|(_, session)| session.window_label == window_label)
        {
            if existing.root != root {
                return Err(AppError::new(
                    ErrorCode::InvalidPath,
                    "Open another workspace in a new Wordyful window.",
                ));
            }
            return Ok(id.clone());
        }
        let id = Uuid::new_v4().to_string();
        sessions.insert(
            id.clone(),
            WorkspaceSession {
                root: root.to_path_buf(),
                window_label: window_label.to_owned(),
                watcher: None,
                self_writes: Arc::default(),
                database: Arc::new(WorkspaceDatabase::new(root)),
            },
        );
        Ok(id)
    }

    /// Ends the window's session, stops its watcher and closes its metadata database, because
    /// the window closed or the page that knew the session's ID is gone.
    pub(crate) fn release_window(&self, window_label: &str) {
        let Ok(mut sessions) = self.sessions() else {
            return;
        };
        let released: Vec<_> = sessions
            .extract_if(|_, session| session.window_label == window_label)
            .collect();
        // Stopping a watcher can wait on its thread, so that happens without the lock.
        drop(sessions);
        let databases: Vec<_> = released
            .iter()
            .map(|(_, session)| Arc::clone(&session.database))
            .collect();
        drop(released);
        // Closing a database copies its WAL into it, which must not hold up the main thread.
        // If the app exits first, the WAL stays and is read when the folder is next opened.
        tauri::async_runtime::spawn_blocking(move || drop(databases));
    }

    /// Looks up a session and copies what a command needs out of it.
    fn with_session<T>(
        &self,
        workspace_id: &str,
        read: impl FnOnce(&mut WorkspaceSession) -> T,
    ) -> Result<T, AppError> {
        let mut sessions = self.sessions()?;
        let session = sessions.get_mut(workspace_id).ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidPath,
                "The workspace session is no longer valid.",
            )
        })?;
        Ok(read(session))
    }

    /// The root of the window's workspace, if it has one.
    pub(crate) fn window_root(&self, window_label: &str) -> Option<PathBuf> {
        let sessions = self.sessions().ok()?;
        let session = sessions
            .values()
            .find(|session| session.window_label == window_label)?;
        Some(session.root.clone())
    }

    pub fn root(&self, workspace_id: &str) -> Result<PathBuf, AppError> {
        self.with_session(workspace_id, |session| session.root.clone())
    }

    pub(crate) fn database(&self, workspace_id: &str) -> Result<Arc<WorkspaceDatabase>, AppError> {
        self.with_session(workspace_id, |session| Arc::clone(&session.database))
    }

    /// The session's root, and the record of its window's saves, which every command that
    /// writes a document or gives the window one's content keeps current.
    fn root_and_self_writes(
        &self,
        workspace_id: &str,
    ) -> Result<(PathBuf, Arc<SelfWrites>), AppError> {
        self.with_session(workspace_id, |session| {
            (session.root.clone(), Arc::clone(&session.self_writes))
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDescriptor {
    pub id: String,
    pub display_name: String,
    pub display_path: String,
}

/// Declared in the order a folder lists them: folders before documents.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    Directory,
    Document,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub kind: EntryKind,
    pub name: String,
    pub parent_path: Option<String>,
    /// When a document was last changed, as in `FileSnapshot`. Folders have none, and neither does a
    /// document that could only be listed.
    pub modified_ns: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshot {
    pub entries: Vec<TreeEntry>,
    /// Paths of the items that could not be read, for display only: a name that is not valid
    /// Unicode is approximated. A folder listed here is also in `entries`, without its contents,
    /// if its own name could be read.
    pub skipped: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSnapshot {
    pub path: String,
    /// Follows the JSON in the command's `frame`.
    #[serde(skip)]
    pub bytes: Vec<u8>,
    pub modified_ns: String,
    pub size_bytes: u64,
    pub content_hash: String,
}

/// Describes a save. The bytes to write follow it in the command's `frame`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtomicWriteDto {
    pub workspace_id: String,
    pub path: String,
    pub expected_hash: String,
    pub revision: u64,
}

/// Describes a copy to save. The bytes to write follow it in the command's `frame`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCopyDto {
    pub workspace_id: String,
    pub suggested_name: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSaveResult {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<FileSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_path: Option<String>,
}

/// How long the watcher waits after the last visible change before it reports a burst.
const WATCH_QUIET: Duration = Duration::from_millis(200);
/// The longest a continuous stream of changes can delay a report.
const WATCH_MAX_DELAY: Duration = Duration::from_secs(1);
/// How old a write's temp file must be before opening the workspace removes it.
const STALE_TEMP_AGE: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum WorkspaceEvent {
    RescanRequired,
    RootUnavailable {
        reason: String,
    },
    ContentChanged {
        path: String,
        #[serde(rename = "modifiedNs")]
        modified_ns: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: u64,
    },
}

/// Asks the user for a folder and opens it in the window. Fails with `CANCELLED` if they
/// dismiss the dialog.
///
/// The webview never supplies the folder, so script running in it cannot open one the user
/// did not choose.
#[tauri::command]
pub async fn choose_workspace(
    app: AppHandle,
    window: Window,
    manager: State<'_, WorkspaceManager>,
) -> Result<WorkspaceDescriptor, AppError> {
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Open Workspace");
    let root = blocking(move || {
        let chosen = chosen_path(dialog.blocking_pick_folder())?;
        workspace_root(&chosen)
    })
    .await?;
    open_session(app, &window, &manager, root).await
}

/// Opens a folder from the recent list again. `path` comes from the webview, so it must be
/// exactly a path in that list, which only holds folders the user chose in a dialog.
#[tauri::command]
pub async fn reopen_workspace(
    app: AppHandle,
    window: Window,
    manager: State<'_, WorkspaceManager>,
    path: String,
) -> Result<WorkspaceDescriptor, AppError> {
    let recents = app.clone();
    let root = blocking(move || {
        crate::metadata::require_recent(&recents, &path)?;
        workspace_root(Path::new(&path))
    })
    .await?;
    open_session(app, &window, &manager, root).await
}

/// The canonical path of the folder at `path`, which must be a directory.
fn workspace_root(path: &Path) -> Result<PathBuf, AppError> {
    let failed = |error: io::Error| root_error(error, path, ErrorCode::InvalidPath);
    let root = fs::canonicalize(path).map_err(failed)?;
    if !fs::metadata(&root).map_err(failed)?.is_dir() {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "Choose a folder to open as a workspace.",
        ));
    }
    Ok(root)
}

/// Like `io_error`, for a workspace's root. The messages of `io_error` are about an item in it.
fn root_error(error: io::Error, root: &Path, fallback: ErrorCode) -> AppError {
    let mut error = io_error(error, &root.to_string_lossy(), fallback);
    error.message = match error.code {
        ErrorCode::NotFound => {
            "The workspace was moved, renamed or deleted, or its drive is not connected."
        }
        ErrorCode::PermissionDenied => "Wordyful does not have permission to read the workspace.",
        _ => "The workspace could not be read.",
    }
    .into();
    error
}

/// Starts the window's session for `root`, a canonical path the user chose, now or earlier,
/// and records it as the last used workspace.
async fn open_session(
    app: AppHandle,
    window: &Window,
    manager: &WorkspaceManager,
    root: PathBuf,
) -> Result<WorkspaceDescriptor, AppError> {
    let id = manager.register(window.label(), &root)?;
    // The window may have closed while the folder was chosen or checked. Its sessions were then
    // released before this one existed, and nothing else would release it.
    if app.get_webview_window(window.label()).is_none() {
        manager.release_window(window.label());
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "The window was closed before the workspace opened.",
        ));
    }
    let descriptor = WorkspaceDescriptor {
        id,
        display_name: root
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Workspace")
            .to_owned(),
        display_path: root.to_string_lossy().into_owned(),
    };
    // Best effort: the session is registered, so a failure here must not fail the command.
    let display_name = descriptor.display_name.clone();
    let _ = blocking(move || {
        // First, because the cleanup can take long, and another window may get focus meanwhile.
        let _ = crate::metadata::record_recent(&app, &root, &display_name);
        cleanup_stale_temps(&root, SystemTime::now());
        Ok(())
    })
    .await;
    Ok(descriptor)
}

#[tauri::command]
pub async fn scan_workspace(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
) -> Result<TreeSnapshot, AppError> {
    let root = manager.with_session(&workspace_id, |session| session.root.clone())?;
    blocking(move || scan_tree(&root)).await
}

#[tauri::command]
pub async fn read_document(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<Response, AppError> {
    let (root, self_writes) = manager.root_and_self_writes(&workspace_id)?;
    blocking(move || {
        let absolute = resolve_existing(&root, &path, true)?;
        let snapshot = snapshot(&path, &absolute, &self_writes)?;
        frame::encode(&snapshot, &snapshot.bytes)
    })
    .await
}

#[tauri::command]
pub async fn create_document(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<Response, AppError> {
    if !is_markdown(Path::new(&path)) {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "Documents must use the .md extension.",
        )
        .path(path));
    }
    let (root, self_writes) = manager.root_and_self_writes(&workspace_id)?;
    blocking(move || {
        let (absolute, file) = {
            let _shared = share_namespace();
            let absolute = resolve_destination(&root, &path)?;
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&absolute)
                .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
            (absolute, file)
        };
        file.sync_all()
            .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
        let snapshot = snapshot(&path, &absolute, &self_writes)?;
        frame::encode(&snapshot, &snapshot.bytes)
    })
    .await
}

#[tauri::command]
pub async fn create_directory(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || {
        let _shared = share_namespace();
        let absolute = resolve_destination(&root, &path)?;
        fs::create_dir(&absolute).map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))
    })
    .await
}

#[tauri::command]
pub async fn rename_entry(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    from: String,
    to: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || relocate(&root, &from, &to)).await
}

#[tauri::command]
pub async fn move_entry(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    from: String,
    to: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || relocate(&root, &from, &to)).await
}

#[tauri::command]
pub async fn trash_entry(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || {
        let _exclusive = own_namespace();
        let absolute = resolve_existing(&root, &path, false)?;
        trash::delete(&absolute).map_err(|error| {
            AppError::from_code(ErrorCode::PlatformUnavailable)
                .path(path)
                .detail(error.to_string())
        })
    })
    .await
}

/// Deletes an empty document, without the Trash. Fails with `EXTERNAL_CONFLICT` if it has text.
#[tauri::command]
pub async fn remove_empty_document(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || remove_empty(&root, &path)).await
}

/// Opens a document in the app the system uses for its type.
///
/// The webview names a document in its workspace and has no opener permission of its own, so
/// script running in it cannot open any other file, or a URL.
#[tauri::command]
pub async fn open_in_default_editor(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    let root = manager.root(&workspace_id)?;
    blocking(move || {
        open_document(&root, &path, |document| {
            tauri_plugin_opener::open_path(document, None::<&str>)
        })
    })
    .await
}

#[tauri::command]
pub async fn atomic_write(
    manager: State<'_, WorkspaceManager>,
    request: Request<'_>,
) -> Result<Response, AppError> {
    let (request, bytes) = frame::decode::<AtomicWriteDto>(&request)?;
    let (root, self_writes) = manager.root_and_self_writes(&request.workspace_id)?;
    blocking(move || {
        let snapshot = replace_document(&root, &request, &bytes, &self_writes, &mut NoFaults)?;
        frame::encode(&snapshot, &snapshot.bytes)
    })
    .await
}

/// Asks the user where to save a copy and writes it there. Fails with `CANCELLED` if they
/// dismiss the dialog.
///
/// The webview supplies the bytes and a name to start from, never the destination, so script
/// running in it cannot write a file the user did not choose.
#[tauri::command]
pub async fn save_copy(
    window: Window,
    manager: State<'_, WorkspaceManager>,
    request: Request<'_>,
) -> Result<Response, AppError> {
    let (request, bytes) = frame::decode::<SaveCopyDto>(&request)?;
    let SaveCopyDto {
        workspace_id,
        suggested_name,
    } = request;
    let (root, self_writes) = manager.root_and_self_writes(&workspace_id)?;
    validate_suggested_name(&suggested_name)?;
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Save a copy")
        .set_file_name(suggested_name)
        .add_filter("Markdown", &["md"]);
    blocking(move || {
        let destination = chosen_path(dialog.blocking_save_file())?;
        let saved = write_copy(&root, &self_writes, &destination, &bytes, || {})?;
        let written = saved.snapshot.as_ref();
        frame::encode(&saved, written.map_or(&[], |snapshot| &snapshot.bytes))
    })
    .await
}

#[tauri::command]
pub async fn watch_workspace(
    app: AppHandle,
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
) -> Result<(), AppError> {
    let target = manager.with_session(&workspace_id, |session| {
        session.watcher.is_none().then(|| WatchTarget {
            root: session.root.clone(),
            label: session.window_label.clone(),
            self_writes: Arc::clone(&session.self_writes),
        })
    })?;
    let Some(target) = target else {
        return Ok(());
    };
    // A recursive watch can visit every file in the folder, so it starts outside the lock.
    let event_workspace_id = workspace_id.clone();
    let watcher = blocking(move || start_watcher(app, event_workspace_id, target)).await?;
    // Another call for this workspace may have finished first. Keep its watcher and drop this
    // one once the lock is released.
    let _unused = manager.with_session(&workspace_id, |session| {
        if session.watcher.is_none() {
            session.watcher = Some(watcher);
            None
        } else {
            Some(watcher)
        }
    })?;
    Ok(())
}

/// Orders the commands that change which file sits at a path against everything that relies
/// on that staying put.
///
/// Commands run concurrently. Renames, moves, trashing and removals take the lock exclusively:
/// `fs::rename` silently replaces an existing destination, so a move must not find a name
/// free and then lose it to another command, and a save must not find its file renamed away
/// and something else moved into its place before it replaces it. Saves and creates take it
/// shared: they never replace another entry, so they can run alongside each other. It is
/// held for the check and the change, never while a new file's bytes are written or synced.
static NAMESPACE: RwLock<()> = RwLock::new(());

fn share_namespace() -> RwLockReadGuard<'static, ()> {
    NAMESPACE.read().unwrap_or_else(PoisonError::into_inner)
}

fn own_namespace() -> RwLockWriteGuard<'static, ()> {
    NAMESPACE.write().unwrap_or_else(PoisonError::into_inner)
}

/// Replaces a document's content with `bytes` if it still hashes to `request.expected_hash`.
fn replace_document(
    root: &Path,
    request: &AtomicWriteDto,
    bytes: &[u8],
    self_writes: &SelfWrites,
    injector: &mut impl WriteFaultInjector,
) -> Result<FileSnapshot, AppError> {
    // Held from resolving the path to the replacement, so no move can swap another file in
    // under it. `conditional_atomic_replace` also serializes writes per path and checks the
    // hash again under that lock, so the slower of two saves to one file conflicts.
    let _shared = share_namespace();
    let absolute = resolve_existing(root, &request.path, true)?;
    let current = read_markdown(&absolute).map_err(AppError::from)?;
    if current.hash.to_string() != request.expected_hash {
        return Err(AppError::from_code(ErrorCode::ExternalConflict).path(&request.path));
    }
    let written = conditional_atomic_replace(
        SafeWriteRequest {
            path: &absolute,
            expected_hash: current.hash,
            bytes,
            revision: request.revision,
        },
        injector,
    )
    .map_err(AppError::from)?;
    // Recorded only once the write succeeded. Until then, and if it fails, any change the
    // watcher sees is reported, which the frontend reconciles against its own save.
    self_writes.record(written.write);
    // Built from the write itself, never by reading the path again: once the per-path lock
    // is released another save may replace the file, and this window must not adopt that
    // save's hash as the base of text it never had.
    Ok(FileSnapshot {
        path: request.path.clone(),
        size_bytes: written.snapshot.bytes.len() as u64,
        modified_ns: modified_ns(written.modified),
        content_hash: written.snapshot.hash.to_string(),
        bytes: written.snapshot.bytes,
    })
}

/// Renames or moves an entry within the workspace.
fn relocate(root: &Path, from: &str, to: &str) -> Result<(), AppError> {
    let _exclusive = own_namespace();
    let source = resolve_existing(root, from, false)?;
    let destination = destination_path(root, to)?;
    let respells_source = from != to && is_same_entry(&source, &destination);
    if destination.exists() && !respells_source {
        return Err(AppError::from_code(ErrorCode::AlreadyExists).path(to));
    }
    if destination.starts_with(&source) {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "A folder cannot be moved inside itself.",
        )
        .path(to));
    }
    fs::rename(source, destination).map_err(|error| io_error(error, from, ErrorCode::WriteFailed))
}

/// Deletes the document at `relative` if it is a file of 0 bytes.
fn remove_empty(root: &Path, relative: &str) -> Result<(), AppError> {
    // No window can save text in it between the check and the removal.
    let _exclusive = own_namespace();
    let absolute = resolve_existing(root, relative, true)?;
    let failed = |error: io::Error| io_error(error, relative, ErrorCode::WriteFailed);
    if fs::symlink_metadata(&absolute).map_err(failed)?.len() != 0 {
        return Err(AppError::from_code(ErrorCode::ExternalConflict).path(relative));
    }
    fs::remove_file(&absolute).map_err(failed)
}

/// Whether `destination` is another spelling of `source`, a canonical path, rather than an
/// entry of its own. A case-insensitive volume finds `notes.md` under `Notes.md` too.
///
/// Canonical paths are compared, not file IDs: hard links share an ID, but they are separate
/// entries. A symbolic link is an entry too, although its canonical path is its target's.
fn is_same_entry(source: &Path, destination: &Path) -> bool {
    !destination.is_symlink()
        && fs::canonicalize(destination).is_ok_and(|canonical| canonical == source)
}

/// Passes the document at `relative` to `open`, which hands it to another app.
fn open_document<E: Display>(
    root: &Path,
    relative: &str,
    open: impl FnOnce(&Path) -> Result<(), E>,
) -> Result<(), AppError> {
    let absolute = resolve_existing(root, relative, true)?;
    open(&absolute).map_err(|error| {
        AppError::new(
            ErrorCode::PlatformUnavailable,
            "No other app could open this document.",
        )
        .path(relative)
        .detail(error.to_string())
    })
}

/// Checks the name a save dialog starts with. It comes from the webview, and some platforms'
/// dialogs follow a path given as a name, so it must be a file name alone. The name of any
/// document a window can open passes.
fn validate_suggested_name(name: &str) -> Result<(), AppError> {
    validate_relative(name)?;
    if name.contains('/') {
        return Err(AppError::from_code(ErrorCode::InvalidPath).path(name));
    }
    Ok(())
}

/// The path the user chose in a dialog, or `CANCELLED` if they dismissed it.
fn chosen_path(chosen: Option<FilePath>) -> Result<PathBuf, AppError> {
    chosen
        .ok_or_else(|| AppError::from_code(ErrorCode::Cancelled))?
        .simplified()
        .into_path()
        .map_err(|error| AppError::from_code(ErrorCode::InvalidPath).detail(error.to_string()))
}

/// Writes a new Markdown file at `destination`, an absolute path the user chose in a save
/// dialog, for the window whose saves `self_writes` records. `on_created` runs once the file
/// exists and before its bytes are written; tests use it to stand in for a slow write.
fn write_copy(
    root: &Path,
    self_writes: &SelfWrites,
    destination: &Path,
    bytes: &[u8],
    on_created: impl FnOnce(),
) -> Result<ExternalSaveResult, AppError> {
    let path = destination.to_string_lossy().into_owned();
    if !is_markdown(destination) {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "Copies must use the .md extension.",
        ));
    }
    // A window with the destination's folder open can see the new file as soon as it exists.
    // Both locks are held from before the file appears until its bytes are synced: the path
    // lock makes a save to it wait, then fail its hash check, and the namespace lock keeps it
    // from being renamed to a name whose saves that path lock would not stop. Either way the
    // copy cannot be replaced mid-write. Lock order: namespace, then path.
    //
    // Writing a temp file and moving it into place without replacing would avoid holding the
    // namespace, but FAT and exFAT drives, a likely place for a rescued copy, support neither
    // an exclusive rename nor hard links.
    let _namespace = share_namespace();
    let path_lock = path_lock(destination);
    let _path_guard = path_lock.lock().unwrap_or_else(PoisonError::into_inner);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
    on_created();
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
    let modified = file
        .metadata()
        .map(|metadata| metadata_modified_ns(&metadata))
        .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
    let canonical_parent = destination
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok());
    if canonical_parent
        .as_ref()
        .is_some_and(|parent| parent.starts_with(root))
    {
        let canonical = fs::canonicalize(destination)
            .map_err(|error| io_error(error, &path, ErrorCode::WriteFailed))?;
        let relative = canonical.strip_prefix(root).map_err(|_| {
            AppError::new(ErrorCode::InvalidPath, "The copy is outside the workspace.")
        })?;
        let path = transport_path(relative)?;
        // The window goes on to edit the copy.
        let hash = sha256(bytes);
        self_writes.given(&canonical, hash);
        // Built from this write, like a save's result, never by reading the path again.
        return Ok(ExternalSaveResult {
            kind: "workspace".into(),
            snapshot: Some(FileSnapshot {
                path,
                bytes: bytes.to_vec(),
                modified_ns: modified,
                size_bytes: bytes.len() as u64,
                content_hash: hash.to_string(),
            }),
            display_path: None,
        });
    }
    Ok(ExternalSaveResult {
        kind: "external".into(),
        snapshot: None,
        display_path: Some(path),
    })
}

/// What a workspace's watcher needs from its session.
struct WatchTarget {
    root: PathBuf,
    /// The window its events go to.
    label: String,
    self_writes: Arc<SelfWrites>,
}

/// Starts a recursive watch of the target's root and the thread that turns its events into
/// `workspace-event`s for the target's window.
fn start_watcher(
    app: AppHandle,
    workspace_id: String,
    target: WatchTarget,
) -> Result<RecommendedWatcher, AppError> {
    let WatchTarget {
        root,
        label,
        self_writes,
    } = target;
    let event_root = root.clone();
    let (sender, receiver) = mpsc::channel::<notify::Result<notify::Event>>();
    // The coalescer thread ends on its own once the watcher, and with it `sender`, is dropped.
    thread::Builder::new()
        .name("wordyful-watcher".into())
        .spawn(move || {
            let mut emit = |event: WorkspaceEvent, detail: Option<String>| {
                let mut payload = serde_json::json!({
                    "workspaceId": workspace_id,
                    "event": event,
                });
                if let Some(detail) = detail {
                    payload["detail"] = detail.into();
                }
                let _ = app.emit_to(&label, "workspace-event", payload);
            };
            coalesce_watch_events(
                &event_root,
                &receiver,
                &self_writes,
                WATCH_QUIET,
                WATCH_MAX_DELAY,
                &mut emit,
            );
        })
        .map_err(|error| {
            AppError::new(
                ErrorCode::PlatformUnavailable,
                "The workspace could not be watched.",
            )
            .detail(error.to_string())
        })?;
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let _ = sender.send(result);
    })
    .map_err(|error| {
        AppError::new(
            ErrorCode::PlatformUnavailable,
            "The workspace could not be watched.",
        )
        .detail(error.to_string())
    })?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|error| {
            AppError::new(
                ErrorCode::PlatformUnavailable,
                "The workspace could not be watched.",
            )
            .detail(error.to_string())
        })?;
    Ok(watcher)
}

/// The changes seen during one burst of watcher events.
#[derive(Default)]
struct WatchBatch {
    rescan: bool,
    /// Changed Markdown files, by transport path. Repeated events for a file collapse into one.
    markdown: BTreeMap<String, PathBuf>,
}

impl WatchBatch {
    /// Records one watcher event. Returns true when it touched something Wordyful shows.
    /// Wordyful's own metadata, temp files, hidden files and plain reads do not count.
    fn record(&mut self, root: &Path, event: &notify::Event) -> bool {
        if matches!(event.kind, EventKind::Access(_)) {
            return false;
        }
        // Overflow and path-less events are ambiguous: anything may have changed.
        let mut relevant = event.need_rescan() || event.paths.is_empty();
        for changed in &event.paths {
            let Ok(relative) = changed.strip_prefix(root) else {
                relevant = true;
                continue;
            };
            if ignored_path(relative) {
                continue;
            }
            relevant = true;
            if is_markdown(relative) {
                if let Ok(path) = transport_path(relative) {
                    self.markdown.insert(path, changed.clone());
                }
            }
        }
        self.rescan |= relevant;
        relevant
    }

    /// Emits one content event per changed Markdown file, then one rescan, and empties the batch.
    /// A file that holds this window's own last save to it gets no content event.
    fn flush(
        &mut self,
        self_writes: &SelfWrites,
        emit: &mut impl FnMut(WorkspaceEvent, Option<String>),
    ) {
        for (path, absolute) in std::mem::take(&mut self.markdown) {
            if self_writes.holds_own_write(&absolute) {
                continue;
            }
            let (modified_ns, size_bytes) = fs::metadata(&absolute)
                .map(|metadata| (metadata_modified_ns(&metadata), metadata.len()))
                .unwrap_or_else(|_| ("0".into(), 0));
            emit(
                WorkspaceEvent::ContentChanged {
                    path,
                    modified_ns,
                    size_bytes,
                },
                None,
            );
        }
        if std::mem::take(&mut self.rescan) {
            emit(WorkspaceEvent::RescanRequired, None);
        }
    }
}

/// Turns raw watcher results into workspace events. Only visible changes count, and a burst
/// of them is reported once: after `quiet` passes with no further visible change, or
/// `max_delay` after the burst began, whichever comes first. Returns once the watcher is dropped.
fn coalesce_watch_events(
    root: &Path,
    receiver: &mpsc::Receiver<notify::Result<notify::Event>>,
    self_writes: &SelfWrites,
    quiet: Duration,
    max_delay: Duration,
    emit: &mut impl FnMut(WorkspaceEvent, Option<String>),
) {
    let mut batch = WatchBatch::default();
    // When the pending burst began, and when it last saw a visible change.
    let mut pending: Option<(Instant, Instant)> = None;
    loop {
        let received = match pending {
            None => receiver.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some((first, last)) => {
                let due = (last + quiet).min(first + max_delay);
                let remaining = due.saturating_duration_since(Instant::now());
                // Checked before receiving, so a steady stream cannot hold the report back.
                if remaining.is_zero() {
                    Err(RecvTimeoutError::Timeout)
                } else {
                    receiver.recv_timeout(remaining)
                }
            }
        };
        match received {
            Ok(Ok(event)) => {
                if batch.record(root, &event) {
                    let now = Instant::now();
                    pending = Some((pending.map_or(now, |(first, _)| first), now));
                }
            }
            Ok(Err(error)) => {
                batch.flush(self_writes, emit);
                pending = None;
                emit(
                    WorkspaceEvent::RootUnavailable {
                        reason: "watcher-error".into(),
                    },
                    Some(error.to_string()),
                );
            }
            Err(RecvTimeoutError::Timeout) => {
                batch.flush(self_writes, emit);
                pending = None;
            }
            Err(RecvTimeoutError::Disconnected) => {
                batch.flush(self_writes, emit);
                return;
            }
        }
    }
}

/// Scans the workspace. Items that cannot be read are reported in the snapshot, and only a
/// root that cannot be listed fails the scan.
fn scan_tree(root: &Path) -> Result<TreeSnapshot, AppError> {
    let mut tree = TreeSnapshot {
        entries: Vec::new(),
        skipped: Vec::new(),
    };
    scan_directory(root, root, &mut tree)
        .map_err(|error| root_error(error, root, ErrorCode::ReadFailed))?;
    tree.entries.sort_by(|left, right| {
        left.parent_path
            .cmp(&right.parent_path)
            .then_with(|| left.kind.cmp(&right.kind))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
    tree.skipped.sort();
    Ok(tree)
}

/// Adds everything below `directory` to `tree`. Fails only if `directory` itself cannot be
/// listed, and then adds nothing.
fn scan_directory(root: &Path, directory: &Path, tree: &mut TreeSnapshot) -> io::Result<()> {
    let children = fs::read_dir(directory)?.collect::<io::Result<Vec<_>>>()?;
    for child in children {
        let name = child.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let absolute = child.path();
        let relative = absolute.strip_prefix(root).unwrap_or(&absolute);
        let file_type = match child.file_type() {
            Ok(file_type) => file_type,
            // Deleted since its folder was listed.
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => {
                tree.skipped.push(display_path(relative));
                continue;
            }
        };
        let is_directory = file_type.is_dir();
        if !is_directory && !(file_type.is_file() && is_markdown(&absolute)) {
            continue;
        }
        let modified_ns = if is_directory {
            None
        } else {
            match child.metadata() {
                Ok(metadata) => Some(metadata_modified_ns(&metadata)),
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => None,
            }
        };
        let Ok(path) = transport_path(relative) else {
            tree.skipped.push(display_path(relative));
            continue;
        };
        tree.entries.push(TreeEntry {
            parent_path: path.rsplit_once('/').map(|(parent, _)| parent.to_owned()),
            kind: if is_directory {
                EntryKind::Directory
            } else {
                EntryKind::Document
            },
            name,
            path,
            modified_ns,
        });
        if is_directory {
            match scan_directory(root, &absolute, tree) {
                Ok(()) => {}
                // Deleted since its folder was listed, so its own entry goes too.
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    tree.entries.pop();
                }
                Err(_) => tree.skipped.push(display_path(relative)),
            }
        }
    }
    Ok(())
}

/// Removes temp files that interrupted writes left behind. A temp file younger than
/// `STALE_TEMP_AGE` may belong to a write still in progress, in another window of the same
/// folder, so it stays until a later open.
fn cleanup_stale_temps(directory: &Path, now: SystemTime) {
    let Ok(children) = fs::read_dir(directory) else {
        return;
    };
    for child in children.flatten() {
        let Ok(file_type) = child.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = child.file_name();
        let name = name.to_string_lossy();
        if file_type.is_file() && name.starts_with(".wordyful-write-") && name.ends_with(".tmp") {
            let stale = child
                .metadata()
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= STALE_TEMP_AGE);
            if stale {
                let _ = fs::remove_file(child.path());
            }
        } else if file_type.is_dir() && !name.starts_with('.') {
            cleanup_stale_temps(&child.path(), now);
        }
    }
}

fn validate_relative(path: &str) -> Result<Vec<String>, AppError> {
    let candidate = Path::new(path);
    if path.is_empty() || candidate.is_absolute() || path.contains('\\') || path.contains('\0') {
        return Err(AppError::from_code(ErrorCode::InvalidPath).path(path));
    }
    let mut parts = Vec::new();
    for component in candidate.components() {
        let Component::Normal(value) = component else {
            return Err(AppError::from_code(ErrorCode::InvalidPath).path(path));
        };
        let value = value
            .to_str()
            .ok_or_else(|| AppError::from_code(ErrorCode::InvalidPath).path(path))?;
        if value.is_empty()
            || value == "."
            || value == ".."
            || value.chars().any(char::is_control)
            || value == ".wordyful"
        {
            return Err(AppError::from_code(ErrorCode::InvalidPath).path(path));
        }
        parts.push(value.to_owned());
    }
    if parts.is_empty() {
        return Err(AppError::from_code(ErrorCode::InvalidPath).path(path));
    }
    Ok(parts)
}

fn resolve_existing(
    root: &Path,
    relative: &str,
    require_document: bool,
) -> Result<PathBuf, AppError> {
    let parts = validate_relative(relative)?;
    let mut current = root.to_path_buf();
    for part in parts {
        current.push(part);
        let metadata = fs::symlink_metadata(&current)
            .map_err(|error| io_error(error, relative, ErrorCode::InvalidPath))?;
        if metadata.file_type().is_symlink() {
            return Err(
                AppError::new(ErrorCode::InvalidPath, "Symbolic links cannot be opened.")
                    .path(relative),
            );
        }
    }
    let canonical = fs::canonicalize(&current)
        .map_err(|error| io_error(error, relative, ErrorCode::InvalidPath))?;
    if !canonical.starts_with(root) {
        return Err(AppError::from_code(ErrorCode::InvalidPath).path(relative));
    }
    if require_document && (!canonical.is_file() || !is_markdown(&canonical)) {
        return Err(
            AppError::new(ErrorCode::InvalidPath, "Choose a Markdown document.").path(relative),
        );
    }
    Ok(canonical)
}

/// The path for a new entry, which must not exist yet.
fn resolve_destination(root: &Path, relative: &str) -> Result<PathBuf, AppError> {
    let destination = destination_path(root, relative)?;
    if destination.exists() {
        return Err(AppError::from_code(ErrorCode::AlreadyExists).path(relative));
    }
    Ok(destination)
}

/// The path an entry would get at `relative`, whether or not something is already there.
fn destination_path(root: &Path, relative: &str) -> Result<PathBuf, AppError> {
    let parts = validate_relative(relative)?;
    // The scan and the watcher skip dot-prefixed entries, so anything placed at such a path
    // would exist on disk but never appear in the window.
    if parts.iter().any(|part| part.starts_with('.')) {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "Names cannot start with a dot, because Wordyful hides those items.",
        )
        .path(relative));
    }
    let final_name: String = parts
        .last()
        .expect("validated path has a final component")
        .nfc()
        .collect();
    validate_portable_name(&final_name, relative)?;
    let parent_relative = parts[..parts.len() - 1].join("/");
    let parent = if parent_relative.is_empty() {
        root.to_path_buf()
    } else {
        resolve_existing(root, &parent_relative, false)?
    };
    if !parent.is_dir() {
        return Err(AppError::new(
            ErrorCode::NotFound,
            "The destination folder no longer exists.",
        )
        .path(relative));
    }
    Ok(parent.join(final_name))
}

fn validate_portable_name(name: &str, path: &str) -> Result<(), AppError> {
    let normalized: String = name.nfc().collect();
    let stem = normalized
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    let reserved = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if normalized.ends_with([' ', '.'])
        || normalized
            .chars()
            .any(|character| character.is_control() || "/\\:*?\"<>|".contains(character))
        || reserved.contains(&stem.as_str())
    {
        return Err(AppError::new(
            ErrorCode::InvalidPath,
            "Choose a portable file or folder name.",
        )
        .path(path));
    }
    Ok(())
}

/// Reads a document to give its content to the window whose saves `self_writes` records.
fn snapshot(
    relative: &str,
    absolute: &Path,
    self_writes: &SelfWrites,
) -> Result<FileSnapshot, AppError> {
    let safe = read_markdown(absolute).map_err(AppError::from)?;
    self_writes.given(absolute, safe.hash);
    let metadata =
        fs::metadata(absolute).map_err(|error| io_error(error, relative, ErrorCode::ReadFailed))?;
    Ok(FileSnapshot {
        path: relative.into(),
        bytes: safe.bytes,
        modified_ns: metadata_modified_ns(&metadata),
        size_bytes: metadata.len(),
        content_hash: safe.hash.to_string(),
    })
}

/// Nanoseconds since the Unix epoch, negative before it.
fn modified_ns(modified: SystemTime) -> String {
    match modified.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_nanos().to_string(),
        Err(before) => format!("-{}", before.duration().as_nanos()),
    }
}

/// A file's modification time as `modified_ns`, or "0" where the platform has none.
fn metadata_modified_ns(metadata: &fs::Metadata) -> String {
    metadata
        .modified()
        .map(modified_ns)
        .unwrap_or_else(|_| "0".into())
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
}

/// Whether a path is hidden from the writer: it or a folder it is in starts with a dot, as
/// `.wordyful` does.
fn ignored_path(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str().to_string_lossy().starts_with('.'))
}

fn transport_path(path: &Path) -> Result<String, AppError> {
    let parts: Result<Vec<_>, _> = path
        .components()
        .map(|component| match component {
            Component::Normal(value) => value.to_str().map(ToOwned::to_owned).ok_or_else(|| {
                AppError::new(
                    ErrorCode::InvalidPath,
                    "A filename could not be represented safely.",
                )
            }),
            _ => Err(AppError::from_code(ErrorCode::InvalidPath)),
        })
        .collect();
    Ok(parts?.join("/"))
}

/// A relative path to show to the user, even if it is not valid Unicode.
fn display_path(path: &Path) -> String {
    path.components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_paths_reject_traversal_controls_and_metadata_directory() {
        for path in [
            "",
            "/tmp/outside.md",
            "../outside.md",
            "A/../outside.md",
            ".wordyful/workspace.db",
            "bad\0name.md",
        ] {
            assert!(validate_relative(path).is_err(), "{path} must be rejected");
        }
        assert_eq!(
            validate_relative("Parts/Chapter.md").unwrap(),
            ["Parts", "Chapter.md"]
        );
    }

    #[test]
    fn destinations_are_exclusive_portable_and_nfc_normalized() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("Parts")).unwrap();
        let canonical_root = fs::canonicalize(root.path()).unwrap();
        let decomposed = "Parts/Cafe\u{301}.md";
        let destination = resolve_destination(&canonical_root, decomposed).unwrap();
        assert_eq!(destination.file_name().unwrap(), "Café.md");
        assert!(resolve_destination(&canonical_root, "CON.md").is_err());
        assert!(resolve_destination(&canonical_root, "bad:name.md").is_err());
        fs::write(root.path().join("exists.md"), b"").unwrap();
        assert_eq!(
            resolve_destination(&canonical_root, "exists.md")
                .unwrap_err()
                .code,
            ErrorCode::AlreadyExists
        );
    }

    #[test]
    fn destinations_reject_names_the_scan_hides() {
        let root = tempfile::tempdir().unwrap();
        let canonical_root = fs::canonicalize(root.path()).unwrap();
        fs::create_dir(canonical_root.join("Parts")).unwrap();
        fs::create_dir(canonical_root.join(".hidden")).unwrap();
        fs::write(canonical_root.join("Draft.md"), b"draft").unwrap();
        for path in [
            ".ideas",
            ".ideas.md",
            ".md",
            "Parts/.ideas.md",
            ".hidden/Draft.md",
        ] {
            let error = resolve_destination(&canonical_root, path).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidPath, "{path}");
            assert!(error.message.contains("start with a dot"), "{path}");

            let error = relocate(&canonical_root, "Draft.md", path).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidPath, "{path}");
        }
        assert_eq!(fs::read(canonical_root.join("Draft.md")).unwrap(), b"draft");
        assert!(resolve_destination(&canonical_root, "Parts/v1.2 ideas.md").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn existing_resolution_rejects_a_symlinked_parent() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), b"secret").unwrap();
        symlink(outside.path(), root.path().join("linked")).unwrap();
        assert_eq!(
            resolve_existing(root.path(), "linked/secret.md", true)
                .unwrap_err()
                .code,
            ErrorCode::InvalidPath
        );
    }

    #[test]
    fn only_a_document_in_the_workspace_opens_in_another_app() {
        let directory = tempfile::tempdir().unwrap();
        let parent = fs::canonicalize(directory.path()).unwrap();
        let root = parent.join("Workspace");
        fs::create_dir_all(root.join("Parts/Folder.md")).unwrap();
        fs::create_dir(root.join(".wordyful")).unwrap();
        for file in [
            "Workspace/Parts/One.md",
            "Workspace/Parts/script.sh",
            "Workspace/.wordyful/Hidden.md",
            "Outside.md",
        ] {
            fs::write(parent.join(file), b"text").unwrap();
        }

        let mut opened = None;
        open_document(&root, "Parts/One.md", |document| {
            opened = Some(document.to_path_buf());
            Ok::<_, io::Error>(())
        })
        .unwrap();
        assert_eq!(opened, Some(root.join("Parts/One.md")));

        let outside = parent.join("Outside.md");
        for (path, code) in [
            ("Parts/Missing.md", ErrorCode::NotFound),
            ("Parts/script.sh", ErrorCode::InvalidPath),
            ("Parts/Folder.md", ErrorCode::InvalidPath),
            ("Parts", ErrorCode::InvalidPath),
            (".wordyful/Hidden.md", ErrorCode::InvalidPath),
            ("../Outside.md", ErrorCode::InvalidPath),
            (outside.to_str().unwrap(), ErrorCode::InvalidPath),
            ("https://example.com/a.md", ErrorCode::NotFound),
        ] {
            let error = open_document(&root, path, |document| -> Result<(), io::Error> {
                panic!("opened {}", document.display())
            })
            .unwrap_err();
            assert_eq!(error.code, code, "{path}");
        }
    }

    #[test]
    fn a_document_no_app_opens_is_reported_as_such() {
        let directory = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::write(root.join("Draft.md"), b"draft").unwrap();

        let error = open_document(&root, "Draft.md", |_| Err("no application")).unwrap_err();

        assert_eq!(error.code, ErrorCode::PlatformUnavailable);
        assert_eq!(error.path.as_deref(), Some("Draft.md"));
        assert_eq!(error.detail.as_deref(), Some("no application"));
    }

    #[test]
    fn scanning_keeps_markdown_and_empty_folders_only() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("Empty")).unwrap();
        fs::create_dir(root.path().join(".hidden")).unwrap();
        fs::create_dir(root.path().join(".wordyful")).unwrap();
        fs::write(root.path().join("Draft.MD"), b"draft").unwrap();
        fs::write(root.path().join("notes.txt"), b"notes").unwrap();
        fs::write(root.path().join(".hidden.md"), b"hidden").unwrap();
        let tree = scan_tree(root.path()).unwrap();
        assert!(tree.skipped.is_empty());
        let paths: Vec<_> = tree.entries.into_iter().map(|entry| entry.path).collect();
        assert!(paths.contains(&"Empty".into()));
        assert!(paths.contains(&"Draft.MD".into()));
        assert!(!paths.iter().any(|path| path.contains("hidden")
            || path.contains("wordyful")
            || path.ends_with(".txt")));
    }

    #[test]
    fn scanning_tells_when_documents_were_last_changed() {
        let directory = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        fs::create_dir(root.join("Part")).unwrap();
        let document = fs::File::create(root.join("Part/Draft.md")).unwrap();
        document
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
            .unwrap();

        let entries = scan_tree(&root).unwrap().entries;
        let changed: Vec<_> = entries
            .iter()
            .map(|entry| (entry.path.as_str(), entry.modified_ns.as_deref()))
            .collect();
        assert_eq!(
            changed,
            [
                ("Part", None),
                ("Part/Draft.md", Some("1700000000000000000"))
            ]
        );
    }

    #[test]
    fn scanning_lists_folders_before_documents() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("Parts/Zoo")).unwrap();
        fs::create_dir(root.path().join("archive")).unwrap();
        for path in ["beta.md", "Alpha.md", "Parts/Attic.md"] {
            fs::write(root.path().join(path), b"text").unwrap();
        }

        let tree = scan_tree(root.path()).unwrap();

        let entries: Vec<_> = tree
            .entries
            .iter()
            .map(|entry| (&*entry.path, entry.kind))
            .collect();
        assert_eq!(
            entries,
            [
                ("archive", EntryKind::Directory),
                ("Parts", EntryKind::Directory),
                ("Alpha.md", EntryKind::Document),
                ("beta.md", EntryKind::Document),
                ("Parts/Zoo", EntryKind::Directory),
                ("Parts/Attic.md", EntryKind::Document),
            ]
        );
    }

    #[test]
    fn entry_kinds_serialize_as_the_frontend_expects() {
        assert_eq!(
            serde_json::to_value([EntryKind::Directory, EntryKind::Document]).unwrap(),
            serde_json::json!(["directory", "document"])
        );
    }

    /// Takes away all access to a folder until dropped, so that its parent can be removed.
    #[cfg(unix)]
    struct Unreadable(PathBuf);

    #[cfg(unix)]
    impl Unreadable {
        fn new(path: PathBuf) -> Self {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
            Self(path)
        }
    }

    #[cfg(unix)]
    impl Drop for Unreadable {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
    }

    #[cfg(unix)]
    #[test]
    fn scanning_reports_an_unreadable_folder_and_keeps_the_rest() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("Parts/Locked")).unwrap();
        fs::write(root.path().join("Parts/Locked/Secret.md"), b"secret").unwrap();
        fs::write(root.path().join("Parts/Open.md"), b"open").unwrap();
        fs::write(root.path().join("Zebra.md"), b"zebra").unwrap();
        let locked = Unreadable::new(root.path().join("Parts/Locked"));
        if fs::read_dir(&locked.0).is_ok() {
            eprintln!("skipped: this user can read every folder");
            return;
        }

        let tree = scan_tree(root.path()).unwrap();

        let mut paths: Vec<_> = tree.entries.iter().map(|entry| &*entry.path).collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            ["Parts", "Parts/Locked", "Parts/Open.md", "Zebra.md"]
        );
        assert_eq!(tree.skipped, ["Parts/Locked"]);
    }

    #[cfg(unix)]
    #[test]
    fn scanning_fails_when_the_root_is_unreadable() {
        let root = tempfile::tempdir().unwrap();
        let locked = Unreadable::new(root.path().to_path_buf());
        if fs::read_dir(&locked.0).is_ok() {
            eprintln!("skipped: this user can read every folder");
            return;
        }
        assert_eq!(
            scan_tree(root.path()).unwrap_err().code,
            ErrorCode::PermissionDenied
        );
    }

    #[test]
    fn a_failed_scan_is_a_read_failure() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("Draft.md");
        fs::write(&file, b"draft").unwrap();
        // Listing a file fails with an error that has no code of its own.
        assert_eq!(scan_tree(&file).unwrap_err().code, ErrorCode::ReadFailed);
    }

    #[test]
    fn an_unavailable_session_lock_is_not_a_write_failure() {
        let manager = WorkspaceManager::default();
        thread::scope(|scope| {
            let holder = scope.spawn(|| {
                let _sessions = manager.sessions.lock().unwrap();
                panic!("poison the session lock");
            });
            assert!(holder.join().is_err());
        });
        assert_eq!(manager.root("any").unwrap_err().code, ErrorCode::ReadFailed);
    }

    // macOS volumes refuse such names, so only Linux can create one.
    #[cfg(target_os = "linux")]
    #[test]
    fn scanning_reports_names_that_are_not_unicode() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join(OsStr::from_bytes(b"bad\xff.md")), b"").unwrap();
        fs::write(root.path().join(OsStr::from_bytes(b"bad\xff.txt")), b"").unwrap();
        fs::write(root.path().join("Draft.md"), b"draft").unwrap();

        let tree = scan_tree(root.path()).unwrap();

        assert_eq!(tree.entries.len(), 1);
        assert_eq!(tree.entries[0].path, "Draft.md");
        assert_eq!(tree.skipped, ["bad\u{fffd}.md"]);
    }

    fn names_in(directory: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_rename_can_change_only_the_case_of_a_name() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::create_dir(root.join("parts")).unwrap();
        fs::write(root.join("parts/notes.md"), b"notes").unwrap();
        if !root.join("PARTS").exists() {
            eprintln!("skipped: the volume is case-sensitive");
            return;
        }

        relocate(&root, "parts/notes.md", "parts/Notes.md").unwrap();
        relocate(&root, "parts", "Parts").unwrap();

        assert_eq!(names_in(&root), ["Parts"]);
        assert_eq!(names_in(&root.join("Parts")), ["Notes.md"]);
        assert_eq!(fs::read(root.join("Parts/Notes.md")).unwrap(), b"notes");

        // Another entry that differs only by case is still a collision.
        fs::write(root.join("Other.md"), b"other").unwrap();
        for (from, to) in [
            ("Parts/Notes.md", "other.md"),
            ("Other.md", "parts"),
            ("Other.md", "Other.md"),
        ] {
            let error = relocate(&root, from, to).unwrap_err();
            assert_eq!(error.code, ErrorCode::AlreadyExists, "{from} to {to}");
        }
        assert_eq!(
            relocate(&root, "Parts", "parts/Parts").unwrap_err().code,
            ErrorCode::InvalidPath
        );
        assert_eq!(names_in(&root), ["Other.md", "Parts"]);
        assert_eq!(fs::read(root.join("Other.md")).unwrap(), b"other");
    }

    #[cfg(unix)]
    #[test]
    fn a_rename_cannot_replace_a_link_to_the_same_file() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("notes.md"), b"notes").unwrap();
        fs::hard_link(root.join("notes.md"), root.join("hard.md")).unwrap();
        symlink(root.join("notes.md"), root.join("soft.md")).unwrap();

        for to in ["hard.md", "soft.md"] {
            let error = relocate(&root, "notes.md", to).unwrap_err();
            assert_eq!(error.code, ErrorCode::AlreadyExists, "{to}");
        }
        assert_eq!(names_in(&root), ["hard.md", "notes.md", "soft.md"]);
        assert!(root.join("soft.md").is_symlink());
    }

    #[test]
    fn concurrent_moves_to_one_destination_never_overwrite() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let movers: Vec<_> = (0..16)
            .map(|index| {
                fs::write(root.join(format!("{index}.md")), index.to_string()).unwrap();
                let root = root.clone();
                thread::spawn(move || relocate(&root, &format!("{index}.md"), "Taken.md"))
            })
            .collect();
        let results: Vec<_> = movers
            .into_iter()
            .map(|mover| mover.join().unwrap())
            .collect();

        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert!(results
            .iter()
            .filter_map(|result| result.as_ref().err())
            .all(|error| error.code == ErrorCode::AlreadyExists));
        let documents = fs::read_dir(&root).unwrap().count();
        assert_eq!(
            documents, 16,
            "every file survives, one of them as Taken.md"
        );
    }

    #[test]
    fn a_move_cannot_swap_a_file_under_a_save_in_progress() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("A.md"), b"old A").unwrap();
        fs::write(root.join("C.md"), b"C").unwrap();
        let request = AtomicWriteDto {
            workspace_id: "workspace".into(),
            path: "A.md".into(),
            expected_hash: crate::filesystem_safety::sha256(b"old A").to_string(),
            revision: 1,
        };
        let mut mover = None;
        // Once the save has made its final check, another window moves A away and C into its
        // place, and gets time to finish unless something holds it back.
        let mut injector = |checkpoint| {
            if checkpoint == crate::filesystem_safety::WriteCheckpoint::AfterFinalValidation {
                let root = root.clone();
                mover = Some(thread::spawn(move || {
                    relocate(&root, "A.md", "B.md")?;
                    relocate(&root, "C.md", "A.md")
                }));
                thread::sleep(Duration::from_millis(200));
            }
            Ok(())
        };

        replace_document(
            &root,
            &request,
            b"saved A",
            &SelfWrites::default(),
            &mut injector,
        )
        .unwrap();
        mover.unwrap().join().unwrap().unwrap();

        assert_eq!(fs::read(root.join("B.md")).unwrap(), b"saved A");
        assert_eq!(fs::read(root.join("A.md")).unwrap(), b"C", "C must survive");
    }

    #[test]
    fn a_save_reports_its_own_write_even_if_another_lands_right_after() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("A.md"), b"base").unwrap();
        let request = AtomicWriteDto {
            workspace_id: "workspace".into(),
            path: "A.md".into(),
            expected_hash: crate::filesystem_safety::sha256(b"base").to_string(),
            revision: 1,
        };
        // Once the write is in place, another window's save replaces the file.
        let mut injector = |checkpoint| {
            if checkpoint == crate::filesystem_safety::WriteCheckpoint::AfterDirectorySync {
                fs::write(root.join("other.tmp"), b"other window").unwrap();
                fs::rename(root.join("other.tmp"), root.join("A.md")).unwrap();
            }
            Ok(())
        };

        let saved = replace_document(
            &root,
            &request,
            b"this window",
            &SelfWrites::default(),
            &mut injector,
        )
        .unwrap();

        assert_eq!(saved.bytes, b"this window");
        assert_eq!(
            saved.content_hash,
            crate::filesystem_safety::sha256(b"this window").to_string()
        );
        assert_eq!(saved.size_bytes, 11);
    }

    /// A temporary name is only that of the file it was given to if the time still fits.
    #[test]
    fn a_saved_document_keeps_the_modification_time_the_save_reported() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Untitled.md"), b"").unwrap();
        let self_writes = SelfWrites::default();

        let saved = save(&root, &self_writes, "Untitled.md", b"", b"text").unwrap();
        relocate(&root, "Untitled.md", "Draft.md").unwrap();

        let read = snapshot("Draft.md", &root.join("Draft.md"), &self_writes).unwrap();
        assert_eq!(read.modified_ns, saved.modified_ns);
        assert_eq!(read.content_hash, saved.content_hash);
    }

    #[test]
    fn only_an_empty_document_is_removed_without_the_trash() {
        let directory = tempfile::tempdir().unwrap();
        let parent = fs::canonicalize(directory.path()).unwrap();
        let root = parent.join("Workspace");
        fs::create_dir_all(root.join("Folder.md")).unwrap();
        fs::create_dir(root.join("Part")).unwrap();
        for (file, text) in [
            ("Workspace/Untitled.md", ""),
            ("Workspace/Part/Untitled.md", ""),
            ("Workspace/Draft.md", "text"),
            ("Workspace/empty.txt", ""),
            ("Outside.md", ""),
        ] {
            fs::write(parent.join(file), text).unwrap();
        }

        remove_empty(&root, "Part/Untitled.md").unwrap();
        assert!(!root.join("Part/Untitled.md").exists());

        for (path, code) in [
            ("Part/Untitled.md", ErrorCode::NotFound),
            ("Draft.md", ErrorCode::ExternalConflict),
            ("empty.txt", ErrorCode::InvalidPath),
            ("Folder.md", ErrorCode::InvalidPath),
            ("../Outside.md", ErrorCode::InvalidPath),
        ] {
            assert_eq!(remove_empty(&root, path).unwrap_err().code, code, "{path}");
        }
        for path in ["Untitled.md", "Draft.md", "empty.txt", "Folder.md"] {
            assert!(root.join(path).exists(), "{path}");
        }
        assert!(parent.join("Outside.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symbolic_link_to_an_empty_document_is_not_removed() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Empty.md"), b"").unwrap();
        std::os::unix::fs::symlink(root.join("Empty.md"), root.join("Untitled.md")).unwrap();

        let error = remove_empty(&root, "Untitled.md").unwrap_err();

        assert_eq!(error.code, ErrorCode::InvalidPath);
        assert!(root.join("Untitled.md").is_symlink());
        assert!(root.join("Empty.md").exists());
    }

    #[test]
    fn a_save_cannot_replace_a_copy_while_it_is_written() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let destination = root.join("Copy.md");
        let mut saver = None;
        // While the copy is still empty, another window opens it and saves over it, and gets
        // time to finish unless something holds it back.
        let on_created = || {
            let root = root.clone();
            saver = Some(thread::spawn(move || {
                let request = AtomicWriteDto {
                    workspace_id: "workspace".into(),
                    path: "Copy.md".into(),
                    expected_hash: sha256(b"").to_string(),
                    revision: 1,
                };
                replace_document(
                    &root,
                    &request,
                    b"other window",
                    &SelfWrites::default(),
                    &mut NoFaults,
                )
            }));
            thread::sleep(Duration::from_millis(200));
        };

        let saved = write_copy(
            &root,
            &SelfWrites::default(),
            &destination,
            b"rescued text",
            on_created,
        )
        .unwrap();

        let error = saver.unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.code, ErrorCode::ExternalConflict);
        assert_eq!(fs::read(&destination).unwrap(), b"rescued text");
        let snapshot = saved.snapshot.unwrap();
        assert_eq!(snapshot.path, "Copy.md");
        assert_eq!(snapshot.bytes, b"rescued text");
        assert_eq!(snapshot.content_hash, sha256(b"rescued text").to_string());
    }

    #[test]
    fn a_copy_cannot_be_moved_and_saved_over_while_it_is_written() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let destination = root.join("Copy.md");
        let mut other_window = None;
        // While the copy is still empty, another window renames it and saves to its new name,
        // and gets time to finish unless something holds it back.
        let on_created = || {
            let root = root.clone();
            other_window = Some(thread::spawn(move || {
                relocate(&root, "Copy.md", "Moved.md")?;
                let request = AtomicWriteDto {
                    workspace_id: "workspace".into(),
                    path: "Moved.md".into(),
                    expected_hash: sha256(b"").to_string(),
                    revision: 1,
                };
                replace_document(
                    &root,
                    &request,
                    b"other window",
                    &SelfWrites::default(),
                    &mut NoFaults,
                )
            }));
            thread::sleep(Duration::from_millis(200));
        };

        write_copy(
            &root,
            &SelfWrites::default(),
            &destination,
            b"rescued text",
            on_created,
        )
        .unwrap();

        let error = other_window.unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.code, ErrorCode::ExternalConflict);
        assert_eq!(fs::read(root.join("Moved.md")).unwrap(), b"rescued text");
    }

    #[test]
    fn a_copy_outside_the_workspace_reports_only_where_it_went() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let destination = elsewhere.path().join("Copy.md");

        let saved = write_copy(
            &root,
            &SelfWrites::default(),
            &destination,
            b"rescued text",
            || {},
        )
        .unwrap();

        assert_eq!(fs::read(&destination).unwrap(), b"rescued text");
        assert_eq!(
            serde_json::to_value(saved).unwrap(),
            serde_json::json!({
                "kind": "external",
                "displayPath": destination.to_string_lossy(),
            })
        );
    }

    #[test]
    fn a_copy_never_replaces_a_file_or_takes_another_extension() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let existing = root.join("Existing.md");
        fs::write(&existing, b"keep").unwrap();
        let copy = |destination: &Path| {
            write_copy(
                &root,
                &SelfWrites::default(),
                destination,
                b"rescued text",
                || {},
            )
            .unwrap_err()
            .code
        };

        assert_eq!(copy(&existing), ErrorCode::AlreadyExists);
        assert_eq!(fs::read(&existing).unwrap(), b"keep");

        let script = root.join(".zshrc");
        assert_eq!(copy(&script), ErrorCode::InvalidPath);
        assert!(!script.exists());
    }

    #[test]
    fn a_save_dialog_starts_with_a_file_name_and_never_a_path() {
        for name in ["Draft (Wordyful copy).md", "Notes: día 1?.md", "a.b.md"] {
            assert!(validate_suggested_name(name).is_ok(), "{name}");
        }
        for name in [
            "",
            "..",
            "/etc/Copy.md",
            "../Copy.md",
            "Folder/Copy.md",
            "Copy.md/",
            "Folder\\Copy.md",
            "Copy\n.md",
        ] {
            let error = validate_suggested_name(name).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidPath, "{name}");
        }
    }

    #[test]
    fn dismissing_a_dialog_is_a_cancellation() {
        assert_eq!(chosen_path(None).unwrap_err().code, ErrorCode::Cancelled);
        let chosen = std::env::temp_dir().join("Copy.md");
        assert_eq!(
            chosen_path(Some(FilePath::Path(chosen.clone()))).unwrap(),
            chosen
        );
    }

    #[test]
    fn modification_times_count_nanoseconds_from_the_epoch() {
        assert_eq!(modified_ns(UNIX_EPOCH + Duration::new(1, 2)), "1000000002");
        assert_eq!(
            modified_ns(UNIX_EPOCH - Duration::from_millis(500)),
            "-500000000"
        );
        assert_eq!(modified_ns(UNIX_EPOCH), "0");
    }

    #[test]
    fn cleanup_removes_only_stale_temps() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("Parts")).unwrap();
        let stale = root.path().join("Parts/.wordyful-write-old.tmp");
        let fresh = root.path().join(".wordyful-write-new.tmp");
        let document = root.path().join("Draft.md");
        for path in [&stale, &fresh, &document] {
            fs::write(path, b"bytes").unwrap();
        }
        let now = SystemTime::now();
        fs::File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(now - STALE_TEMP_AGE - Duration::from_secs(1))
            .unwrap();

        cleanup_stale_temps(root.path(), now);

        assert!(!stale.exists());
        assert!(
            fresh.exists(),
            "a temp file in use by a running write must stay"
        );
        assert!(document.exists());
    }

    #[test]
    fn a_workspace_root_is_the_canonical_path_of_a_folder() {
        let directory = tempfile::tempdir().unwrap();
        let canonical = fs::canonicalize(directory.path()).unwrap();
        fs::create_dir(canonical.join("Novel")).unwrap();
        fs::write(canonical.join("Draft.md"), b"text").unwrap();
        let root = |name: &str| workspace_root(&canonical.join(name));

        assert_eq!(root("Novel/../Novel").unwrap(), canonical.join("Novel"));
        assert_eq!(root("Draft.md").unwrap_err().code, ErrorCode::InvalidPath);
        assert_eq!(root("Missing").unwrap_err().code, ErrorCode::NotFound);
    }

    #[test]
    fn a_missing_workspace_is_reported_as_one() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("Novel");
        let expected =
            "The workspace was moved, renamed or deleted, or its drive is not connected.";
        for error in [
            workspace_root(&missing).unwrap_err(),
            scan_tree(&missing).unwrap_err(),
        ] {
            assert_eq!(error.code, ErrorCode::NotFound);
            assert_eq!(error.message, expected);
            assert_eq!(error.path.as_deref(), missing.to_str());
        }
        // Items inside a workspace keep their own wording.
        let error = resolve_existing(directory.path(), "Novel", false).unwrap_err();
        assert_eq!(error.message, "The file or folder no longer exists.");
    }

    #[test]
    fn a_window_has_a_root_only_while_its_session_lasts() {
        let manager = WorkspaceManager::default();
        assert_eq!(manager.window_root("main"), None);
        manager.register("main", Path::new("/novel")).unwrap();
        assert_eq!(manager.window_root("main"), Some("/novel".into()));
        assert_eq!(manager.window_root("workspace-2"), None);
        manager.release_window("main");
        assert_eq!(manager.window_root("main"), None);
    }

    #[test]
    fn registering_the_same_folder_again_keeps_the_session() {
        let manager = WorkspaceManager::default();
        let first = manager.register("main", Path::new("/novel")).unwrap();
        assert_eq!(
            manager.register("main", Path::new("/novel")).unwrap(),
            first
        );
        assert_eq!(manager.sessions().unwrap().len(), 1);

        let error = manager.register("main", Path::new("/notes")).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidPath);
        assert_eq!(manager.root(&first).unwrap(), Path::new("/novel"));

        let other_window = manager
            .register("workspace-2", Path::new("/novel"))
            .unwrap();
        assert_ne!(other_window, first);
    }

    #[test]
    fn releasing_a_window_ends_only_its_session_and_stops_the_watcher() {
        let root = tempfile::tempdir().unwrap();
        let manager = WorkspaceManager::default();
        let closed = manager.register("main", root.path()).unwrap();
        let open = manager.register("workspace-2", root.path()).unwrap();
        // The watcher owns the sender, so the channel closes once the watcher is dropped.
        let (sender, receiver) = mpsc::channel::<notify::Result<notify::Event>>();
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = sender.send(event);
        })
        .unwrap();
        watcher
            .watch(root.path(), RecursiveMode::Recursive)
            .unwrap();
        manager
            .with_session(&closed, |session| session.watcher = Some(watcher))
            .unwrap();

        manager.release_window("main");

        assert_eq!(
            manager.root(&closed).unwrap_err().code,
            ErrorCode::InvalidPath
        );
        assert_eq!(manager.root(&open).unwrap(), root.path());
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(_) => {}
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => panic!("the watcher is still running"),
            }
        }

        // The window's next page starts over, and may open another folder.
        let reopened = manager.register("main", Path::new("/notes")).unwrap();
        assert_ne!(reopened, closed);
    }

    #[test]
    fn releasing_a_window_closes_its_metadata_database() {
        let root = tempfile::tempdir().unwrap();
        let manager = WorkspaceManager::default();
        let id = manager.register("main", root.path()).unwrap();
        let database = manager.database(&id).unwrap();
        database.with_connection(|_| Ok(())).unwrap();
        drop(database);
        // SQLite removes the WAL when the last connection to a database closes.
        let wal = root.path().join(".wordyful/workspace.db-wal");
        assert!(wal.exists(), "the session keeps its connection");

        manager.release_window("main");

        let deadline = Instant::now() + Duration::from_secs(5);
        while wal.exists() {
            assert!(Instant::now() < deadline, "the database is still open");
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn change(path: PathBuf) -> notify::Event {
        notify::Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path)
    }

    /// Queues `events`, closes the channel and runs the coalescer until it drains them.
    fn coalesce(
        root: &Path,
        events: Vec<notify::Result<notify::Event>>,
        max_delay: Duration,
    ) -> Vec<(WorkspaceEvent, Option<String>)> {
        coalesce_for(root, &SelfWrites::default(), events, max_delay)
    }

    /// Like `coalesce`, for the window whose saves `self_writes` records.
    fn coalesce_for(
        root: &Path,
        self_writes: &SelfWrites,
        events: Vec<notify::Result<notify::Event>>,
        max_delay: Duration,
    ) -> Vec<(WorkspaceEvent, Option<String>)> {
        let (sender, receiver) = mpsc::channel();
        for event in events {
            sender.send(event).unwrap();
        }
        drop(sender);
        let mut emitted = Vec::new();
        coalesce_watch_events(
            root,
            &receiver,
            self_writes,
            Duration::from_secs(60),
            max_delay,
            &mut |event, detail| emitted.push((event, detail)),
        );
        emitted
    }

    /// Saves `bytes` over `path`, whose contents must still be `base`, from the window whose
    /// saves `self_writes` records.
    fn save(
        root: &Path,
        self_writes: &SelfWrites,
        path: &str,
        base: &[u8],
        bytes: &[u8],
    ) -> Result<FileSnapshot, AppError> {
        let request = AtomicWriteDto {
            workspace_id: "workspace".into(),
            path: path.into(),
            expected_hash: sha256(base).to_string(),
            revision: 1,
        };
        replace_document(root, &request, bytes, self_writes, &mut NoFaults)
    }

    /// The paths of the content events in `emitted`.
    fn content_changes(emitted: &[(WorkspaceEvent, Option<String>)]) -> Vec<&str> {
        emitted
            .iter()
            .filter_map(|(event, _)| match event {
                WorkspaceEvent::ContentChanged { path, .. } => Some(path.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_save_does_not_come_back_as_a_change_from_outside() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Draft.md"), b"base").unwrap();
        let self_writes = SelfWrites::default();
        save(&root, &self_writes, "Draft.md", b"base", b"saved").unwrap();

        let events = vec![Ok(change(root.join("Draft.md")))];
        let emitted = coalesce_for(&root, &self_writes, events, Duration::from_secs(60));

        assert_eq!(emitted, [(WorkspaceEvent::RescanRequired, None)]);
    }

    #[test]
    fn a_save_counts_once_and_only_while_the_file_holds_it() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Draft.md"), b"base").unwrap();
        let draft = || vec![Ok(change(root.join("Draft.md")))];
        let max_delay = Duration::from_secs(60);
        let self_writes = SelfWrites::default();

        // Another program writes over the save before the watcher looks.
        save(&root, &self_writes, "Draft.md", b"base", b"saved").unwrap();
        fs::write(root.join("Draft.md"), b"outside").unwrap();
        let emitted = coalesce_for(&root, &self_writes, draft(), max_delay);
        assert_eq!(content_changes(&emitted), ["Draft.md"]);

        // The window reloaded the outside text, so a change back to the saved bytes is news.
        fs::write(root.join("Draft.md"), b"saved").unwrap();
        let emitted = coalesce_for(&root, &self_writes, draft(), max_delay);
        assert_eq!(content_changes(&emitted), ["Draft.md"]);

        // A save the watcher has already seen counts once.
        save(&root, &self_writes, "Draft.md", b"saved", b"saved again").unwrap();
        let emitted = coalesce_for(&root, &self_writes, draft(), max_delay);
        assert!(content_changes(&emitted).is_empty(), "{emitted:?}");
        let emitted = coalesce_for(&root, &self_writes, draft(), max_delay);
        assert_eq!(content_changes(&emitted), ["Draft.md"]);
    }

    #[test]
    fn saves_from_another_window_and_failed_saves_are_reported() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Draft.md"), b"base").unwrap();
        fs::write(root.join("Other.md"), b"other").unwrap();
        let this_window = SelfWrites::default();
        let other_window = SelfWrites::default();

        save(&root, &other_window, "Draft.md", b"base", b"other window").unwrap();
        let error = save(&root, &this_window, "Other.md", b"stale", b"lost").unwrap_err();
        assert_eq!(error.code, ErrorCode::ExternalConflict);
        fs::write(root.join("Other.md"), b"lost").unwrap();

        let events = vec![
            Ok(change(root.join("Draft.md"))),
            Ok(change(root.join("Other.md"))),
        ];
        let emitted = coalesce_for(&root, &this_window, events, Duration::from_secs(60));
        assert_eq!(content_changes(&emitted), ["Draft.md", "Other.md"]);
    }

    #[test]
    fn a_save_stops_counting_once_the_window_is_given_other_content() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let draft = root.join("Draft.md");
        fs::write(&draft, b"base").unwrap();
        let events = || vec![Ok(change(root.join("Draft.md")))];
        let max_delay = Duration::from_secs(60);
        let self_writes = SelfWrites::default();

        // Reading the saved bytes back keeps the save the window's own.
        save(&root, &self_writes, "Draft.md", b"base", b"saved").unwrap();
        snapshot("Draft.md", &draft, &self_writes).unwrap();
        let emitted = coalesce_for(&root, &self_writes, events(), max_delay);
        assert!(content_changes(&emitted).is_empty(), "{emitted:?}");

        // Before the watcher looks, the window reads another program's change, which then
        // restores the saved bytes. The window shows the change, so the restore is news.
        save(&root, &self_writes, "Draft.md", b"saved", b"saved again").unwrap();
        fs::write(&draft, b"outside").unwrap();
        snapshot("Draft.md", &draft, &self_writes).unwrap();
        fs::write(&draft, b"saved again").unwrap();
        let emitted = coalesce_for(&root, &self_writes, events(), max_delay);
        assert_eq!(content_changes(&emitted), ["Draft.md"]);

        // The same once the window moves on to a copy saved where the file was.
        save(
            &root,
            &self_writes,
            "Draft.md",
            b"saved again",
            b"saved last",
        )
        .unwrap();
        fs::remove_file(&draft).unwrap();
        write_copy(&root, &self_writes, &draft, b"rescued", || {}).unwrap();
        fs::write(&draft, b"saved last").unwrap();
        let emitted = coalesce_for(&root, &self_writes, events(), max_delay);
        assert_eq!(content_changes(&emitted), ["Draft.md"]);
    }

    /// A real recursive watch of a folder, feeding the shipped coalescer with the shipped
    /// timings, as `start_watcher` sets it up for a window.
    #[cfg(target_os = "macos")]
    struct RealWatch {
        watcher: RecommendedWatcher,
        coalescer: thread::JoinHandle<()>,
        emitted: mpsc::Receiver<WorkspaceEvent>,
    }

    #[cfg(target_os = "macos")]
    impl RealWatch {
        /// Watches `root` for the window whose saves `self_writes` records.
        fn start(root: &Path, self_writes: &Arc<SelfWrites>) -> Self {
            let (sender, receiver) = mpsc::channel();
            let (emitted_sender, emitted) = mpsc::channel();
            let coalescer = {
                let root = root.to_path_buf();
                let self_writes = Arc::clone(self_writes);
                thread::spawn(move || {
                    coalesce_watch_events(
                        &root,
                        &receiver,
                        &self_writes,
                        WATCH_QUIET,
                        WATCH_MAX_DELAY,
                        &mut |event, _| {
                            let _ = emitted_sender.send(event);
                        },
                    );
                })
            };
            let mut watcher = notify::recommended_watcher(move |result| {
                let _ = sender.send(result);
            })
            .unwrap();
            watcher.watch(root, RecursiveMode::Recursive).unwrap();
            Self {
                watcher,
                coalescer,
                emitted,
            }
        }

        /// The documents reported as changed before the watch goes quiet.
        fn changed(&self) -> Vec<String> {
            let mut paths = Vec::new();
            while let Ok(event) = self.emitted.recv_timeout(WATCH_MAX_DELAY) {
                if let WorkspaceEvent::ContentChanged { path, .. } = event {
                    if !paths.contains(&path) {
                        paths.push(path);
                    }
                }
            }
            paths.sort();
            paths
        }

        fn stop(self) {
            drop(self.watcher);
            self.coalescer.join().unwrap();
        }
    }

    /// Saves through a real watch of the folder, so the watcher's paths must match the ones
    /// saves record.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_real_watch_reports_saves_from_elsewhere_but_not_this_windows() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        fs::write(root.join("Draft.md"), b"base").unwrap();
        let this_window = Arc::new(SelfWrites::default());
        let watch = RealWatch::start(&root, &this_window);

        save(&root, &SelfWrites::default(), "Draft.md", b"base", b"other").unwrap();
        assert_eq!(watch.changed(), ["Draft.md"], "another window's save");

        // Every save replaces the file, and a write in place after it must still be seen.
        // Losing the watch on a replaced file depends on timing, so this repeats.
        let mut base = b"other".to_vec();
        for round in 1..=3 {
            let saved = format!("this window, save {round}").into_bytes();
            save(&root, &this_window, "Draft.md", &base, &saved).unwrap();
            let changed = watch.changed();
            assert!(
                changed.is_empty(),
                "this window's save {round}: {changed:?}"
            );

            let outside = format!("outside, in place {round}").into_bytes();
            fs::write(root.join("Draft.md"), &outside).unwrap();
            assert_eq!(
                watch.changed(),
                ["Draft.md"],
                "a write in place after save {round}"
            );
            base = outside;
        }

        fs::write(root.join("outside.tmp"), b"outside, replaced").unwrap();
        fs::rename(root.join("outside.tmp"), root.join("Draft.md")).unwrap();
        assert_eq!(watch.changed(), ["Draft.md"], "a replacement");

        watch.stop();
    }

    /// Documents that appear in a folder together are each watched for writes in place.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_real_watch_sees_writes_to_documents_that_appeared_together() {
        let root = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(root.path()).unwrap();
        let watch = RealWatch::start(&root, &Arc::new(SelfWrites::default()));
        let names = ["A.md", "B.md", "C.md"];

        for name in names {
            fs::write(root.join(name), b"new").unwrap();
        }
        watch.changed();

        for name in names {
            fs::write(root.join(name), b"changed in place").unwrap();
        }
        assert_eq!(watch.changed(), names);

        watch.stop();
    }

    #[test]
    fn watch_batch_ignores_metadata_hidden_and_access_events() {
        let root = Path::new("/workspace");
        let mut batch = WatchBatch::default();
        for path in [
            ".wordyful/workspace.db",
            ".wordyful/workspace.db-wal",
            ".wordyful",
            ".wordyful-write-1234.tmp",
            "Parts/.wordyful-write-5678.tmp",
            ".hidden/Draft.md",
        ] {
            assert!(!batch.record(root, &change(root.join(path))), "{path}");
        }
        let read = notify::Event::new(EventKind::Access(notify::event::AccessKind::Open(
            notify::event::AccessMode::Any,
        )))
        .add_path(root.join("Draft.md"));
        assert!(!batch.record(root, &read));
        assert!(!batch.rescan);
        assert!(batch.markdown.is_empty());
    }

    #[test]
    fn watch_batch_flags_visible_and_ambiguous_changes() {
        let root = Path::new("/workspace");

        let mut batch = WatchBatch::default();
        assert!(batch.record(root, &change(root.join("Parts/Draft.md"))));
        assert!(batch.rescan);
        assert_eq!(
            batch.markdown.keys().collect::<Vec<_>>(),
            ["Parts/Draft.md"]
        );

        let mut batch = WatchBatch::default();
        assert!(batch.record(root, &change(root.join("Folder"))));
        assert!(batch.rescan);
        assert!(batch.markdown.is_empty());

        let mixed = change(root.join(".wordyful/workspace.db")).add_path(root.join("Draft.md"));
        let overflow = notify::Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan);
        for event in [
            change(root.to_path_buf()),
            change(PathBuf::from("/elsewhere/Draft.md")),
            notify::Event::new(EventKind::Any),
            overflow,
            mixed,
        ] {
            let mut batch = WatchBatch::default();
            assert!(batch.record(root, &event), "{event:?}");
            assert!(batch.rescan, "{event:?}");
        }
    }

    #[test]
    fn coalescer_turns_a_burst_into_one_rescan() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("Draft.md"), b"draft").unwrap();
        let mut events = Vec::new();
        for _ in 0..5 {
            events.push(Ok(change(root.path().join("Draft.md"))));
            events.push(Ok(change(root.path().join(".wordyful/workspace.db"))));
        }
        let emitted = coalesce(root.path(), events, Duration::from_secs(60));
        assert_eq!(emitted.len(), 2, "{emitted:?}");
        assert!(matches!(
            &emitted[0],
            (WorkspaceEvent::ContentChanged { path, size_bytes: 5, .. }, None) if path == "Draft.md"
        ));
        assert_eq!(emitted[1], (WorkspaceEvent::RescanRequired, None));
    }

    #[test]
    fn coalescer_ignores_metadata_only_bursts() {
        let root = tempfile::tempdir().unwrap();
        let events = (0..5)
            .map(|_| Ok(change(root.path().join(".wordyful/workspace.db"))))
            .collect();
        let emitted = coalesce(root.path(), events, Duration::from_secs(60));
        assert!(emitted.is_empty(), "{emitted:?}");
    }

    #[test]
    fn coalescer_caps_latency_with_max_delay() {
        let root = tempfile::tempdir().unwrap();
        let events = vec![
            Ok(change(root.path().join("Folder"))),
            Ok(change(root.path().join("Folder"))),
        ];
        let emitted = coalesce(root.path(), events, Duration::ZERO);
        assert_eq!(
            emitted,
            [
                (WorkspaceEvent::RescanRequired, None),
                (WorkspaceEvent::RescanRequired, None)
            ]
        );
    }

    #[test]
    fn coalescer_flushes_pending_changes_before_errors() {
        let root = tempfile::tempdir().unwrap();
        let events = vec![
            Ok(change(root.path().join("Draft.md"))),
            Err(notify::Error::generic("watch lost")),
        ];
        let emitted = coalesce(root.path(), events, Duration::from_secs(60));
        assert_eq!(emitted.len(), 3, "{emitted:?}");
        assert!(matches!(
            &emitted[0],
            (WorkspaceEvent::ContentChanged { path, size_bytes: 0, .. }, None) if path == "Draft.md"
        ));
        assert_eq!(emitted[1], (WorkspaceEvent::RescanRequired, None));
        assert_eq!(
            emitted[2],
            (
                WorkspaceEvent::RootUnavailable {
                    reason: "watcher-error".into()
                },
                Some("watch lost".into())
            )
        );
    }
}
