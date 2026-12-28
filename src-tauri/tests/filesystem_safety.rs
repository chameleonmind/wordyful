use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Barrier},
    thread,
    time::{Duration, Instant},
};

use tempfile::TempDir;
use wordyful_lib::error::ErrorCode;
use wordyful_lib::filesystem_safety::{
    conditional_atomic_replace, read_markdown, reconcile_watch_hint, sha256, AtomicWriteRequest,
    ContentHash, NoFaults, PendingWrite, PersistenceError, WatchDecision, WriteCheckpoint,
};

#[cfg(unix)]
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

const OLD_BYTES: &[u8] = b"# Old\n\nComplete old content.\n";
const NEW_BYTES: &[u8] = b"# New\n\nComplete new content.\n";

fn markdown_file(bytes: &[u8]) -> (TempDir, PathBuf) {
    let root = tempfile::tempdir().expect("create isolated test root");
    let path = root.path().join("selected.md");
    fs::write(&path, bytes).expect("write test document");
    (root, path)
}

fn write_request<'a>(
    path: &'a Path,
    expected_hash: ContentHash,
    bytes: &'a [u8],
    revision: u64,
) -> AtomicWriteRequest<'a> {
    AtomicWriteRequest {
        path,
        expected_hash,
        bytes,
        revision,
    }
}

fn temp_files(parent: &Path) -> Vec<PathBuf> {
    fs::read_dir(parent)
        .expect("read test directory")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".wordyful-write-") && name.ends_with(".tmp"))
        })
        .collect()
}

fn assert_conflict(error: PersistenceError, expected: ContentHash, actual: Option<ContentHash>) {
    assert_eq!(error.code(), ErrorCode::ExternalConflict);
    match error {
        PersistenceError::ExternalConflict {
            expected: found_expected,
            actual: found_actual,
            ..
        } => {
            assert_eq!(found_expected, expected);
            assert_eq!(found_actual, actual);
        }
        other => panic!("expected external conflict, got {other:?}"),
    }
}

#[test]
fn hashes_exact_bytes_as_lowercase_sha256() {
    assert_eq!(
        sha256(b"abc").to_string(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn reads_a_selected_markdown_fixture_without_normalizing_bytes() {
    let fixture =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/markdown/supported.md");
    let expected = fs::read(&fixture).expect("read fixture directly");

    let snapshot = read_markdown(&fixture).expect("read selected Markdown fixture");

    assert_eq!(snapshot.bytes, expected);
    assert_eq!(snapshot.hash, sha256(&expected));
}

#[test]
fn accepts_uppercase_markdown_extension_and_rejects_other_targets() {
    let root = tempfile::tempdir().expect("create root");
    let uppercase = root.path().join("Draft.MD");
    fs::write(&uppercase, b"draft").expect("write uppercase Markdown file");
    assert_eq!(read_markdown(&uppercase).unwrap().bytes, b"draft");

    let text = root.path().join("Draft.txt");
    fs::write(&text, b"text").expect("write non-Markdown file");
    assert!(matches!(
        read_markdown(&text),
        Err(PersistenceError::InvalidMarkdownPath { .. })
    ));
    assert!(matches!(
        read_markdown(root.path().join("missing.md").as_path()),
        Err(PersistenceError::NotFound { .. })
    ));
}

#[test]
fn read_and_write_failures_have_their_own_codes() {
    let path = PathBuf::from("Draft.md");
    let read = PersistenceError::ReadFailed {
        path: path.clone(),
        source: io::Error::other("device error"),
    };
    assert_eq!(read.code(), ErrorCode::ReadFailed);
    let write = PersistenceError::WriteFailed {
        path,
        checkpoint: WriteCheckpoint::AfterBytesWritten,
        replaced: false,
        source: io::Error::other("device error"),
    };
    assert_eq!(write.code(), ErrorCode::WriteFailed);
}

#[cfg(unix)]
#[test]
fn rejects_symlinked_markdown_targets() {
    let root = tempfile::tempdir().expect("create root");
    let real = root.path().join("real.md");
    let linked = root.path().join("linked.md");
    fs::write(&real, b"real").expect("write target");
    symlink(&real, &linked).expect("create symlink");

    assert!(matches!(
        read_markdown(&linked),
        Err(PersistenceError::InvalidTarget { .. })
    ));
}

#[test]
fn atomically_replaces_with_a_restrictive_sibling_temp_and_preserves_mode() {
    let (_root, path) = markdown_file(OLD_BYTES);
    #[cfg(unix)]
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).expect("set target mode");
    let expected_hash = read_markdown(&path).unwrap().hash;
    let parent = path.parent().unwrap().to_path_buf();
    let mut saw_sibling_temp = false;
    let mut injector = |checkpoint| {
        if checkpoint == WriteCheckpoint::AfterTempCreate {
            let temps = temp_files(&parent);
            assert_eq!(temps.len(), 1);
            assert_eq!(temps[0].parent(), Some(parent.as_path()));
            #[cfg(unix)]
            assert_eq!(fs::metadata(&temps[0])?.permissions().mode() & 0o777, 0o600);
            saw_sibling_temp = true;
        }
        Ok(())
    };

    let result = conditional_atomic_replace(
        write_request(&path, expected_hash, NEW_BYTES, 7),
        &mut injector,
    )
    .expect("replace atomically");

    assert!(saw_sibling_temp);
    assert_eq!(fs::read(&path).unwrap(), NEW_BYTES);
    assert_eq!(result.snapshot.bytes, NEW_BYTES);
    assert_eq!(result.snapshot.hash, sha256(NEW_BYTES));
    assert_eq!(result.write.expected_old_hash, expected_hash);
    assert_eq!(result.write.candidate_new_hash, sha256(NEW_BYTES));
    assert_eq!(result.write.revision, 7);
    assert!(temp_files(path.parent().unwrap()).is_empty());
    #[cfg(unix)]
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o640
    );
}

#[test]
fn failure_at_every_checkpoint_leaves_only_a_complete_known_version() {
    let checkpoints = [
        WriteCheckpoint::BeforeTempCreate,
        WriteCheckpoint::AfterInitialValidation,
        WriteCheckpoint::AfterTempCreate,
        WriteCheckpoint::AfterBytesWritten,
        WriteCheckpoint::AfterDataSync,
        WriteCheckpoint::AfterPermissionsCopied,
        WriteCheckpoint::AfterMetadataSync,
        WriteCheckpoint::AfterFinalValidation,
        WriteCheckpoint::AfterReplacement,
        WriteCheckpoint::AfterDirectorySync,
    ];

    for failed_checkpoint in checkpoints {
        let (_root, path) = markdown_file(OLD_BYTES);
        let expected_hash = read_markdown(&path).unwrap().hash;
        let mut injector = |checkpoint| {
            if checkpoint == failed_checkpoint {
                Err(io::Error::other("injected write-stage failure"))
            } else {
                Ok(())
            }
        };

        let error = conditional_atomic_replace(
            write_request(&path, expected_hash, NEW_BYTES, 1),
            &mut injector,
        )
        .expect_err("checkpoint must fail");

        match error {
            PersistenceError::WriteFailed {
                checkpoint,
                replaced,
                ..
            } => {
                assert_eq!(checkpoint, failed_checkpoint);
                assert_eq!(
                    replaced,
                    matches!(
                        failed_checkpoint,
                        WriteCheckpoint::AfterReplacement | WriteCheckpoint::AfterDirectorySync
                    )
                );
            }
            other => panic!("expected injected write error, got {other:?}"),
        }

        let disk = fs::read(&path).expect("target remains readable");
        let expected_disk = if matches!(
            failed_checkpoint,
            WriteCheckpoint::AfterReplacement | WriteCheckpoint::AfterDirectorySync
        ) {
            NEW_BYTES
        } else {
            OLD_BYTES
        };
        assert_eq!(disk, expected_disk, "failed at {failed_checkpoint:?}");
        assert!(temp_files(path.parent().unwrap()).is_empty());
    }
}

/// A document that has a second name, which is returned last.
#[cfg(unix)]
fn hard_linked_file(bytes: &[u8]) -> (TempDir, PathBuf, PathBuf) {
    let (root, path) = markdown_file(bytes);
    let other = root.path().join("other-name.md");
    fs::hard_link(&path, &other).expect("link a second name");
    (root, path, other)
}

#[cfg(unix)]
#[test]
fn saving_a_hard_linked_file_updates_every_name() {
    // One shorter and one longer than the old content.
    for bytes in [&b"short"[..], &[b'x'; 4096][..]] {
        let (root, path, other) = hard_linked_file(OLD_BYTES);
        let before = read_markdown(&path).unwrap();

        let result =
            conditional_atomic_replace(write_request(&path, before.hash, bytes, 1), &mut NoFaults)
                .expect("overwrite in place");

        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read(&other).unwrap(), bytes);
        assert_eq!(fs::metadata(&path).unwrap().nlink(), 2);
        assert_eq!(result.snapshot.identity, before.identity);
        assert_eq!(
            result.modified,
            fs::metadata(&path).unwrap().modified().unwrap()
        );
        assert!(temp_files(root.path()).is_empty());
    }
}

#[cfg(unix)]
#[test]
fn a_failed_save_of_a_hard_linked_file_leaves_a_complete_version_under_every_name() {
    let checkpoints = [
        (WriteCheckpoint::AfterFinalValidation, OLD_BYTES),
        (WriteCheckpoint::AfterOverwrite, OLD_BYTES),
        (WriteCheckpoint::AfterReplacement, NEW_BYTES),
        (WriteCheckpoint::AfterDirectorySync, NEW_BYTES),
    ];
    for (failed_checkpoint, expected_disk) in checkpoints {
        let (root, path, other) = hard_linked_file(OLD_BYTES);
        let mut injector = |checkpoint| {
            if checkpoint == failed_checkpoint {
                Err(io::Error::other("injected write-stage failure"))
            } else {
                Ok(())
            }
        };

        let error = conditional_atomic_replace(
            write_request(&path, sha256(OLD_BYTES), NEW_BYTES, 1),
            &mut injector,
        )
        .expect_err("checkpoint must fail");

        assert!(
            matches!(
                error,
                PersistenceError::WriteFailed { checkpoint, replaced, .. }
                    if checkpoint == failed_checkpoint && replaced == (expected_disk == NEW_BYTES)
            ),
            "unexpected error {error:?}"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            expected_disk,
            "{failed_checkpoint}"
        );
        assert_eq!(
            fs::read(&other).unwrap(),
            expected_disk,
            "{failed_checkpoint}"
        );
        assert!(temp_files(root.path()).is_empty());
    }
}

#[cfg(unix)]
#[test]
fn a_reader_of_another_name_waits_for_an_overwrite_to_finish() {
    let (_root, path, other) = hard_linked_file(OLD_BYTES);
    let mut reader = None;
    let mut injector = |checkpoint| {
        if checkpoint == WriteCheckpoint::AfterOverwrite {
            let other = other.clone();
            reader = Some(thread::spawn(move || read_markdown(&other).unwrap().bytes));
            // Long enough for a reader that does not wait to see the new bytes.
            thread::sleep(Duration::from_millis(200));
            return Err(io::Error::other("the new bytes are taken back"));
        }
        Ok(())
    };

    conditional_atomic_replace(
        write_request(&path, sha256(OLD_BYTES), NEW_BYTES, 1),
        &mut injector,
    )
    .expect_err("checkpoint must fail");

    assert_eq!(reader.unwrap().join().unwrap(), OLD_BYTES);
}

#[cfg(unix)]
#[test]
fn a_write_protected_hard_linked_file_is_replaced() {
    let (_root, path, other) = hard_linked_file(OLD_BYTES);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();

    conditional_atomic_replace(
        write_request(&path, sha256(OLD_BYTES), NEW_BYTES, 1),
        &mut NoFaults,
    )
    .expect("the text is saved");

    assert_eq!(fs::read(&path).unwrap(), NEW_BYTES);
    assert_eq!(fs::read(&other).unwrap(), OLD_BYTES);
}

#[cfg(target_os = "macos")]
mod macos_metadata {
    use super::*;
    use std::{
        fs::{File, FileTimes},
        os::macos::fs::{FileTimesExt, MetadataExt as _},
        process::Command,
        time::SystemTime,
    };

    fn save(path: &Path) -> Result<(), PersistenceError> {
        let hash = read_markdown(path).unwrap().hash;
        conditional_atomic_replace(write_request(path, hash, NEW_BYTES, 1), &mut NoFaults)?;
        assert_eq!(fs::read(path).unwrap(), NEW_BYTES);
        Ok(())
    }

    fn run(program: &str, arguments: &[&str], path: &Path) -> String {
        let output = Command::new(program)
            .args(arguments)
            .arg(path)
            .output()
            .unwrap();
        assert!(output.status.success(), "{program} failed: {output:?}");
        String::from_utf8(output.stdout).unwrap()
    }

    /// The entries of the file's access control list, as `ls` prints them.
    fn access_list(path: &Path) -> Vec<String> {
        run("/bin/ls", &["-le"], path)
            .lines()
            .skip(1)
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn a_save_keeps_extended_attributes_that_still_hold() {
        let (_root, path) = markdown_file(OLD_BYTES);
        let mut finder_info = [0; 32];
        finder_info[9] = 0x0c; // The red label.
        let kept: [(&str, &[u8]); 6] = [
            // Not a real property list: the value is copied as it is.
            ("com.apple.metadata:_kMDItemUserTags", b"Red\n6"),
            ("com.apple.FinderInfo", &finder_info),
            ("com.apple.ResourceFork", b"resource fork"),
            (
                "com.apple.quarantine",
                b"0081;00000000;Safari;11111111-2222-3333-4444-555555555555",
            ),
            ("com.apple.TextEncoding", b"UTF-8;134217984"),
            ("org.example.note", b"anything"),
        ];
        for (name, value) in kept {
            xattr::set(&path, name, value).unwrap();
        }
        // The suffix is how an attribute's owner ties it to the exact content.
        xattr::set(&path, "org.example.checksum#C", b"of the old text").unwrap();

        save(&path).unwrap();

        for (name, value) in kept {
            assert_eq!(
                xattr::get(&path, name).unwrap().as_deref(),
                Some(value),
                "{name}"
            );
        }
        assert_eq!(xattr::get(&path, "org.example.checksum#C").unwrap(), None);
    }

    #[test]
    fn a_save_drops_a_text_encoding_other_than_utf_8() {
        let (_root, path) = markdown_file(OLD_BYTES);
        xattr::set(&path, "com.apple.TextEncoding", b"macintosh;0").unwrap();

        save(&path).unwrap();

        assert_eq!(xattr::get(&path, "com.apple.TextEncoding").unwrap(), None);
    }

    #[test]
    fn overwriting_a_hard_linked_file_drops_attributes_only_once_it_succeeds() {
        let (_root, path, other) = hard_linked_file(OLD_BYTES);
        let kept = "com.apple.metadata:_kMDItemUserTags";
        let dropped = ["com.apple.TextEncoding", "org.example.checksum#C"];
        xattr::set(&path, kept, b"Red\n6").unwrap();
        xattr::set(&path, dropped[0], b"macintosh;0").unwrap();
        xattr::set(&path, dropped[1], b"of the old text").unwrap();
        let present = |name| xattr::get(&other, name).unwrap().is_some();

        let mut injector = |checkpoint| match checkpoint {
            WriteCheckpoint::AfterOverwrite => Err(io::Error::other("the old text is put back")),
            _ => Ok(()),
        };
        conditional_atomic_replace(
            write_request(&path, sha256(OLD_BYTES), NEW_BYTES, 1),
            &mut injector,
        )
        .expect_err("checkpoint must fail");
        assert!(present(kept));
        assert!(dropped.into_iter().all(present), "the old text is back");

        save(&path).unwrap();
        assert!(present(kept));
        assert!(!dropped.into_iter().any(present), "the text is new");
    }

    #[test]
    fn a_save_keeps_the_creation_date_hidden_flag_and_group() {
        let (_root, path) = markdown_file(OLD_BYTES);
        let created = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        File::open(&path)
            .unwrap()
            .set_times(FileTimes::new().set_created(created))
            .unwrap();
        let current_group = fs::metadata(&path).unwrap().gid();
        let groups = String::from_utf8(
            Command::new("/usr/bin/id")
                .arg("-G")
                .output()
                .unwrap()
                .stdout,
        );
        let group = groups
            .unwrap()
            .split_whitespace()
            .map(|group| group.parse().unwrap())
            .find(|group| *group != current_group)
            .expect("every macOS user is in several groups");
        std::os::unix::fs::chown(&path, None, Some(group)).unwrap();
        run("/usr/bin/chflags", &["hidden"], &path);
        let started = SystemTime::now();

        save(&path).unwrap();

        let metadata = fs::metadata(&path).unwrap();
        assert_eq!(metadata.created().unwrap(), created);
        assert!(metadata.modified().unwrap() >= started - Duration::from_secs(1));
        assert_eq!(metadata.gid(), group);
        assert_eq!(metadata.st_flags() & libc::UF_HIDDEN, libc::UF_HIDDEN);
    }

    #[test]
    fn a_save_keeps_the_access_list_as_it_was() {
        let (root, path) = markdown_file(OLD_BYTES);
        let without_list = root.path().join("without-list.md");
        fs::write(&without_list, OLD_BYTES).unwrap();
        run(
            "/bin/chmod",
            &["+a", "group:everyone deny writeextattr"],
            &path,
        );
        xattr::set(&without_list, "org.example.note", b"anything").unwrap();
        // New files in the folder, such as the temp file, start with this entry.
        run(
            "/bin/chmod",
            &["+a", "group:everyone allow read,file_inherit"],
            root.path(),
        );
        let before = access_list(&path);
        assert_eq!(before.len(), 1);

        save(&path).unwrap();
        save(&without_list).unwrap();

        assert_eq!(access_list(&path), before);
        assert!(access_list(&without_list).is_empty());
    }

    #[test]
    fn a_file_that_may_not_be_deleted_fails_to_save_without_leaving_a_temp_file() {
        let (root, path) = markdown_file(OLD_BYTES);
        run("/bin/chmod", &["+a", "group:everyone deny delete"], &path);

        let error = save(&path).expect_err("the file cannot be replaced");

        assert_eq!(error.code(), ErrorCode::WriteFailed);
        assert_eq!(fs::read(&path).unwrap(), OLD_BYTES);
        assert!(temp_files(root.path()).is_empty());
        run("/bin/chmod", &["-N"], &path);
    }
}

#[test]
fn rejects_a_stale_expected_hash_without_mutating_disk() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let stale_hash = sha256(b"an older revision");

    let error = conditional_atomic_replace(
        write_request(&path, stale_hash, NEW_BYTES, 1),
        &mut NoFaults,
    )
    .expect_err("stale expected hash must conflict");

    assert_conflict(error, stale_hash, Some(sha256(OLD_BYTES)));
    assert_eq!(fs::read(&path).unwrap(), OLD_BYTES);
}

#[test]
fn rejects_a_missing_expected_target_without_recreating_it() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let expected_hash = read_markdown(&path).unwrap().hash;
    fs::remove_file(&path).expect("remove target externally");

    let error = conditional_atomic_replace(
        write_request(&path, expected_hash, NEW_BYTES, 1),
        &mut NoFaults,
    )
    .expect_err("missing target must conflict");

    assert_conflict(error, expected_hash, None);
    assert!(!path.exists());
}

#[test]
fn rejects_an_external_edit_immediately_before_final_validation() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let expected_hash = read_markdown(&path).unwrap().hash;
    let injected_path = path.clone();
    let external = b"external complete version";
    let mut injector = move |checkpoint| {
        if checkpoint == WriteCheckpoint::AfterMetadataSync {
            fs::write(&injected_path, external)?;
        }
        Ok(())
    };

    let error = conditional_atomic_replace(
        write_request(&path, expected_hash, NEW_BYTES, 1),
        &mut injector,
    )
    .expect_err("external edit must conflict");

    assert_conflict(error, expected_hash, Some(sha256(external)));
    assert_eq!(fs::read(&path).unwrap(), external);
    assert!(temp_files(path.parent().unwrap()).is_empty());
}

#[test]
fn rejects_same_content_with_a_different_file_identity() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let expected_hash = read_markdown(&path).unwrap().hash;
    let injected_path = path.clone();
    let replacement = path.with_extension("replacement");
    let mut injector = move |checkpoint| {
        if checkpoint == WriteCheckpoint::AfterMetadataSync {
            fs::write(&replacement, OLD_BYTES)?;
            fs::rename(&replacement, &injected_path)?;
        }
        Ok(())
    };

    let error = conditional_atomic_replace(
        write_request(&path, expected_hash, NEW_BYTES, 1),
        &mut injector,
    )
    .expect_err("identity replacement must conflict");

    assert_conflict(error, expected_hash, Some(expected_hash));
    assert_eq!(fs::read(&path).unwrap(), OLD_BYTES);
}

#[test]
fn serializes_writers_for_the_same_path_and_rejects_the_stale_writer() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let expected_hash = read_markdown(&path).unwrap().hash;
    let first_path = path.clone();
    let second_path = path.clone();
    let first_ready = Arc::new(Barrier::new(2));
    let release_first = Arc::new(Barrier::new(2));
    let ready_in_thread = Arc::clone(&first_ready);
    let release_in_thread = Arc::clone(&release_first);

    let first = thread::spawn(move || {
        let mut paused = false;
        let mut injector = move |checkpoint| {
            if checkpoint == WriteCheckpoint::AfterInitialValidation && !paused {
                paused = true;
                ready_in_thread.wait();
                release_in_thread.wait();
            }
            Ok(())
        };
        conditional_atomic_replace(
            write_request(&first_path, expected_hash, NEW_BYTES, 1),
            &mut injector,
        )
    });

    first_ready.wait();
    let second_started = Arc::new(Barrier::new(2));
    let second_started_in_thread = Arc::clone(&second_started);
    let second = thread::spawn(move || {
        second_started_in_thread.wait();
        conditional_atomic_replace(
            write_request(&second_path, expected_hash, b"second writer", 2),
            &mut NoFaults,
        )
    });
    second_started.wait();
    release_first.wait();

    first.join().unwrap().expect("first writer succeeds");
    let error = second
        .join()
        .unwrap()
        .expect_err("stale second writer conflicts");
    assert_conflict(error, expected_hash, Some(sha256(NEW_BYTES)));
    assert_eq!(fs::read(&path).unwrap(), NEW_BYTES);
}

#[test]
fn watcher_reconciliation_uses_fresh_hashes() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let base = read_markdown(&path).unwrap();
    let pending = PendingWrite {
        path: path.clone(),
        expected_old_hash: base.hash,
        candidate_new_hash: sha256(NEW_BYTES),
        revision: 3,
    };

    assert!(matches!(
        reconcile_watch_hint(&path, base.hash, Some(&pending)).unwrap(),
        WatchDecision::KnownBase(_)
    ));

    fs::write(&path, NEW_BYTES).unwrap();
    assert!(matches!(
        reconcile_watch_hint(&path, base.hash, Some(&pending)).unwrap(),
        WatchDecision::SelfWrite(_)
    ));

    fs::write(&path, b"external").unwrap();
    assert!(matches!(
        reconcile_watch_hint(&path, base.hash, Some(&pending)).unwrap(),
        WatchDecision::ExternalChange(_)
    ));

    fs::remove_file(&path).unwrap();
    assert_eq!(
        reconcile_watch_hint(&path, base.hash, Some(&pending)).unwrap(),
        WatchDecision::Missing
    );
}

#[test]
fn watcher_reconciliation_counts_a_save_of_unchanged_bytes_as_self_write() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let base = read_markdown(&path).unwrap();
    let pending = PendingWrite {
        path: path.clone(),
        expected_old_hash: base.hash,
        candidate_new_hash: base.hash,
        revision: 1,
    };

    assert!(matches!(
        reconcile_watch_hint(&path, base.hash, Some(&pending)).unwrap(),
        WatchDecision::SelfWrite(_)
    ));
}

#[test]
fn documents_the_unavoidable_external_write_after_final_check() {
    let (_root, path) = markdown_file(OLD_BYTES);
    let expected_hash = read_markdown(&path).unwrap().hash;
    let injected_path = path.clone();
    let mut injector = move |checkpoint| {
        if checkpoint == WriteCheckpoint::AfterFinalValidation {
            fs::write(&injected_path, b"external write in final check/rename gap")?;
        }
        Ok(())
    };

    conditional_atomic_replace(
        write_request(&path, expected_hash, NEW_BYTES, 1),
        &mut injector,
    )
    .expect("the atomic rename wins after the last observable check");

    assert_eq!(fs::read(&path).unwrap(), NEW_BYTES);
}

#[cfg(target_os = "macos")]
fn wait_for_decision(
    receiver: &mpsc::Receiver<notify::Result<notify::Event>>,
    path: &Path,
    base: ContentHash,
    pending: Option<&PendingWrite>,
    expected: fn(&WatchDecision) -> bool,
) -> WatchDecision {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let event = receiver
            .recv_timeout(remaining)
            .expect("watcher emitted a relevant event before timeout")
            .expect("watcher event succeeded");
        if !event.paths.iter().any(|changed| changed == path) {
            continue;
        }
        let decision = reconcile_watch_hint(path, base, pending).unwrap();
        if expected(&decision) {
            return decision;
        }
    }
}

/// Discards watcher events until none arrives for a moment, so that only what happens next
/// can satisfy a later check.
#[cfg(target_os = "macos")]
fn drain_until_quiet(receiver: &mpsc::Receiver<notify::Result<notify::Event>>) {
    while receiver.recv_timeout(Duration::from_millis(500)).is_ok() {}
}

#[cfg(target_os = "macos")]
#[test]
fn real_watcher_hints_distinguish_self_write_from_external_write() {
    use notify::{RecursiveMode, Watcher};

    let (_root, path) = markdown_file(OLD_BYTES);
    // Watchers report the real path, which for a temporary folder lies behind a symlink.
    let path = fs::canonicalize(path).unwrap();
    let base = read_markdown(&path).unwrap();
    let (sender, receiver) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = sender.send(event);
    })
    .expect("create watcher");
    watcher
        .watch(path.parent().unwrap(), RecursiveMode::Recursive)
        .expect("watch temporary root");
    let readiness = path.parent().unwrap().join(".watch-ready");
    fs::write(&readiness, b"ready").expect("trigger watcher readiness event");
    receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher becomes ready")
        .expect("watcher readiness event succeeds");
    fs::remove_file(readiness).expect("remove watcher readiness file");

    let result =
        conditional_atomic_replace(write_request(&path, base.hash, NEW_BYTES, 4), &mut NoFaults)
            .expect("atomic self-write succeeds");
    wait_for_decision(
        &receiver,
        &path,
        base.hash,
        Some(&result.write),
        |decision| matches!(decision, WatchDecision::SelfWrite(_)),
    );

    // The save replaced the file. Once its events have settled, only an event for the write
    // in place below can satisfy the check that follows.
    drain_until_quiet(&receiver);
    fs::write(&path, b"external after self-write").expect("write external version in place");
    wait_for_decision(&receiver, &path, result.snapshot.hash, None, |decision| {
        matches!(decision, WatchDecision::ExternalChange(_))
    });
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "reproducible P-03 host measurement"]
fn measures_twenty_one_mib_writes_and_watcher_observation() {
    use notify::{RecursiveMode, Watcher};

    let (_root, path) = markdown_file(OLD_BYTES);
    let path = fs::canonicalize(path).unwrap();
    let (sender, receiver) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = sender.send(event);
    })
    .expect("create watcher");
    watcher
        .watch(path.parent().unwrap(), RecursiveMode::Recursive)
        .expect("watch temporary root");
    let readiness = path.parent().unwrap().join(".watch-ready");
    fs::write(&readiness, b"ready").expect("trigger watcher readiness event");
    receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher becomes ready")
        .expect("watcher readiness event succeeds");
    fs::remove_file(readiness).expect("remove watcher readiness file");

    let mut expected_hash = read_markdown(&path).unwrap().hash;
    let mut write_times = Vec::with_capacity(20);
    let mut watcher_times = Vec::with_capacity(20);
    for revision in 1..=20 {
        let mut bytes = vec![b'x'; 1024 * 1024];
        bytes[0] = b'#';
        let last = bytes.len() - 1;
        bytes[last] = revision as u8;
        let started = Instant::now();
        let result = conditional_atomic_replace(
            write_request(&path, expected_hash, &bytes, revision),
            &mut NoFaults,
        )
        .expect("measured write succeeds");
        write_times.push(started.elapsed());
        wait_for_decision(
            &receiver,
            &path,
            expected_hash,
            Some(&result.write),
            |decision| matches!(decision, WatchDecision::SelfWrite(_)),
        );
        watcher_times.push(started.elapsed());
        expected_hash = result.snapshot.hash;
    }

    write_times.sort_unstable();
    watcher_times.sort_unstable();
    eprintln!(
        "P-03 1 MiB, 20 runs: write median={:.3} ms p95={:.3} ms; watcher median={:.3} ms p95={:.3} ms",
        write_times[9].as_secs_f64() * 1_000.0,
        write_times[18].as_secs_f64() * 1_000.0,
        watcher_times[9].as_secs_f64() * 1_000.0,
        watcher_times[18].as_secs_f64() * 1_000.0,
    );
}
