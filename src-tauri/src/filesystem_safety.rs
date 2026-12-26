use crate::error::ErrorCode;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    fs::{self, File, Metadata, OpenOptions, Permissions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::SystemTime,
};
use tempfile::Builder;
use thiserror::Error;

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;

const TEMP_PREFIX: &str = ".wordyful-write-";
const TEMP_SUFFIX: &str = ".tmp";

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub struct ContentHash([u8; 32]);

impl ContentHash {
    #[must_use]
    pub fn digest(bytes: &[u8]) -> Self {
        Self(Sha256::digest(bytes).into())
    }

    #[must_use]
    pub fn to_hex(self) -> String {
        let mut output = String::with_capacity(64);
        for byte in self.0 {
            use fmt::Write as _;
            write!(output, "{byte:02x}").expect("writing to a String cannot fail");
        }
        output
    }
}

impl fmt::Display for ContentHash {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.to_hex())
    }
}

impl fmt::Debug for ContentHash {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("ContentHash")
            .field(&self.to_hex())
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileIdentity {
    pub device: u64,
    pub inode: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileSnapshot {
    pub bytes: Vec<u8>,
    pub hash: ContentHash,
    pub identity: FileIdentity,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteCheckpoint {
    BeforeTempCreate,
    AfterInitialValidation,
    AfterTempCreate,
    AfterBytesWritten,
    AfterDataSync,
    AfterPermissionsCopied,
    AfterMetadataSync,
    AfterFinalValidation,
    AfterReplacement,
    AfterDirectorySync,
}

impl fmt::Display for WriteCheckpoint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{self:?}")
    }
}

pub trait WriteFaultInjector {
    fn checkpoint(&mut self, checkpoint: WriteCheckpoint) -> io::Result<()>;
}

impl<F> WriteFaultInjector for F
where
    F: FnMut(WriteCheckpoint) -> io::Result<()>,
{
    fn checkpoint(&mut self, checkpoint: WriteCheckpoint) -> io::Result<()> {
        self(checkpoint)
    }
}

#[derive(Default)]
pub struct NoFaults;

impl WriteFaultInjector for NoFaults {
    fn checkpoint(&mut self, _checkpoint: WriteCheckpoint) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug)]
pub struct AtomicWriteRequest<'a> {
    pub path: &'a Path,
    pub expected_hash: ContentHash,
    pub bytes: &'a [u8],
    pub revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingWrite {
    pub path: PathBuf,
    pub expected_old_hash: ContentHash,
    pub candidate_new_hash: ContentHash,
    pub revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AtomicWriteResult {
    pub snapshot: FileSnapshot,
    pub write: PendingWrite,
    /// The written file's modification time, read from the written file itself, so it stays
    /// true to `snapshot` even if the path is replaced again once the write lock is released.
    pub modified: SystemTime,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WatchDecision {
    KnownBase(FileSnapshot),
    SelfWrite(FileSnapshot),
    ExternalChange(FileSnapshot),
    Missing,
}

#[derive(Debug, Error)]
pub enum PersistenceError {
    #[error("path is not a Markdown file: {path}")]
    InvalidMarkdownPath { path: PathBuf },
    #[error("file was not found: {path}")]
    NotFound { path: PathBuf },
    #[error("target is not a regular, non-symlink file: {path}")]
    InvalidTarget { path: PathBuf },
    #[error("permission was denied for {path}: {source}")]
    PermissionDenied {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to read {path}: {source}")]
    ReadFailed {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("external conflict for {path}: expected {expected}, found {actual:?}")]
    ExternalConflict {
        path: PathBuf,
        expected: ContentHash,
        actual: Option<ContentHash>,
    },
    #[error("write failed for {path} at {checkpoint} (replaced={replaced}): {source}")]
    WriteFailed {
        path: PathBuf,
        checkpoint: WriteCheckpoint,
        replaced: bool,
        #[source]
        source: io::Error,
    },
}

impl PersistenceError {
    #[must_use]
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::InvalidMarkdownPath { .. } | Self::InvalidTarget { .. } => ErrorCode::InvalidPath,
            Self::NotFound { .. } => ErrorCode::NotFound,
            Self::PermissionDenied { .. } => ErrorCode::PermissionDenied,
            Self::ReadFailed { .. } => ErrorCode::ReadFailed,
            Self::WriteFailed { .. } => ErrorCode::WriteFailed,
            Self::ExternalConflict { .. } => ErrorCode::ExternalConflict,
        }
    }
}

struct TargetState {
    snapshot: FileSnapshot,
    permissions: Permissions,
}

type PathLocks = Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>;

fn path_locks() -> &'static PathLocks {
    static LOCKS: OnceLock<PathLocks> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The lock that serializes writes to one file. `conditional_atomic_replace` holds it from
/// its first check through the replacement; anything else that writes a file a save may
/// target holds it too. Take it after any coarser lock, never before.
#[must_use]
pub fn path_lock(path: &Path) -> Arc<Mutex<()>> {
    let mut locks = path_locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(
        locks
            .entry(lock_key(path))
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

#[must_use]
pub fn sha256(bytes: &[u8]) -> ContentHash {
    ContentHash::digest(bytes)
}

pub fn read_markdown(path: &Path) -> Result<FileSnapshot, PersistenceError> {
    validate_markdown_path(path)?;
    read_target(path).map(|state| state.snapshot)
}

pub fn conditional_atomic_replace<I: WriteFaultInjector>(
    request: AtomicWriteRequest<'_>,
    injector: &mut I,
) -> Result<AtomicWriteResult, PersistenceError> {
    validate_markdown_path(request.path)?;

    let path_lock = path_lock(request.path);
    let _guard = path_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::BeforeTempCreate,
        false,
    )?;

    let initial = read_for_conditional_write(request.path, request.expected_hash)?;
    if initial.snapshot.hash != request.expected_hash {
        return Err(PersistenceError::ExternalConflict {
            path: request.path.to_path_buf(),
            expected: request.expected_hash,
            actual: Some(initial.snapshot.hash),
        });
    }
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterInitialValidation,
        false,
    )?;

    let parent = request
        .path
        .parent()
        .ok_or_else(|| PersistenceError::InvalidMarkdownPath {
            path: request.path.to_path_buf(),
        })?;
    let mut temporary = Builder::new()
        .prefix(TEMP_PREFIX)
        .suffix(TEMP_SUFFIX)
        .tempfile_in(parent)
        .map_err(|source| {
            write_error(
                request.path,
                WriteCheckpoint::AfterTempCreate,
                false,
                source,
            )
        })?;
    set_restrictive_permissions(temporary.as_file()).map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterTempCreate,
            false,
            source,
        )
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterTempCreate,
        false,
    )?;

    temporary
        .as_file_mut()
        .write_all(request.bytes)
        .map_err(|source| {
            write_error(
                request.path,
                WriteCheckpoint::AfterBytesWritten,
                false,
                source,
            )
        })?;
    temporary.as_file_mut().flush().map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterBytesWritten,
            false,
            source,
        )
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterBytesWritten,
        false,
    )?;

    durable_file_sync(temporary.as_file()).map_err(|source| {
        write_error(request.path, WriteCheckpoint::AfterDataSync, false, source)
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterDataSync,
        false,
    )?;

    temporary
        .as_file()
        .set_permissions(ordinary_permissions(&initial.permissions))
        .map_err(|source| {
            write_error(
                request.path,
                WriteCheckpoint::AfterPermissionsCopied,
                false,
                source,
            )
        })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterPermissionsCopied,
        false,
    )?;

    durable_file_sync(temporary.as_file()).map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterMetadataSync,
            false,
            source,
        )
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterMetadataSync,
        false,
    )?;

    let final_state = read_for_conditional_write(request.path, request.expected_hash)?;
    if final_state.snapshot.hash != request.expected_hash
        || final_state.snapshot.identity != initial.snapshot.identity
    {
        return Err(PersistenceError::ExternalConflict {
            path: request.path.to_path_buf(),
            expected: request.expected_hash,
            actual: Some(final_state.snapshot.hash),
        });
    }
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterFinalValidation,
        false,
    )?;

    let persisted = temporary.persist(request.path).map_err(|error| {
        write_error(
            request.path,
            WriteCheckpoint::AfterReplacement,
            false,
            error.error,
        )
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterReplacement,
        true,
    )?;

    sync_directory(parent).map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterDirectorySync,
            true,
            source,
        )
    })?;
    run_checkpoint(
        injector,
        request.path,
        WriteCheckpoint::AfterDirectorySync,
        true,
    )?;

    let candidate_hash = sha256(request.bytes);
    let persisted_metadata = persisted.metadata().map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterReplacement,
            true,
            source,
        )
    })?;
    let identity = file_identity(&persisted_metadata);
    let modified = persisted_metadata.modified().map_err(|source| {
        write_error(
            request.path,
            WriteCheckpoint::AfterReplacement,
            true,
            source,
        )
    })?;
    let write = PendingWrite {
        path: request.path.to_path_buf(),
        expected_old_hash: request.expected_hash,
        candidate_new_hash: candidate_hash,
        revision: request.revision,
    };

    Ok(AtomicWriteResult {
        snapshot: FileSnapshot {
            bytes: request.bytes.to_vec(),
            hash: candidate_hash,
            identity,
        },
        write,
        modified,
    })
}

/// Decides what a watcher event for `path` means from a fresh read of the file. A file that
/// holds exactly the `pending` write's bytes is that write, even when they match the base.
pub fn reconcile_watch_hint(
    path: &Path,
    known_base_hash: ContentHash,
    pending: Option<&PendingWrite>,
) -> Result<WatchDecision, PersistenceError> {
    let snapshot = match read_markdown(path) {
        Ok(snapshot) => snapshot,
        Err(PersistenceError::NotFound { .. }) | Err(PersistenceError::InvalidTarget { .. }) => {
            return Ok(WatchDecision::Missing);
        }
        Err(error) => return Err(error),
    };

    if pending.is_some_and(|write| write.path == path && write.candidate_new_hash == snapshot.hash)
    {
        return Ok(WatchDecision::SelfWrite(snapshot));
    }
    if snapshot.hash == known_base_hash {
        return Ok(WatchDecision::KnownBase(snapshot));
    }
    Ok(WatchDecision::ExternalChange(snapshot))
}

fn validate_markdown_path(path: &Path) -> Result<(), PersistenceError> {
    let is_markdown = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("md"));
    if is_markdown {
        Ok(())
    } else {
        Err(PersistenceError::InvalidMarkdownPath {
            path: path.to_path_buf(),
        })
    }
}

fn read_for_conditional_write(
    path: &Path,
    expected: ContentHash,
) -> Result<TargetState, PersistenceError> {
    match read_target(path) {
        Ok(state) => Ok(state),
        Err(PersistenceError::NotFound { .. }) | Err(PersistenceError::InvalidTarget { .. }) => {
            Err(PersistenceError::ExternalConflict {
                path: path.to_path_buf(),
                expected,
                actual: None,
            })
        }
        Err(error) => Err(error),
    }
}

fn read_target(path: &Path) -> Result<TargetState, PersistenceError> {
    let link_metadata = fs::symlink_metadata(path).map_err(|source| read_error(path, source))?;
    if link_metadata.file_type().is_symlink() || !link_metadata.file_type().is_file() {
        return Err(PersistenceError::InvalidTarget {
            path: path.to_path_buf(),
        });
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc_o_nofollow());

    let mut file = options
        .open(path)
        .map_err(|source| read_error(path, source))?;
    let metadata = file.metadata().map_err(|source| read_error(path, source))?;
    if !metadata.file_type().is_file() {
        return Err(PersistenceError::InvalidTarget {
            path: path.to_path_buf(),
        });
    }

    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|source| read_error(path, source))?;
    Ok(TargetState {
        snapshot: FileSnapshot {
            hash: sha256(&bytes),
            bytes,
            identity: file_identity(&metadata),
        },
        permissions: metadata.permissions(),
    })
}

fn lock_key(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent
            .canonicalize()
            .map(|canonical| canonical.join(name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

fn run_checkpoint<I: WriteFaultInjector>(
    injector: &mut I,
    path: &Path,
    checkpoint: WriteCheckpoint,
    replaced: bool,
) -> Result<(), PersistenceError> {
    injector
        .checkpoint(checkpoint)
        .map_err(|source| write_error(path, checkpoint, replaced, source))
}

fn write_error(
    path: &Path,
    checkpoint: WriteCheckpoint,
    replaced: bool,
    source: io::Error,
) -> PersistenceError {
    PersistenceError::WriteFailed {
        path: path.to_path_buf(),
        checkpoint,
        replaced,
        source,
    }
}

fn read_error(path: &Path, source: io::Error) -> PersistenceError {
    match source.kind() {
        io::ErrorKind::NotFound => PersistenceError::NotFound {
            path: path.to_path_buf(),
        },
        io::ErrorKind::PermissionDenied => PersistenceError::PermissionDenied {
            path: path.to_path_buf(),
            source,
        },
        _ => PersistenceError::ReadFailed {
            path: path.to_path_buf(),
            source,
        },
    }
}

#[cfg(unix)]
fn libc_o_nofollow() -> i32 {
    libc::O_NOFOLLOW
}

#[cfg(unix)]
fn set_restrictive_permissions(file: &File) -> io::Result<()> {
    file.set_permissions(Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_restrictive_permissions(_file: &File) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn ordinary_permissions(permissions: &Permissions) -> Permissions {
    Permissions::from_mode(permissions.mode() & 0o777)
}

#[cfg(not(unix))]
fn ordinary_permissions(permissions: &Permissions) -> Permissions {
    permissions.clone()
}

#[cfg(unix)]
fn file_identity(metadata: &Metadata) -> FileIdentity {
    FileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    }
}

#[cfg(not(unix))]
fn file_identity(_metadata: &Metadata) -> FileIdentity {
    FileIdentity {
        device: 0,
        inode: 0,
    }
}

#[cfg(target_os = "macos")]
fn durable_file_sync(file: &File) -> io::Result<()> {
    // SAFETY: fcntl does not retain the valid descriptor, and F_FULLFSYNC ignores its argument.
    let result = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
fn durable_file_sync(file: &File) -> io::Result<()> {
    file.sync_all()
}

fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}
