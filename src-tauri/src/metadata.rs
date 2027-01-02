use crate::blocking;
use crate::error::{AppError, ErrorCode};
use crate::frame;
use crate::window_placement::{Placement, Rect};
use crate::workspace::WorkspaceManager;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
#[cfg(unix)]
use rusqlite::{FileControl, DEFAULT_NAME};
use serde::{Deserialize, Deserializer, Serialize};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, PoisonError},
};
use tauri::{
    ipc::{Request, Response},
    AppHandle, Manager, State,
};

/// What a database holds, and how one from an older version catches up.
struct Schema {
    /// Creates the tables that do not exist yet, without the columns that `upgrades` add, and fills
    /// new ones from those that were there before. It runs on every open.
    tables: &'static str,
    /// What each version after the first changes, in order. They run on a new database too.
    upgrades: &'static [&'static str],
}

impl Schema {
    /// Each database has its own version. Older builds refuse a database with a newer one, so
    /// upgrading one kind must not make them lose the other.
    fn version(&self) -> i64 {
        1 + self.upgrades.len() as i64
    }
}

const WORKSPACE_SCHEMA: Schema = Schema {
    tables: WORKSPACE_TABLES,
    upgrades: &[
        // Version 1 stored typewriter mode as off before there was a way to choose it.
        "UPDATE workspace_state SET typewriter_enabled = 1",
        "ALTER TABLE workspace_state ADD COLUMN title_bar_fade_enabled
           INTEGER NOT NULL DEFAULT 1 CHECK (title_bar_fade_enabled IN (0, 1))",
    ],
};

const GLOBAL_SCHEMA: Schema = Schema {
    tables: GLOBAL_TABLES,
    upgrades: &[],
};

/// As in `GLOBAL_TABLES`, a new table belongs here and not in `upgrades`.
const WORKSPACE_TABLES: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_state (
  singleton             INTEGER PRIMARY KEY CHECK (singleton = 1),
  last_document_path    TEXT,
  typewriter_enabled    INTEGER NOT NULL DEFAULT 1 CHECK (typewriter_enabled IN (0, 1)),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
-- What the writer chose on the documents screen.
CREATE TABLE IF NOT EXISTS documents_screen (
  singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
  document_sort  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  path                  TEXT PRIMARY KEY,
  cursor_anchor         INTEGER NOT NULL DEFAULT 0 CHECK (cursor_anchor >= 0),
  cursor_head           INTEGER NOT NULL DEFAULT 0 CHECK (cursor_head >= 0),
  scroll_top            REAL NOT NULL DEFAULT 0 CHECK (scroll_top >= 0),
  word_count            INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  reading_time_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (reading_time_minutes >= 0),
  last_known_hash       TEXT NOT NULL,
  last_modified_ns      TEXT NOT NULL,
  size_bytes            INTEGER NOT NULL CHECK (size_bytes >= 0),
  last_opened_at        TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recovery_drafts (
  path           TEXT PRIMARY KEY,
  base_hash      TEXT NOT NULL,
  markdown_bytes BLOB NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS temporary_names (
  path           TEXT PRIMARY KEY,
  content_hash   TEXT NOT NULL,
  modified_ns    TEXT NOT NULL,
  had_text       INTEGER NOT NULL CHECK (had_text IN (0, 1))
);
CREATE TABLE IF NOT EXISTS recent_documents (
  path           TEXT PRIMARY KEY,
  last_used_at   TEXT NOT NULL
);
-- A database from before this table knows when documents were last opened or saved, which is close.
INSERT INTO recent_documents(path, last_used_at)
  SELECT path, last_opened_at FROM documents
  WHERE NOT EXISTS (SELECT 1 FROM recent_documents);
"#;

/// The tables with a row for each document, which follow it when it is renamed, moved or trashed.
const PATH_TABLES: [&str; 4] = [
    "documents",
    "recovery_drafts",
    "recent_documents",
    "temporary_names",
];

/// More than the sidebar lists, because some may have been deleted outside Wordyful.
const RECENT_DOCUMENTS_KEPT: i64 = 50;

/// New tables belong here and not in `upgrades`: every open creates the missing ones. A new version
/// would make older builds refuse the database, and lose the recent workspaces.
const GLOBAL_TABLES: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recent_workspaces (
  canonical_path TEXT PRIMARY KEY,
  bookmark       BLOB,
  display_name   TEXT NOT NULL,
  last_opened_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS window_placement (
  singleton   INTEGER PRIMARY KEY CHECK (singleton = 1),
  x           REAL NOT NULL,
  y           REAL NOT NULL,
  width       REAL NOT NULL,
  height      REAL NOT NULL,
  zoomed      INTEGER NOT NULL CHECK (zoomed IN (0, 1)),
  full_screen INTEGER NOT NULL CHECK (full_screen IN (0, 1)),
  updated_at  TEXT NOT NULL
);
"#;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateDto {
    pub last_document_path: Option<String>,
    pub typewriter_enabled: bool,
    pub title_bar_fade_enabled: bool,
    pub document_sort: DocumentSort,
}

/// How the documents screen sorts the documents in a folder.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DocumentSort {
    #[default]
    Name,
    /// The last changed one first.
    Changed,
}

impl DocumentSort {
    fn stored(self) -> &'static str {
        match self {
            Self::Name => "name",
            Self::Changed => "changed",
        }
    }

    /// The default for one that only a later version knows.
    fn from_stored(stored: &str) -> Self {
        [Self::Name, Self::Changed]
            .into_iter()
            .find(|sort| sort.stored() == stored)
            .unwrap_or_default()
    }
}

impl Default for WorkspaceStateDto {
    fn default() -> Self {
        Self {
            last_document_path: None,
            typewriter_enabled: true,
            title_bar_fade_enabled: true,
            document_sort: DocumentSort::default(),
        }
    }
}

/// The fields of the workspace state to change. An absent field keeps its stored value, while a
/// `lastDocumentPath` of `null` clears it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkspaceStatePatchDto {
    #[serde(deserialize_with = "present")]
    pub last_document_path: Option<Option<String>>,
    pub typewriter_enabled: Option<bool>,
    pub title_bar_fade_enabled: Option<bool>,
    pub document_sort: Option<DocumentSort>,
}

/// Wraps a field that is in the input, so that `null` is told apart from an absent field.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMetadataDto {
    pub path: String,
    pub cursor_anchor: u64,
    pub cursor_head: u64,
    pub scroll_top: f64,
    pub word_count: u64,
    pub reading_time_minutes: u64,
    pub last_known_hash: String,
    pub last_modified_ns: String,
    pub size_bytes: u64,
    pub last_opened_at: String,
    pub updated_at: String,
}

/// The file whose name is temporary, as Wordyful last wrote it. Another one may have its path by now.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporaryNameDto {
    pub content_hash: String,
    pub modified_ns: String,
    pub had_text: bool,
}

/// Describes a recovery draft. Its Markdown follows it in the command's `frame`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraftDto {
    pub path: String,
    pub base_hash: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertRecoveryDraftDto {
    pub workspace_id: String,
    pub draft: RecoveryDraftDto,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspaceDto {
    pub canonical_path: String,
    pub display_name: String,
    pub last_opened_at: String,
    pub available: bool,
}

/// Opens the workspace's metadata database, so that a problem with it is reported when the
/// folder opens. Commands open it themselves if this has not, or failed.
#[tauri::command]
pub async fn migrate_metadata(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, |_| Ok(())).await
}

#[tauri::command]
pub async fn get_workspace_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
) -> Result<WorkspaceStateDto, AppError> {
    with_workspace_db(&manager, &workspace_id, |connection| {
        read_workspace_state(connection)
    })
    .await
}

#[tauri::command]
pub async fn set_workspace_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    patch: WorkspaceStatePatchDto,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        patch_workspace_state(connection, &patch)
    })
    .await
}

#[tauri::command]
pub async fn list_recent_documents(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
) -> Result<Vec<String>, AppError> {
    with_workspace_db(&manager, &workspace_id, |connection| {
        read_recent_documents(connection)
    })
    .await
}

#[tauri::command]
pub async fn get_temporary_name(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<Option<TemporaryNameDto>, AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        read_temporary_name(connection, &path)
    })
    .await
}

#[tauri::command]
pub async fn set_temporary_name(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
    name: Option<TemporaryNameDto>,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        write_temporary_name(connection, &path, name.as_ref())
    })
    .await
}

#[tauri::command]
pub async fn get_document_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<Option<DocumentMetadataDto>, AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        connection
            .query_row(
                "SELECT path, cursor_anchor, cursor_head, scroll_top, word_count,
                        reading_time_minutes, last_known_hash, last_modified_ns,
                        size_bytes, last_opened_at, updated_at
                 FROM documents WHERE path = ?1",
                [path],
                document_from_row,
            )
            .optional()
            .map_err(database_error)
    })
    .await
}

#[tauri::command]
pub async fn upsert_document_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    state: DocumentMetadataDto,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        upsert_document(connection, &state)
    })
    .await
}

#[tauri::command]
pub async fn commit_successful_save(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    state: DocumentMetadataDto,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        let transaction = immediate(connection)?;
        upsert_document(&transaction, &state)?;
        transaction
            .execute("DELETE FROM recovery_drafts WHERE path = ?1", [&state.path])
            .map_err(database_error)?;
        transaction.commit().map_err(database_error)
    })
    .await
}

#[tauri::command]
pub async fn get_recovery_draft(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<Response, AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        let found: Option<(RecoveryDraftDto, Vec<u8>)> = connection
            .query_row(
                "SELECT path, base_hash, markdown_bytes, created_at, updated_at
                 FROM recovery_drafts WHERE path = ?1",
                [path],
                |row| {
                    let draft = RecoveryDraftDto {
                        path: row.get(0)?,
                        base_hash: row.get(1)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                    };
                    Ok((draft, row.get(2)?))
                },
            )
            .optional()
            .map_err(database_error)?;
        // Without a draft, the metadata is `null` and no bytes follow it.
        let (draft, markdown) = found.unzip();
        frame::encode(&draft, &markdown.unwrap_or_default())
    })
    .await
}

#[tauri::command]
pub async fn upsert_recovery_draft(
    manager: State<'_, WorkspaceManager>,
    request: Request<'_>,
) -> Result<(), AppError> {
    let (request, markdown) = frame::decode::<UpsertRecoveryDraftDto>(&request)?;
    let UpsertRecoveryDraftDto {
        workspace_id,
        draft,
    } = request;
    with_workspace_db(&manager, &workspace_id, move |connection| {
        connection
            .execute(
                "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(path) DO UPDATE SET
                   base_hash = excluded.base_hash,
                   markdown_bytes = excluded.markdown_bytes,
                   updated_at = excluded.updated_at",
                params![
                    draft.path,
                    draft.base_hash,
                    markdown,
                    draft.created_at,
                    draft.updated_at
                ],
            )
            .map(|_| ())
            .map_err(database_error)
    })
    .await
}

#[tauri::command]
pub async fn discard_recovery_draft(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        connection
            .execute("DELETE FROM recovery_drafts WHERE path = ?1", [path])
            .map(|_| ())
            .map_err(database_error)
    })
    .await
}

#[tauri::command]
pub async fn move_document_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    from: String,
    to: String,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        move_entry_state(connection, &from, &to)
    })
    .await
}

#[tauri::command]
pub async fn delete_entry_state(
    manager: State<'_, WorkspaceManager>,
    workspace_id: String,
    path: String,
) -> Result<(), AppError> {
    with_workspace_db(&manager, &workspace_id, move |connection| {
        forget_entry_state(connection, &path)
    })
    .await
}

#[tauri::command]
pub async fn list_recent_workspaces(app: AppHandle) -> Result<Vec<RecentWorkspaceDto>, AppError> {
    blocking(move || read_recent(&open_global(&app)?)).await
}

/// The recent workspaces, the last used one first. Their `last_opened_at` is when they were last
/// used: when they were opened, or when a window that shows them last got focus.
fn read_recent(connection: &Connection) -> Result<Vec<RecentWorkspaceDto>, AppError> {
    let mut statement = connection
        .prepare(
            "SELECT canonical_path, display_name, last_opened_at
             FROM recent_workspaces ORDER BY last_opened_at DESC LIMIT 10",
        )
        .map_err(database_error)?;
    let rows = statement
        .query_map([], |row| {
            let canonical_path: String = row.get(0)?;
            Ok(RecentWorkspaceDto {
                available: Path::new(&canonical_path).is_dir(),
                canonical_path,
                display_name: row.get(1)?,
                last_opened_at: row.get(2)?,
            })
        })
        .map_err(database_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
}

#[tauri::command]
pub async fn forget_recent_workspace(app: AppHandle, path: String) -> Result<(), AppError> {
    blocking(move || {
        let connection = open_global(&app)?;
        connection
            .execute(
                "DELETE FROM recent_workspaces WHERE canonical_path = ?1",
                [path],
            )
            .map(|_| ())
            .map_err(database_error)
    })
    .await
}

/// Fails with `INVALID_PATH` unless `path` is exactly the path of a recent workspace.
pub fn require_recent(app: &AppHandle, path: &str) -> Result<(), AppError> {
    find_recent(&open_global(app)?, path)
}

fn find_recent(connection: &Connection, path: &str) -> Result<(), AppError> {
    connection
        .query_row(
            "SELECT 1 FROM recent_workspaces WHERE canonical_path = ?1",
            [path],
            |_| Ok(()),
        )
        .optional()
        .map_err(database_error)?
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidPath,
                "It is no longer in the recent list. Choose it again with Open Workspace.",
            )
            .path(path)
        })
}

pub fn record_recent(app: &AppHandle, root: &Path, display_name: &str) -> Result<(), AppError> {
    insert_recent(&mut open_global(app)?, root, display_name)
}

fn insert_recent(
    connection: &mut Connection,
    root: &Path,
    display_name: &str,
) -> Result<(), AppError> {
    let transaction = immediate(connection)?;
    transaction
        .execute(
            "INSERT INTO recent_workspaces(canonical_path, bookmark, display_name, last_opened_at)
             VALUES(?1, NULL, ?2, ?3)
             ON CONFLICT(canonical_path) DO UPDATE SET
               display_name = excluded.display_name,
               last_opened_at = excluded.last_opened_at",
            params![root.to_string_lossy(), display_name, now()],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM recent_workspaces WHERE canonical_path NOT IN (
               SELECT canonical_path FROM recent_workspaces ORDER BY last_opened_at DESC LIMIT 10
             )",
            [],
        )
        .map_err(database_error)?;
    transaction.commit().map_err(database_error)
}

/// Records, in the background, that a window with the workspace at `root` has focus now.
pub(crate) fn record_use(app: AppHandle, root: PathBuf) {
    let used_at = now();
    tauri::async_runtime::spawn_blocking(move || {
        // Best effort: without it, another workspace may open the next time the app starts.
        let _ =
            open_global(&app).and_then(|connection| update_last_use(&connection, &root, &used_at));
    });
}

/// Never adds a workspace: the user may have removed it from the list while it is open.
fn update_last_use(connection: &Connection, root: &Path, used_at: &str) -> Result<(), AppError> {
    connection
        .execute(
            "UPDATE recent_workspaces SET last_opened_at = ?2
             WHERE canonical_path = ?1 AND last_opened_at < ?2",
            params![root.to_string_lossy(), used_at],
        )
        .map(|_| ())
        .map_err(database_error)
}

/// The placement the next start of the app opens its window with.
pub(crate) fn window_placement(app: &AppHandle) -> Result<Option<Placement>, AppError> {
    read_window_placement(&open_global(app)?)
}

fn read_window_placement(connection: &Connection) -> Result<Option<Placement>, AppError> {
    connection
        .query_row(
            "SELECT x, y, width, height, zoomed, full_screen FROM window_placement",
            [],
            |row| {
                Ok(Placement {
                    rect: Rect {
                        x: row.get(0)?,
                        y: row.get(1)?,
                        width: row.get(2)?,
                        height: row.get(3)?,
                    },
                    zoomed: row.get(4)?,
                    full_screen: row.get(5)?,
                })
            },
        )
        .optional()
        .map_err(database_error)
}

pub fn record_window_placement(app: &AppHandle, placement: Placement) -> Result<(), AppError> {
    write_window_placement(&open_global(app)?, placement)
}

fn write_window_placement(connection: &Connection, placement: Placement) -> Result<(), AppError> {
    let Placement {
        rect,
        zoomed,
        full_screen,
    } = placement;
    connection
        .execute(
            "INSERT INTO window_placement(
               singleton, x, y, width, height, zoomed, full_screen, updated_at
             )
             VALUES(1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(singleton) DO UPDATE SET
               x = excluded.x,
               y = excluded.y,
               width = excluded.width,
               height = excluded.height,
               zoomed = excluded.zoomed,
               full_screen = excluded.full_screen,
               updated_at = excluded.updated_at",
            params![
                rect.x,
                rect.y,
                rect.width,
                rect.height,
                zoomed,
                full_screen,
                now()
            ],
        )
        .map(|_| ())
        .map_err(database_error)
}

/// Runs `operation` on a blocking thread against the workspace's metadata database.
async fn with_workspace_db<T, F>(
    manager: &WorkspaceManager,
    workspace_id: &str,
    operation: F,
) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
{
    let database = manager.database(workspace_id)?;
    blocking(move || database.with_connection(operation)).await
}

/// A session's metadata database. It is opened, and migrated, when it is first needed, and
/// its connection is then kept for the session's later commands, which take turns with it.
pub(crate) struct WorkspaceDatabase {
    root: PathBuf,
    connection: Mutex<Option<Connection>>,
}

impl WorkspaceDatabase {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            connection: Mutex::new(None),
        }
    }

    /// Runs `operation` on the kept connection, or on a new one if there is none to reuse.
    ///
    /// Only a connection that just worked is kept. After any failure the next command opens
    /// the database again, which is what finds a corrupt one and sets it aside.
    pub(crate) fn with_connection<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let mut kept = self
            .connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let reusable = kept.take().filter(|connection| !has_moved(connection));
        let mut connection = match reusable {
            Some(connection) => connection,
            None => open_workspace(&self.root)?,
        };
        let result = operation(&mut connection)?;
        *kept = Some(connection);
        Ok(result)
    }
}

/// Whether the file `connection` has open is no longer the one at its path: `.wordyful` was
/// deleted, or another window set the database aside. Writes would still succeed, but into a
/// file nothing will read again, and a recovery draft among them would be lost.
#[cfg(unix)]
fn has_moved(connection: &Connection) -> bool {
    let mut moved = 0;
    let checked = connection.file_control(DEFAULT_NAME, FileControl::HasMoved(&mut moved));
    checked.is_err() || moved != 0
}

/// Windows does not let a file be deleted or renamed while SQLite has it open.
#[cfg(not(unix))]
fn has_moved(_connection: &Connection) -> bool {
    false
}

/// Begins a transaction that takes the write lock up front. A deferred transaction that
/// reads and then writes fails at once, without waiting out the busy timeout, when another
/// connection writes in between.
fn immediate(connection: &mut Connection) -> Result<Transaction<'_>, AppError> {
    connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)
}

type MigrationLocks = Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>;

/// One lock per workspace root. Windows of one folder each open its database, and two that do
/// so at once must not both decide that it is corrupt and set it aside.
fn migration_lock(root: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<MigrationLocks> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    Arc::clone(locks.entry(root.to_path_buf()).or_default())
}

/// Opens the metadata database of the workspace at `root`, creating or migrating it first.
fn open_workspace(root: &Path) -> Result<Connection, AppError> {
    let lock = migration_lock(root);
    let _guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let metadata_directory = root.join(".wordyful");
    // Not `create_dir_all`: it would bring back a workspace that was moved or deleted, as an
    // empty folder.
    if let Err(error) = fs::create_dir(&metadata_directory) {
        if !metadata_directory.is_dir() {
            return Err(AppError::new(
                ErrorCode::DatabaseFailed,
                "Document metadata is unavailable.",
            )
            .detail(error.to_string()));
        }
    }
    let database = metadata_directory.join("workspace.db");
    match open_database(&database, &WORKSPACE_SCHEMA) {
        Ok(connection) => Ok(connection),
        // Only a database SQLite read and found corrupt is set aside and rebuilt. A newer
        // schema is kept as it is. Any other failure, such as a busy or locked database, a
        // full disk, or an I/O or permission error, says nothing about the file, which may
        // hold the only copy of a recovery draft: it is reported and the file stays put.
        Err(MigrationError::Corrupt(first_error)) => {
            let invalid = metadata_directory.join(format!(
                "workspace.db.invalid-{}",
                Utc::now().format("%Y%m%dT%H%M%S%.fZ")
            ));
            quarantine(&database, &invalid).map_err(|rename_error| {
                AppError::new(ErrorCode::DatabaseFailed, "Metadata migration failed.")
                    .detail(format!("{first_error}; preserve failed: {rename_error}"))
            })?;
            Ok(open_database(&database, &WORKSPACE_SCHEMA)?)
        }
        Err(error) => Err(error.into()),
    }
}

/// Moves a corrupt database to `target` together with its WAL, shared-memory and rollback
/// journal files. Each takes the name SQLite derives from `target`, so the set still opens
/// as one database. Left behind, they would sit beside the fresh database created in its
/// place, which deletes a stale WAL, and the recent writes in it, when it first opens.
///
/// The database moves last, and if any file cannot be moved, those already moved are put
/// back: a database is set aside whole or not at all.
fn quarantine(database: &Path, target: &Path) -> io::Result<()> {
    let mut moved = Vec::new();
    for suffix in ["-wal", "-shm", "-journal", ""] {
        let from = suffixed(database, suffix);
        let to = suffixed(target, suffix);
        match fs::rename(&from, &to) {
            Ok(()) => moved.push((from, to)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                for (from, to) in moved.into_iter().rev() {
                    let _ = fs::rename(to, from);
                }
                return Err(error);
            }
        }
    }
    Ok(())
}

/// `path` with `suffix` appended to its file name, as SQLite names a database's companions.
fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Why a metadata database could not be opened and migrated.
#[derive(Debug)]
enum MigrationError {
    /// A newer Wordyful created the database. It must be left intact.
    NewerSchema,
    /// SQLite read the file and found it corrupt, or not a database at all.
    Corrupt(rusqlite::Error),
    /// Any other failure: a busy or locked database, a full disk, an I/O or permission
    /// error. The file may well be healthy, so it must be left intact.
    Failed(rusqlite::Error),
}

impl From<rusqlite::Error> for MigrationError {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase) => {
                Self::Corrupt(error)
            }
            _ => Self::Failed(error),
        }
    }
}

impl From<MigrationError> for AppError {
    fn from(error: MigrationError) -> Self {
        match error {
            MigrationError::NewerSchema => AppError::new(
                ErrorCode::DatabaseFailed,
                "Metadata was created by a newer Wordyful version.",
            ),
            MigrationError::Corrupt(error) | MigrationError::Failed(error) => database_error(error),
        }
    }
}

/// Opens the database at `path` and brings its schema up to date in one transaction.
fn open_database(path: &Path, schema: &Schema) -> Result<Connection, MigrationError> {
    let mut connection = Connection::open(path)?;
    connection.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;",
    )?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction.execute_batch(schema.tables)?;
    let version: Option<i64> =
        transaction.query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })?;
    let version = version.unwrap_or(0);
    if version > schema.version() {
        return Err(MigrationError::NewerSchema);
    }
    if version < schema.version() {
        for (upgrade, to) in schema.upgrades.iter().zip(2..) {
            if version < to {
                transaction.execute_batch(upgrade)?;
            }
        }
        transaction.execute(
            "INSERT INTO schema_migrations(version, applied_at) VALUES(?1, ?2)",
            params![schema.version(), now()],
        )?;
    }
    transaction.commit()?;
    Ok(connection)
}

fn open_global(app: &AppHandle) -> Result<Connection, AppError> {
    let directory = app.path().app_data_dir().map_err(|error| {
        AppError::new(
            ErrorCode::DatabaseFailed,
            "Recent workspaces are unavailable.",
        )
        .detail(error.to_string())
    })?;
    fs::create_dir_all(&directory).map_err(|error| {
        AppError::new(
            ErrorCode::DatabaseFailed,
            "Recent workspaces are unavailable.",
        )
        .detail(error.to_string())
    })?;
    Ok(open_database(&directory.join("app.db"), &GLOBAL_SCHEMA)?)
}

fn read_workspace_state(connection: &Connection) -> Result<WorkspaceStateDto, AppError> {
    let document_sort = connection
        .query_row(
            "SELECT document_sort FROM documents_screen WHERE singleton = 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(database_error)?
        .map(|stored| DocumentSort::from_stored(&stored))
        .unwrap_or_default();
    let state = connection
        .query_row(
            "SELECT last_document_path, typewriter_enabled, title_bar_fade_enabled
             FROM workspace_state WHERE singleton = 1",
            [],
            |row| {
                Ok(WorkspaceStateDto {
                    last_document_path: row.get(0)?,
                    typewriter_enabled: row.get::<_, i64>(1)? != 0,
                    title_bar_fade_enabled: row.get::<_, i64>(2)? != 0,
                    document_sort,
                })
            },
        )
        .optional()
        .map_err(database_error)?;
    Ok(state.unwrap_or(WorkspaceStateDto {
        document_sort,
        ..WorkspaceStateDto::default()
    }))
}

/// Merges `patch` into the stored state. A last used document in it also becomes the first of the
/// recent ones.
///
/// Each table changes in one statement, so that updates close together, from this window or another,
/// cannot write back a stale copy of the fields they do not change.
///
/// A new row always gets a typewriter value here: a table made by version 1 defaults to off.
fn patch_workspace_state(
    connection: &mut Connection,
    patch: &WorkspaceStatePatchDto,
) -> Result<(), AppError> {
    let transaction = immediate(connection)?;
    transaction
        .execute(
            "INSERT INTO workspace_state(
               singleton, last_document_path, typewriter_enabled, title_bar_fade_enabled,
               created_at, updated_at
             ) VALUES(1, ?2, COALESCE(?3, 1), COALESCE(?4, 1), ?5, ?5)
             ON CONFLICT(singleton) DO UPDATE SET
               last_document_path = CASE WHEN ?1 THEN ?2 ELSE last_document_path END,
               typewriter_enabled = COALESCE(?3, typewriter_enabled),
               title_bar_fade_enabled = COALESCE(?4, title_bar_fade_enabled),
               updated_at = excluded.updated_at",
            params![
                patch.last_document_path.is_some(),
                patch.last_document_path.as_ref().and_then(Option::as_ref),
                patch.typewriter_enabled,
                patch.title_bar_fade_enabled,
                now(),
            ],
        )
        .map_err(database_error)?;
    if let Some(sort) = patch.document_sort {
        transaction
            .execute(
                "INSERT INTO documents_screen(singleton, document_sort) VALUES(1, ?1)
                 ON CONFLICT(singleton) DO UPDATE SET document_sort = excluded.document_sort",
                [sort.stored()],
            )
            .map_err(database_error)?;
    }
    if let Some(Some(path)) = &patch.last_document_path {
        record_recent_document(&transaction, path)?;
    }
    transaction.commit().map_err(database_error)
}

fn record_recent_document(transaction: &Transaction<'_>, path: &str) -> Result<(), AppError> {
    transaction
        .execute(
            "INSERT INTO recent_documents(path, last_used_at) VALUES(?1, ?2)
             ON CONFLICT(path) DO UPDATE SET last_used_at = excluded.last_used_at",
            [path, &now()],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM recent_documents WHERE path NOT IN (
               SELECT path FROM recent_documents ORDER BY last_used_at DESC LIMIT ?1
             )",
            [RECENT_DOCUMENTS_KEPT],
        )
        .map(|_| ())
        .map_err(database_error)
}

/// The documents that were open, the last used one first. Some may be gone by now.
fn read_recent_documents(connection: &Connection) -> Result<Vec<String>, AppError> {
    connection
        .prepare("SELECT path FROM recent_documents ORDER BY last_used_at DESC LIMIT ?1")
        .and_then(|mut statement| {
            statement
                .query_map([RECENT_DOCUMENTS_KEPT], |row| row.get(0))?
                .collect()
        })
        .map_err(database_error)
}

fn read_temporary_name(
    connection: &Connection,
    path: &str,
) -> Result<Option<TemporaryNameDto>, AppError> {
    connection
        .query_row(
            "SELECT content_hash, modified_ns, had_text FROM temporary_names WHERE path = ?1",
            [path],
            |row| {
                Ok(TemporaryNameDto {
                    content_hash: row.get(0)?,
                    modified_ns: row.get(1)?,
                    had_text: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(database_error)
}

/// Without a `name`, the one at `path` is not temporary any more.
fn write_temporary_name(
    connection: &Connection,
    path: &str,
    name: Option<&TemporaryNameDto>,
) -> Result<(), AppError> {
    match name {
        Some(name) => connection.execute(
            "INSERT INTO temporary_names(path, content_hash, modified_ns, had_text)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(path) DO UPDATE SET
               content_hash = excluded.content_hash,
               modified_ns = excluded.modified_ns,
               had_text = excluded.had_text",
            params![path, name.content_hash, name.modified_ns, name.had_text],
        ),
        None => connection.execute("DELETE FROM temporary_names WHERE path = ?1", [path]),
    }
    .map(|_| ())
    .map_err(database_error)
}

fn upsert_document(connection: &Connection, state: &DocumentMetadataDto) -> Result<(), AppError> {
    connection
        .execute(
            "INSERT INTO documents(
               path, cursor_anchor, cursor_head, scroll_top, word_count,
               reading_time_minutes, last_known_hash, last_modified_ns,
               size_bytes, last_opened_at, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(path) DO UPDATE SET
               cursor_anchor = excluded.cursor_anchor,
               cursor_head = excluded.cursor_head,
               scroll_top = excluded.scroll_top,
               word_count = excluded.word_count,
               reading_time_minutes = excluded.reading_time_minutes,
               last_known_hash = excluded.last_known_hash,
               last_modified_ns = excluded.last_modified_ns,
               size_bytes = excluded.size_bytes,
               last_opened_at = excluded.last_opened_at,
               updated_at = excluded.updated_at",
            params![
                state.path,
                state.cursor_anchor,
                state.cursor_head,
                state.scroll_top,
                state.word_count,
                state.reading_time_minutes,
                state.last_known_hash,
                state.last_modified_ns,
                state.size_bytes,
                state.last_opened_at,
                state.updated_at,
            ],
        )
        .map(|_| ())
        .map_err(database_error)
}

fn document_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DocumentMetadataDto> {
    Ok(DocumentMetadataDto {
        path: row.get(0)?,
        cursor_anchor: row.get(1)?,
        cursor_head: row.get(2)?,
        scroll_top: row.get(3)?,
        word_count: row.get(4)?,
        reading_time_minutes: row.get(5)?,
        last_known_hash: row.get(6)?,
        last_modified_ns: row.get(7)?,
        size_bytes: row.get(8)?,
        last_opened_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

/// SQL that is true when the path in `column` is the entry bound to `parameter` or lies inside it.
///
/// `'0'` is the character after `'/'`, so the range covers exactly the paths that start with
/// the entry and a slash. Unlike `LIKE`, which ignores ASCII case and has wildcards, it
/// compares exactly, as a rename that only changes case needs, and it can use the index.
fn within(column: &str, parameter: &str) -> String {
    format!(
        "({column} = {parameter}
          OR ({column} > {parameter} || '/' AND {column} < {parameter} || '0'))"
    )
}

/// Follows the entry `from`, and everything inside it, to `to` in all metadata. A document that
/// gets another name along the way no longer has a temporary one.
fn move_entry_state(connection: &mut Connection, from: &str, to: &str) -> Result<(), AppError> {
    let transaction = immediate(connection)?;
    for table in PATH_TABLES {
        move_paths(&transaction, table, from, to)?;
    }
    if Path::new(from).file_name() != Path::new(to).file_name() {
        write_temporary_name(&transaction, to, None)?;
    }
    // As in `move_paths`, a last used document at the destination was something else.
    let last = "last_document_path";
    let (source, destination) = (within(last, "?1"), within(last, "?2"));
    transaction
        .execute(
            &format!(
                "UPDATE workspace_state SET {last} =
                   CASE WHEN {source} THEN ?2 || substr({last}, length(?1) + 1) END
                 WHERE {source} OR {destination}"
            ),
            [from, to],
        )
        .map_err(database_error)?;
    transaction.commit().map_err(database_error)
}

/// Forgets the entry at `path`, and everything inside it, in all metadata.
fn forget_entry_state(connection: &mut Connection, path: &str) -> Result<(), AppError> {
    let transaction = immediate(connection)?;
    for table in PATH_TABLES {
        delete_paths(&transaction, table, path)?;
    }
    transaction.commit().map_err(database_error)
}

/// Re-keys the rows of the entry `from`, and of everything inside it, to `to`.
///
/// The entry was already moved on disk, where nothing may exist at the destination, so any
/// rows there are left over from something removed outside Wordyful. They are cleared first.
fn move_paths(
    transaction: &Transaction<'_>,
    table: &str,
    from: &str,
    to: &str,
) -> Result<(), AppError> {
    let (source, destination) = (within("path", "?1"), within("path", "?2"));
    transaction
        .execute(
            &format!("DELETE FROM {table} WHERE {destination} AND NOT {source}"),
            [from, to],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            &format!("UPDATE {table} SET path = ?2 || substr(path, length(?1) + 1) WHERE {source}"),
            [from, to],
        )
        .map_err(database_error)?;
    Ok(())
}

fn delete_paths(transaction: &Transaction<'_>, table: &str, path: &str) -> Result<(), AppError> {
    transaction
        .execute(
            &format!("DELETE FROM {table} WHERE {}", within("path", "?1")),
            [path],
        )
        .map_err(database_error)?;
    Ok(())
}

fn database_error(error: rusqlite::Error) -> AppError {
    AppError::new(
        ErrorCode::DatabaseFailed,
        "Document metadata is temporarily unavailable.",
    )
    .detail(error.to_string())
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(path: &str) -> DocumentMetadataDto {
        DocumentMetadataDto {
            path: path.into(),
            cursor_anchor: 4,
            cursor_head: 4,
            scroll_top: 12.5,
            word_count: 40,
            reading_time_minutes: 1,
            last_known_hash: "a".repeat(64),
            last_modified_ns: "10".into(),
            size_bytes: 20,
            last_opened_at: now(),
            updated_at: now(),
        }
    }

    #[test]
    fn migration_creates_the_approved_schema_and_pragmas() {
        let root = tempfile::tempdir().unwrap();
        let connection = open_workspace(root.path()).unwrap();
        for table in [
            "schema_migrations",
            "workspace_state",
            "documents_screen",
            "documents",
            "recent_documents",
            "recovery_drafts",
            "temporary_names",
        ] {
            let exists: i64 = connection
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, 1);
        }
        assert_eq!(
            connection
                .query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn concurrent_first_use_migrates_once_and_keeps_every_write() {
        let root = tempfile::tempdir().unwrap();
        let workers: Vec<_> = (0..8)
            .map(|index| {
                let root = root.path().to_path_buf();
                std::thread::spawn(move || {
                    let mut connection = open_workspace(&root)?;
                    let transaction = immediate(&mut connection)?;
                    // Each moves a folder of its own: a move replaces what its destination held.
                    let (from, to) = (format!("Old/{index}"), format!("New/{index}"));
                    upsert_document(&transaction, &document(&format!("{from}/A.md")))?;
                    move_paths(&transaction, "documents", &from, &to)?;
                    transaction.commit().map_err(database_error)
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap().unwrap();
        }

        let connection = open_workspace(root.path()).unwrap();
        let moved: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM documents WHERE path LIKE 'New/%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(moved, 8);
        let migrations: i64 = connection
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(migrations, 1);
        assert!(!fs::read_dir(root.path().join(".wordyful"))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".invalid-")));
    }

    /// Marks the connection itself: SQLite drops a temporary table when it closes.
    fn mark(connection: &mut Connection) -> Result<(), AppError> {
        connection
            .execute_batch("CREATE TEMP TABLE mark(value)")
            .map_err(database_error)
    }

    fn is_marked(connection: &mut Connection) -> Result<bool, AppError> {
        connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_temp_master WHERE name = 'mark'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map(|count| count == 1)
            .map_err(database_error)
    }

    #[test]
    fn a_session_migrates_once_and_keeps_its_connection() {
        let root = tempfile::tempdir().unwrap();
        let database = WorkspaceDatabase::new(root.path());
        assert!(
            !root.path().join(".wordyful").exists(),
            "nothing is created before metadata is needed"
        );
        database.with_connection(mark).unwrap();
        database
            .with_connection(|connection| {
                connection
                    .execute("DELETE FROM schema_migrations", [])
                    .map_err(database_error)
            })
            .unwrap();

        assert!(database.with_connection(is_marked).unwrap());
        let migrations: i64 = database
            .with_connection(|connection| {
                connection
                    .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
                        row.get(0)
                    })
                    .map_err(database_error)
            })
            .unwrap();
        assert_eq!(migrations, 0, "a later command does not migrate again");
    }

    #[test]
    fn a_failed_command_makes_the_next_one_open_the_database_again() {
        let root = tempfile::tempdir().unwrap();
        let database = WorkspaceDatabase::new(root.path());
        database.with_connection(mark).unwrap();

        let failed = database
            .with_connection(|_| Err::<(), _>(AppError::from_code(ErrorCode::DatabaseFailed)));

        assert_eq!(failed.unwrap_err().code, ErrorCode::DatabaseFailed);
        assert!(!database.with_connection(is_marked).unwrap());
    }

    #[test]
    fn a_database_that_could_not_be_opened_is_tried_again() {
        let root = tempfile::tempdir().unwrap();
        let database = WorkspaceDatabase::new(root.path());
        let blocker = root.path().join(".wordyful");
        fs::write(&blocker, "in the way").unwrap();
        assert_eq!(
            database.with_connection(mark).unwrap_err().code,
            ErrorCode::DatabaseFailed
        );

        fs::remove_file(&blocker).unwrap();

        database.with_connection(mark).unwrap();
    }

    // Windows does not let the files be deleted or renamed while they are open.
    #[cfg(unix)]
    #[test]
    fn metadata_deleted_during_a_session_is_created_again() {
        let root = tempfile::tempdir().unwrap();
        let database = WorkspaceDatabase::new(root.path());
        database
            .with_connection(|connection| upsert_document(connection, &document("Old.md")))
            .unwrap();

        fs::remove_dir_all(root.path().join(".wordyful")).unwrap();
        database
            .with_connection(|connection| upsert_document(connection, &document("New.md")))
            .unwrap();

        // Read through another connection, as the next session will.
        let connection = open_workspace(root.path()).unwrap();
        assert_eq!(document_paths(&connection), ["New.md"]);
    }

    /// An empty folder in its place would pass for the workspace the next time it is opened.
    #[cfg(unix)]
    #[test]
    fn metadata_never_brings_back_a_workspace_that_was_moved() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("Novel");
        fs::create_dir(&root).unwrap();
        let database = WorkspaceDatabase::new(&root);
        let store = |path: &'static str| {
            database.with_connection(|connection| upsert_document(connection, &document(path)))
        };
        store("Old.md").unwrap();

        fs::rename(&root, parent.path().join("Moved")).unwrap();
        let error = store("Lost.md").unwrap_err();
        assert_eq!(error.code, ErrorCode::DatabaseFailed);
        assert!(!root.exists());

        fs::rename(parent.path().join("Moved"), &root).unwrap();
        store("New.md").unwrap();
        let connection = open_workspace(&root).unwrap();
        assert_eq!(document_paths(&connection), ["New.md", "Old.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_window_follows_a_database_another_window_set_aside() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(".wordyful/workspace.db");
        // An earlier session closed, so the header is read from the database file, not the WAL.
        drop(open_workspace(root.path()).unwrap());
        let windows = [(); 2].map(|()| WorkspaceDatabase::new(root.path()));
        windows[0]
            .with_connection(|connection| upsert_document(connection, &document("Old.md")))
            .unwrap();
        let mut bytes = fs::read(&path).unwrap();
        bytes[..16].copy_from_slice(b"not a database!!");
        fs::write(&path, &bytes).unwrap();

        // The second window opens the database, finds it corrupt and starts a new one.
        windows[1]
            .with_connection(|connection| upsert_document(connection, &document("Second.md")))
            .unwrap();
        windows[0]
            .with_connection(|connection| upsert_document(connection, &document("First.md")))
            .unwrap();

        for window in &windows {
            let paths = window.with_connection(|connection| Ok(document_paths(connection)));
            assert_eq!(paths.unwrap(), ["First.md", "Second.md"]);
        }
        let connection = open_workspace(root.path()).unwrap();
        assert_eq!(document_paths(&connection), ["First.md", "Second.md"]);
    }

    fn patch(json: serde_json::Value) -> WorkspaceStatePatchDto {
        serde_json::from_value(json).unwrap()
    }

    fn workspace_state(connection: &Connection) -> (Option<String>, bool) {
        let state = read_workspace_state(connection).unwrap();
        (state.last_document_path, state.typewriter_enabled)
    }

    fn title_bar_fades(connection: &Connection) -> bool {
        read_workspace_state(connection)
            .unwrap()
            .title_bar_fade_enabled
    }

    #[test]
    fn a_workspace_state_patch_changes_only_the_fields_it_has() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let apply = |connection: &mut Connection, json| {
            patch_workspace_state(connection, &patch(json)).unwrap();
        };

        // Without a row, the defaults apply.
        assert_eq!(workspace_state(&connection), (None, true));
        // The first patch creates the row, with defaults for what it leaves out.
        apply(
            &mut connection,
            serde_json::json!({ "lastDocumentPath": "A.md" }),
        );
        assert_eq!(workspace_state(&connection), (Some("A.md".into()), true));
        apply(
            &mut connection,
            serde_json::json!({ "typewriterEnabled": false }),
        );
        assert_eq!(workspace_state(&connection), (Some("A.md".into()), false));
        apply(
            &mut connection,
            serde_json::json!({ "lastDocumentPath": "B.md" }),
        );
        assert_eq!(workspace_state(&connection), (Some("B.md".into()), false));
        apply(&mut connection, serde_json::json!({}));
        assert_eq!(workspace_state(&connection), (Some("B.md".into()), false));
        apply(
            &mut connection,
            serde_json::json!({ "lastDocumentPath": null }),
        );
        assert_eq!(workspace_state(&connection), (None, false));
        apply(
            &mut connection,
            serde_json::json!({ "typewriterEnabled": true }),
        );
        assert_eq!(workspace_state(&connection), (None, true));
        assert!(title_bar_fades(&connection));
        apply(
            &mut connection,
            serde_json::json!({ "titleBarFadeEnabled": false }),
        );
        apply(
            &mut connection,
            serde_json::json!({ "typewriterEnabled": true }),
        );
        assert_eq!(workspace_state(&connection), (None, true));
        assert!(!title_bar_fades(&connection));
    }

    #[test]
    fn documents_are_sorted_by_name_until_the_writer_chooses_otherwise() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let sort = |connection: &Connection| {
            serde_json::to_value(read_workspace_state(connection).unwrap()).unwrap()["documentSort"]
                .clone()
        };
        assert_eq!(sort(&connection), "name");

        let by_change = patch(serde_json::json!({ "documentSort": "changed" }));
        patch_workspace_state(&mut connection, &by_change).unwrap();
        // Nothing else changes it, and nothing else changes with it.
        let opened = patch(serde_json::json!({ "lastDocumentPath": "Draft.md" }));
        patch_workspace_state(&mut connection, &opened).unwrap();
        drop(connection);

        let connection = open_workspace(root.path()).unwrap();
        assert_eq!(sort(&connection), "changed");
        assert_eq!(
            workspace_state(&connection),
            (Some("Draft.md".into()), true)
        );
    }

    #[test]
    fn a_sorting_of_a_later_version_does_not_hide_the_rest_of_the_state() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let off = patch(serde_json::json!({ "typewriterEnabled": false }));
        patch_workspace_state(&mut connection, &off).unwrap();
        connection
            .execute_batch("INSERT INTO documents_screen VALUES(1, 'by-length')")
            .unwrap();
        assert_eq!(workspace_state(&connection), (None, false));
        assert_eq!(
            read_workspace_state(&connection).unwrap().document_sort,
            DocumentSort::Name
        );
    }

    #[test]
    fn the_sorting_does_not_make_older_builds_refuse_the_database() {
        let root = tempfile::tempdir().unwrap();
        let connection = open_workspace(root.path()).unwrap();
        let version: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 3);
    }

    /// Creates the workspace database as an earlier version did, and runs `rows` in it.
    fn create_version(version: i64, root: &Path, rows: &str) {
        let typewriter_default = i64::from(version > 1);
        let metadata_directory = root.join(".wordyful");
        fs::create_dir(&metadata_directory).unwrap();
        Connection::open(metadata_directory.join("workspace.db"))
            .unwrap()
            .execute_batch(&format!(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 INSERT INTO schema_migrations(version, applied_at) VALUES({version}, 'then');
                 CREATE TABLE workspace_state(
                   singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                   last_document_path TEXT,
                   typewriter_enabled INTEGER NOT NULL DEFAULT {typewriter_default} CHECK (typewriter_enabled IN (0, 1)),
                   created_at TEXT NOT NULL,
                   updated_at TEXT NOT NULL
                 );
                 {rows}"
            ))
            .unwrap();
    }

    #[test]
    fn version_1_typewriter_values_are_reset_once() {
        let root = tempfile::tempdir().unwrap();
        create_version(
            1,
            root.path(),
            "INSERT INTO workspace_state VALUES(1, 'Draft.md', 0, 'then', 'then');",
        );

        let mut connection = open_workspace(root.path()).unwrap();
        assert_eq!(
            workspace_state(&connection),
            (Some("Draft.md".into()), true)
        );

        // From here on the value is the user's choice.
        let off = patch(serde_json::json!({ "typewriterEnabled": false }));
        patch_workspace_state(&mut connection, &off).unwrap();
        drop(connection);
        let connection = open_workspace(root.path()).unwrap();
        assert_eq!(
            workspace_state(&connection),
            (Some("Draft.md".into()), false)
        );
    }

    #[test]
    fn a_version_1_database_without_state_gets_typewriter_mode_on() {
        let root = tempfile::tempdir().unwrap();
        create_version(1, root.path(), "");
        let mut connection = open_workspace(root.path()).unwrap();
        // The table keeps the column default of version 1, which is off.
        let opened = patch(serde_json::json!({ "lastDocumentPath": "Draft.md" }));
        patch_workspace_state(&mut connection, &opened).unwrap();
        assert_eq!(
            workspace_state(&connection),
            (Some("Draft.md".into()), true)
        );
    }

    #[test]
    fn older_databases_get_the_fading_title_bar_and_keep_their_state() {
        for version in [1, 2] {
            let root = tempfile::tempdir().unwrap();
            create_version(
                version,
                root.path(),
                "INSERT INTO workspace_state VALUES(1, 'Draft.md', 0, 'then', 'then');",
            );

            let mut connection = open_workspace(root.path()).unwrap();
            assert!(title_bar_fades(&connection), "version {version}");
            // Only the values of version 1 were not chosen by anyone.
            assert_eq!(
                workspace_state(&connection),
                (Some("Draft.md".into()), version == 1)
            );

            let off = patch(serde_json::json!({ "titleBarFadeEnabled": false }));
            patch_workspace_state(&mut connection, &off).unwrap();
            drop(connection);
            let connection = open_workspace(root.path()).unwrap();
            assert!(!title_bar_fades(&connection), "version {version}");
        }
    }

    #[test]
    fn older_databases_without_state_get_the_fading_title_bar() {
        for version in [1, 2] {
            let root = tempfile::tempdir().unwrap();
            create_version(version, root.path(), "");
            let mut connection = open_workspace(root.path()).unwrap();
            let opened = patch(serde_json::json!({ "lastDocumentPath": "Draft.md" }));
            patch_workspace_state(&mut connection, &opened).unwrap();
            assert!(title_bar_fades(&connection), "version {version}");
        }
    }

    #[test]
    fn the_global_database_stays_readable_for_version_1_builds() {
        let directory = tempfile::tempdir().unwrap();
        let connection = open_database(&directory.path().join("app.db"), &GLOBAL_SCHEMA).unwrap();
        let version: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 1);
    }

    #[test]
    fn an_existing_global_database_gets_the_window_placement_and_keeps_the_rest() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("app.db");
        // As version 1 created it, before window placements were stored.
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE schema_migrations (
                   version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
                 );
                 CREATE TABLE recent_workspaces (
                   canonical_path TEXT PRIMARY KEY, bookmark BLOB,
                   display_name TEXT NOT NULL, last_opened_at TEXT NOT NULL
                 );
                 INSERT INTO schema_migrations VALUES(1, '2026-01-01T00:00:00Z');
                 INSERT INTO recent_workspaces
                   VALUES('/writing/novel', NULL, 'novel', '2026-01-01T00:00:00Z');",
            )
            .unwrap();

        let connection = open_database(&path, &GLOBAL_SCHEMA).unwrap();
        assert_eq!(read_window_placement(&connection).unwrap(), None);
        let placement = Placement {
            rect: Rect {
                x: -1200.5,
                y: 40.0,
                width: 900.0,
                height: 700.0,
            },
            zoomed: true,
            full_screen: false,
        };
        write_window_placement(&connection, placement).unwrap();
        assert_eq!(read_window_placement(&connection).unwrap(), Some(placement));

        // There is only one, and the last one counts.
        let moved = Placement {
            zoomed: false,
            full_screen: true,
            ..placement
        };
        write_window_placement(&connection, moved).unwrap();
        assert_eq!(read_window_placement(&connection).unwrap(), Some(moved));

        let recent = read_recent(&connection).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].canonical_path, "/writing/novel");
        let versions: (i64, i64) = connection
            .query_row(
                "SELECT COUNT(*), MAX(version) FROM schema_migrations",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(versions, (1, 1));
    }

    #[test]
    fn concurrent_workspace_state_patches_keep_each_other() {
        let root = tempfile::tempdir().unwrap();
        open_workspace(root.path()).unwrap();
        for round in 0..20 {
            let path = format!("{round}.md");
            let enabled = round % 2 == 0;
            let workers = [
                patch(serde_json::json!({ "lastDocumentPath": path })),
                patch(serde_json::json!({ "typewriterEnabled": enabled })),
            ]
            .map(|patch| {
                let root = root.path().to_path_buf();
                std::thread::spawn(move || {
                    patch_workspace_state(&mut open_workspace(&root)?, &patch)
                })
            });
            for worker in workers {
                worker.join().unwrap().unwrap();
            }
            let connection = open_workspace(root.path()).unwrap();
            assert_eq!(workspace_state(&connection), (Some(path), enabled));
        }
    }

    #[test]
    fn successful_metadata_commit_removes_only_its_recovery_draft() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let draft = RecoveryDraftDto {
            path: "Draft.md".into(),
            base_hash: "b".repeat(64),
            created_at: now(),
            updated_at: now(),
        };
        connection.execute(
            "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
            params![draft.path, draft.base_hash, b"candidate", draft.created_at, draft.updated_at],
        ).unwrap();
        let transaction = connection.transaction().unwrap();
        upsert_document(&transaction, &document("Draft.md")).unwrap();
        transaction
            .execute("DELETE FROM recovery_drafts WHERE path = ?1", ["Draft.md"])
            .unwrap();
        transaction.commit().unwrap();
        let drafts: i64 = connection
            .query_row("SELECT COUNT(*) FROM recovery_drafts", [], |row| row.get(0))
            .unwrap();
        let documents: i64 = connection
            .query_row("SELECT COUNT(*) FROM documents", [], |row| row.get(0))
            .unwrap();
        assert_eq!((documents, drafts), (1, 0));
    }

    #[test]
    fn only_a_folder_in_the_recent_list_can_be_reopened() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("app.db");
        let mut connection = open_database(&database, &GLOBAL_SCHEMA).unwrap();
        let refused = |connection: &Connection, path: &str| {
            find_recent(connection, path).unwrap_err().code == ErrorCode::InvalidPath
        };
        assert!(refused(&connection, "/writing/novel"));

        insert_recent(&mut connection, Path::new("/writing/novel"), "novel").unwrap();

        assert!(find_recent(&connection, "/writing/novel").is_ok());
        for path in [
            "",
            "/",
            "/writing",
            "/writing/novel/",
            "/writing/novel/drafts",
            "/writing/novel/../../etc",
            "/writing/Novel",
            "/writing/%",
        ] {
            assert!(refused(&connection, path), "{path}");
        }

        // Ten newer folders push the first one off the list.
        for index in 0..10 {
            let root = format!("/writing/{index}");
            insert_recent(&mut connection, Path::new(&root), "newer").unwrap();
        }
        assert!(refused(&connection, "/writing/novel"));
        assert!(find_recent(&connection, "/writing/0").is_ok());
    }

    #[test]
    fn using_a_workspace_puts_it_first_but_never_back_in_the_list() {
        let directory = tempfile::tempdir().unwrap();
        let mut connection =
            open_database(&directory.path().join("app.db"), &GLOBAL_SCHEMA).unwrap();
        let [novel, notes] = ["/writing/novel", "/writing/notes"].map(Path::new);
        let recent = |connection: &Connection| -> Vec<String> {
            let listed = read_recent(connection).unwrap();
            listed.into_iter().map(|item| item.canonical_path).collect()
        };
        insert_recent(&mut connection, novel, "novel").unwrap();
        insert_recent(&mut connection, notes, "notes").unwrap();
        assert_eq!(recent(&connection), ["/writing/notes", "/writing/novel"]);

        let earlier = now();
        update_last_use(&connection, novel, &now()).unwrap();
        assert_eq!(recent(&connection), ["/writing/novel", "/writing/notes"]);

        // Windows report their focus concurrently, so an older one can arrive last.
        update_last_use(&connection, notes, &earlier).unwrap();
        assert_eq!(recent(&connection), ["/writing/novel", "/writing/notes"]);

        connection
            .execute(
                "DELETE FROM recent_workspaces WHERE canonical_path = '/writing/novel'",
                [],
            )
            .unwrap();
        update_last_use(&connection, novel, &now()).unwrap();
        assert_eq!(recent(&connection), ["/writing/notes"]);
    }

    #[test]
    fn the_last_used_document_moves_with_its_file() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let mut moved = |last: &str, from: &str, to: &str| {
            let stored = patch(serde_json::json!({ "lastDocumentPath": last }));
            patch_workspace_state(&mut connection, &stored).unwrap();
            move_entry_state(&mut connection, from, to).unwrap();
            workspace_state(&connection).0
        };
        let some = |path: &str| Some(path.to_owned());

        assert_eq!(moved("Draft.md", "Draft.md", "Final.md"), some("Final.md"));
        assert_eq!(
            moved("Part/Draft.md", "Part", "Book"),
            some("Book/Draft.md")
        );
        assert_eq!(moved("notes/A.md", "notes", "Notes"), some("Notes/A.md"));
        assert_eq!(moved("Party/A.md", "Part", "Book"), some("Party/A.md"));
        // It was removed outside Wordyful, and another document takes its place.
        assert_eq!(moved("Gone.md", "Draft.md", "Gone.md"), None);
    }

    fn use_documents(connection: &mut Connection, paths: &[&str]) {
        for path in paths {
            let used = patch(serde_json::json!({ "lastDocumentPath": path }));
            patch_workspace_state(connection, &used).unwrap();
        }
    }

    #[test]
    fn recent_documents_are_listed_by_their_last_use() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        assert!(read_recent_documents(&connection).unwrap().is_empty());

        use_documents(&mut connection, &["A.md", "Part/B.md", "A.md"]);
        // Neither of these is a use.
        for other in [
            serde_json::json!({ "typewriterEnabled": false }),
            serde_json::json!({ "lastDocumentPath": null }),
        ] {
            patch_workspace_state(&mut connection, &patch(other)).unwrap();
        }
        assert_eq!(
            read_recent_documents(&connection).unwrap(),
            ["A.md", "Part/B.md"]
        );
    }

    #[test]
    fn only_the_latest_recent_documents_are_kept() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let paths: Vec<_> = (1..=60).map(|index| format!("{index}.md")).collect();
        use_documents(
            &mut connection,
            &paths.iter().map(String::as_str).collect::<Vec<_>>(),
        );
        let recent = read_recent_documents(&connection).unwrap();
        assert_eq!(recent.len(), 50);
        assert_eq!(recent[0], "60.md");
        assert_eq!(recent[49], "11.md");
    }

    #[test]
    fn recent_documents_follow_renames_and_moves() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        use_documents(
            &mut connection,
            &[
                "Gone.md",
                "Party/C.md",
                "Part/Sub/B.md",
                "Part/A.md",
                "D.md",
            ],
        );

        move_entry_state(&mut connection, "Part", "Book").unwrap();
        assert_eq!(
            read_recent_documents(&connection).unwrap(),
            [
                "D.md",
                "Book/A.md",
                "Book/Sub/B.md",
                "Party/C.md",
                "Gone.md"
            ]
        );

        // It was removed outside Wordyful, and another document takes its place.
        move_entry_state(&mut connection, "Book/A.md", "Gone.md").unwrap();
        assert_eq!(
            read_recent_documents(&connection).unwrap(),
            ["D.md", "Gone.md", "Book/Sub/B.md", "Party/C.md"]
        );
    }

    #[test]
    fn trashing_an_entry_forgets_everything_about_it() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        let paths = ["Party/C.md", "Part/Sub/B.md", "Part/A.md", "D.md"];
        use_documents(&mut connection, &paths);
        insert_documents(&connection, &paths);
        for path in paths {
            insert_draft(&connection, path, "draft");
            let name = temporary_name("empty", false);
            write_temporary_name(&connection, path, Some(&name)).unwrap();
        }

        forget_entry_state(&mut connection, "Part").unwrap();
        forget_entry_state(&mut connection, "D.md").unwrap();

        assert_eq!(read_recent_documents(&connection).unwrap(), ["Party/C.md"]);
        assert_eq!(document_paths(&connection), ["Party/C.md"]);
        let drafts: Vec<String> = connection
            .prepare("SELECT path FROM recovery_drafts")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(drafts, ["Party/C.md"]);
        assert_eq!(temporary_names(&connection), ["Party/C.md"]);
    }

    fn temporary_name(content_hash: &str, had_text: bool) -> TemporaryNameDto {
        TemporaryNameDto {
            content_hash: content_hash.into(),
            modified_ns: "10".into(),
            had_text,
        }
    }

    fn temporary_names(connection: &Connection) -> Vec<String> {
        connection
            .prepare("SELECT path FROM temporary_names ORDER BY path")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn a_temporary_name_is_stored_until_it_is_cleared() {
        let root = tempfile::tempdir().unwrap();
        let connection = open_workspace(root.path()).unwrap();
        let read = || read_temporary_name(&connection, "Untitled.md").unwrap();
        assert_eq!(read(), None);

        for name in [temporary_name("empty", false), temporary_name("text", true)] {
            write_temporary_name(&connection, "Untitled.md", Some(&name)).unwrap();
            assert_eq!(read(), Some(name));
        }
        assert_eq!(
            read_temporary_name(&connection, "Part/Untitled.md").unwrap(),
            None
        );

        write_temporary_name(&connection, "Untitled.md", None).unwrap();
        assert_eq!(read(), None);
    }

    #[test]
    fn a_temporary_name_stays_when_moved_but_not_when_renamed() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        for path in ["Untitled.md", "Part/Untitled.md", "Part/Untitled-01.md"] {
            let name = temporary_name(path, false);
            write_temporary_name(&connection, path, Some(&name)).unwrap();
        }

        move_entry_state(&mut connection, "Part", "Book").unwrap();
        assert_eq!(
            temporary_names(&connection),
            ["Book/Untitled-01.md", "Book/Untitled.md", "Untitled.md"]
        );

        move_entry_state(&mut connection, "Book/Untitled-01.md", "Untitled-01.md").unwrap();
        assert_eq!(
            read_temporary_name(&connection, "Untitled-01.md").unwrap(),
            Some(temporary_name("Part/Untitled-01.md", false))
        );

        for (from, to) in [
            ("Untitled-01.md", "Shopping list.md"),
            ("Untitled.md", "untitled.md"),
        ] {
            move_entry_state(&mut connection, from, to).unwrap();
        }
        assert_eq!(temporary_names(&connection), ["Book/Untitled.md"]);

        // It was removed outside Wordyful, and a document with a chosen name takes its place.
        move_entry_state(&mut connection, "Untitled.md", "Book/Untitled.md").unwrap();
        assert!(temporary_names(&connection).is_empty());
    }

    /// Version 3 databases were made with and without the table.
    #[test]
    fn recent_documents_start_with_those_opened_before_they_were_kept() {
        let root = tempfile::tempdir().unwrap();
        let connection = open_workspace(root.path()).unwrap();
        for (path, opened) in [("Old.md", "01"), ("New.md", "03"), ("Middle.md", "02")] {
            let mut document = document(path);
            document.last_opened_at = format!("2026-12-{opened}T10:00:00.000Z");
            upsert_document(&connection, &document).unwrap();
        }
        connection
            .execute_batch("DROP TABLE recent_documents")
            .unwrap();
        drop(connection);

        let mut connection = open_workspace(root.path()).unwrap();
        assert_eq!(
            read_recent_documents(&connection).unwrap(),
            ["New.md", "Middle.md", "Old.md"]
        );

        // From here on only uses count, and not when a document was saved.
        use_documents(&mut connection, &["Old.md"]);
        insert_documents(&connection, &["Middle.md"]);
        drop(connection);
        let connection = open_workspace(root.path()).unwrap();
        assert_eq!(
            read_recent_documents(&connection).unwrap(),
            ["Old.md", "New.md", "Middle.md"]
        );
        let version: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 3, "older builds can still open the database");
    }

    #[test]
    fn corrupt_database_is_preserved_before_rebuild() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join(".wordyful")).unwrap();
        fs::write(root.path().join(".wordyful/workspace.db"), b"not sqlite").unwrap();
        open_workspace(root.path()).unwrap();
        let preserved = fs::read_dir(root.path().join(".wordyful"))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("workspace.db.invalid-")
            });
        assert!(preserved);
        assert!(open_workspace(root.path()).is_ok());
    }

    #[test]
    fn a_corrupt_database_is_set_aside_with_its_wal_and_recovery_drafts() {
        let root = tempfile::tempdir().unwrap();
        let metadata_directory = root.path().join(".wordyful");
        let database = metadata_directory.join("workspace.db");
        // An earlier session closed, which put the schema in the database file. Until then the
        // WAL has a good copy of the header, and SQLite never reads the damaged one.
        drop(open_workspace(root.path()).unwrap());
        // A connection that stays open keeps its draft in the WAL, as a crash or another
        // command would, and stops SQLite folding the WAL back into the database file.
        let holder = open_workspace(root.path()).unwrap();
        holder
            .execute(
                "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5)",
                params!["Draft.md", "b".repeat(64), b"unsaved words", now(), now()],
            )
            .unwrap();
        let wal = fs::read(suffixed(&database, "-wal")).unwrap();
        assert!(!wal.is_empty(), "the draft is in the WAL");
        let mut bytes = fs::read(&database).unwrap();
        let header = bytes[..16].to_vec();
        bytes[..16].copy_from_slice(b"not a database!!");
        fs::write(&database, &bytes).unwrap();

        open_workspace(root.path()).unwrap();

        let mut set_aside: Vec<String> = fs::read_dir(&metadata_directory)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("workspace.db.invalid-"))
            .collect();
        set_aside.sort();
        let invalid = set_aside[0].clone();
        assert_eq!(
            set_aside,
            [
                invalid.clone(),
                format!("{invalid}-shm"),
                format!("{invalid}-wal")
            ]
        );
        let invalid = metadata_directory.join(invalid);
        assert_eq!(fs::read(suffixed(&invalid, "-wal")).unwrap(), wal);

        // With its header repaired, the set-aside database opens with its WAL and the draft.
        let mut bytes = fs::read(&invalid).unwrap();
        bytes[..16].copy_from_slice(&header);
        fs::write(&invalid, &bytes).unwrap();
        let recovered: Vec<u8> = Connection::open(&invalid)
            .unwrap()
            .query_row(
                "SELECT markdown_bytes FROM recovery_drafts WHERE path = 'Draft.md'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(recovered, b"unsaved words");

        let drafts: i64 = open_workspace(root.path())
            .unwrap()
            .query_row("SELECT COUNT(*) FROM recovery_drafts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(drafts, 0, "the rebuilt database starts empty");
        drop(holder);
    }

    #[test]
    fn a_database_is_set_aside_whole_or_not_at_all() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("workspace.db");
        let files = [("", "database"), ("-wal", "wal"), ("-shm", "shm")];
        for (suffix, contents) in files {
            fs::write(suffixed(&database, suffix), contents).unwrap();
        }
        let target = directory.path().join("workspace.db.invalid-test");
        // The shared-memory file cannot move once the WAL has.
        fs::create_dir(suffixed(&target, "-shm")).unwrap();

        assert!(quarantine(&database, &target).is_err());

        for (suffix, contents) in files {
            assert_eq!(
                fs::read_to_string(suffixed(&database, suffix)).unwrap(),
                contents
            );
        }
        assert!(!suffixed(&target, "-wal").exists());
        assert!(!target.exists());
    }

    #[test]
    fn only_corruption_sets_a_database_aside() {
        use rusqlite::ffi;
        let classify = |code| {
            MigrationError::from(rusqlite::Error::SqliteFailure(ffi::Error::new(code), None))
        };
        for code in [ffi::SQLITE_CORRUPT, ffi::SQLITE_NOTADB] {
            assert!(
                matches!(classify(code), MigrationError::Corrupt(_)),
                "code {code}"
            );
        }
        for code in [
            ffi::SQLITE_BUSY,
            ffi::SQLITE_LOCKED,
            ffi::SQLITE_FULL,
            ffi::SQLITE_IOERR,
            ffi::SQLITE_CANTOPEN,
            ffi::SQLITE_READONLY,
            ffi::SQLITE_PERM,
        ] {
            assert!(
                matches!(classify(code), MigrationError::Failed(_)),
                "code {code}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_database_that_cannot_be_migrated_in_place_is_reported_and_never_set_aside() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        open_workspace(root.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at)
                 VALUES('Draft.md', 'base', x'00', 'then', 'then');
                 ALTER TABLE workspace_state DROP COLUMN title_bar_fade_enabled;
                 UPDATE schema_migrations SET version = 2;",
            )
            .unwrap();
        // An older database must be written to migrate, which a read-only file refuses as a
        // full disk would.
        let database = root.path().join(".wordyful/workspace.db");
        fs::set_permissions(&database, fs::Permissions::from_mode(0o444)).unwrap();
        if fs::OpenOptions::new().write(true).open(&database).is_ok() {
            return; // File permissions do not bind this user, as for root.
        }

        let error = open_workspace(root.path()).unwrap_err();

        assert_eq!(error.code, ErrorCode::DatabaseFailed);
        assert!(!fs::read_dir(root.path().join(".wordyful"))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".invalid-")));
        // SQLite gives the WAL it created the database's mode.
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::set_permissions(
                suffixed(&database, suffix),
                fs::Permissions::from_mode(0o644),
            );
        }
        let drafts: i64 = open_workspace(root.path())
            .unwrap()
            .query_row("SELECT COUNT(*) FROM recovery_drafts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(drafts, 1, "the healthy database keeps its recovery draft");
    }

    #[test]
    fn a_busy_database_is_reported_and_never_set_aside() {
        let root = tempfile::tempdir().unwrap();
        let mut holder = open_workspace(root.path()).unwrap();
        upsert_document(&holder, &document("Draft.md")).unwrap();
        // Holds the write lock past the busy timeout, as a slow write on a slow disk would.
        let transaction = immediate(&mut holder).unwrap();

        let error = open_workspace(root.path()).unwrap_err();
        transaction.commit().unwrap();

        assert_eq!(error.code, ErrorCode::DatabaseFailed);
        assert!(!fs::read_dir(root.path().join(".wordyful"))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".invalid-")));
        let connection = open_workspace(root.path()).unwrap();
        let documents: i64 = connection
            .query_row("SELECT COUNT(*) FROM documents", [], |row| row.get(0))
            .unwrap();
        assert_eq!(documents, 1, "the healthy database keeps its metadata");
    }

    #[test]
    fn newer_schema_is_left_intact_and_opened_degraded() {
        let root = tempfile::tempdir().unwrap();
        let metadata_directory = root.path().join(".wordyful");
        fs::create_dir(&metadata_directory).unwrap();
        let database = metadata_directory.join("workspace.db");
        let connection = Connection::open(&database).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 INSERT INTO schema_migrations(version, applied_at) VALUES(999, 'future');
                 CREATE TABLE future_data(value TEXT NOT NULL);
                 INSERT INTO future_data(value) VALUES('keep me');",
            )
            .unwrap();
        drop(connection);

        let error = open_workspace(root.path()).unwrap_err();
        assert_eq!(error.code, ErrorCode::DatabaseFailed);
        assert!(error.message.contains("newer Wordyful version"));
        assert!(!fs::read_dir(&metadata_directory)
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with("workspace.db.invalid-")));

        let connection = Connection::open(database).unwrap();
        assert_eq!(
            connection
                .query_row("SELECT value FROM future_data", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "keep me"
        );
    }

    #[test]
    fn folder_move_updates_document_and_draft_paths_together() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        upsert_document(&connection, &document("Old/Draft.md")).unwrap();
        connection.execute(
            "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
            params!["Old/Draft.md", "b".repeat(64), b"candidate", now(), now()],
        ).unwrap();
        let transaction = connection.transaction().unwrap();
        move_paths(&transaction, "documents", "Old", "New").unwrap();
        move_paths(&transaction, "recovery_drafts", "Old", "New").unwrap();
        transaction.commit().unwrap();
        let document_path: String = connection
            .query_row("SELECT path FROM documents", [], |row| row.get(0))
            .unwrap();
        let draft_path: String = connection
            .query_row("SELECT path FROM recovery_drafts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            (document_path, draft_path),
            ("New/Draft.md".into(), "New/Draft.md".into())
        );
    }

    fn insert_draft(connection: &Connection, path: &str, markdown: &str) {
        connection
            .execute(
                "INSERT INTO recovery_drafts(path, base_hash, markdown_bytes, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![path, "b".repeat(64), markdown.as_bytes(), now(), now()],
            )
            .unwrap();
    }

    fn insert_documents(connection: &Connection, paths: &[&str]) {
        for path in paths {
            upsert_document(connection, &document(path)).unwrap();
        }
    }

    fn document_paths(connection: &Connection) -> Vec<String> {
        connection
            .prepare("SELECT path FROM documents ORDER BY path")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn a_move_replaces_stale_rows_at_the_destination() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        insert_documents(
            &connection,
            &["New/Draft.md", "New/Gone.md", "Newer/Keep.md"],
        );
        let mut moved = document("Old/Draft.md");
        moved.cursor_anchor = 99;
        upsert_document(&connection, &moved).unwrap();
        insert_draft(&connection, "New/Draft.md", "stale");
        insert_draft(&connection, "New/Gone.md", "stale");
        insert_draft(&connection, "Old/Draft.md", "current");

        let transaction = immediate(&mut connection).unwrap();
        move_paths(&transaction, "documents", "Old", "New").unwrap();
        move_paths(&transaction, "recovery_drafts", "Old", "New").unwrap();
        transaction.commit().unwrap();

        assert_eq!(
            document_paths(&connection),
            ["New/Draft.md", "Newer/Keep.md"]
        );
        let cursor: i64 = connection
            .query_row(
                "SELECT cursor_anchor FROM documents WHERE path = 'New/Draft.md'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor, 99);
        let drafts: Vec<(String, Vec<u8>)> = connection
            .prepare("SELECT path, markdown_bytes FROM recovery_drafts")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(drafts, [("New/Draft.md".into(), b"current".to_vec())]);
    }

    #[test]
    fn a_case_only_move_keeps_the_rows_it_moves() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        insert_documents(&connection, &["notes/A.md", "notes/sub/B.md"]);
        let transaction = immediate(&mut connection).unwrap();
        move_paths(&transaction, "documents", "notes", "Notes").unwrap();
        // Moving an entry onto itself changes nothing.
        move_paths(&transaction, "documents", "Notes", "Notes").unwrap();
        transaction.commit().unwrap();
        assert_eq!(
            document_paths(&connection),
            ["Notes/A.md", "Notes/sub/B.md"]
        );
    }

    #[test]
    fn moves_and_deletes_match_paths_exactly() {
        let root = tempfile::tempdir().unwrap();
        let mut connection = open_workspace(root.path()).unwrap();
        // Wildcards, letter case, and characters that sort on either side of `/`.
        let others = [
            "100x_é/A.md",
            "100%_É/A.md",
            "100%_é-old/A.md",
            "100%_é.md",
            "100%_é0/A.md",
        ];
        insert_documents(&connection, &others);
        insert_documents(&connection, &["100%_é/A.md", "100%_é/sub/B.md"]);

        let transaction = immediate(&mut connection).unwrap();
        move_paths(&transaction, "documents", "100%_é", "Žurnal").unwrap();
        transaction.commit().unwrap();
        let paths = document_paths(&connection);
        assert_eq!(paths.len(), others.len() + 2);
        for path in others.into_iter().chain(["Žurnal/A.md", "Žurnal/sub/B.md"]) {
            assert!(paths.iter().any(|kept| kept == path), "{path}: {paths:?}");
        }

        insert_documents(&connection, &["100%_é/A.md", "100%_é/sub/B.md"]);
        let transaction = immediate(&mut connection).unwrap();
        delete_paths(&transaction, "documents", "100%_é").unwrap();
        delete_paths(&transaction, "documents", "Žurnal/A.md").unwrap();
        transaction.commit().unwrap();
        let paths = document_paths(&connection);
        assert_eq!(paths.len(), others.len() + 1);
        for path in others.into_iter().chain(["Žurnal/sub/B.md"]) {
            assert!(paths.iter().any(|kept| kept == path), "{path}: {paths:?}");
        }
    }
}
