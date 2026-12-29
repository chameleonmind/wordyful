//! Times opening, editing and autosaving a large document in the real app, through its IPC and
//! onto the disk. The browser benchmark, `tests/browser/performance.spec.ts`, covers neither.
//!
//! Run it with `pnpm bench:desktop`. It opens a window that has to stay visible and focused for
//! about a minute, and fails if a budget from QUAL-008 is exceeded.

use serde::Deserialize;
use std::{
    error::Error,
    fs, io,
    path::Path,
    process::ExitCode,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{Listener, Manager};
use wordyful_lib::{
    filesystem_safety::{
        conditional_atomic_replace, read_markdown, sha256, AtomicWriteRequest, NoFaults,
    },
    metadata,
    window_placement::{Frame, Placement},
};

const WARM_UPS: usize = 1;
const RUNS: usize = 20;
const MIB: usize = 1024 * 1024;
const APP_TIMEOUT: Duration = Duration::from_secs(300);
const WINDOW: Placement = Placement {
    frame: Frame {
        x: 100.0,
        y: 100.0,
        width: 800.0,
        height: 600.0,
    },
    zoomed: false,
    full_screen: false,
};

/// What `save_path.js` sends once it is done.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Report {
    rounds: Vec<Round>,
    error: Option<String>,
}

/// One edit of the large document, in milliseconds. `save_ms` starts when the autosave is due.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Round {
    load_ms: f64,
    input_to_frame_ms: f64,
    input_to_paint_ms: f64,
    save_ms: f64,
    serialize_ms: f64,
    recovery_draft_ms: f64,
    atomic_write_ms: f64,
    count_words_ms: f64,
    commit_ms: f64,
}

fn main() -> ExitCode {
    if tauri::is_dev() {
        eprintln!("This build has no bundled frontend. Run `pnpm bench:desktop` instead.");
        return ExitCode::FAILURE;
    }
    match measure() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => {
            eprintln!("A budget is exceeded.");
            ExitCode::FAILURE
        }
        Err(error) => {
            eprintln!("The benchmark failed: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Prints every measurement. Returns whether all of them are within their budgets.
fn measure() -> Result<bool, Box<dyn Error>> {
    println!("{RUNS} runs after {WARM_UPS} warm-up, in milliseconds\n");
    println!("| Measurement | Median | p95 | Budget (p95) |");
    println!("| --- | ---: | ---: | ---: |");
    for mib in [1, 10] {
        measure_disk(mib)?;
    }

    let rounds = measure_app()?;
    let row = |name: &str, value: fn(&Round) -> f64, budget| {
        print_row(name, rounds.iter().map(value).collect(), budget)
    };
    // The budgets are set in QUAL-008.
    let within_budgets = [
        row("App: open the document", |r| r.load_ms, Some(3_000.0)),
        row("App: input to frame", |r| r.input_to_frame_ms, None),
        row("App: input to paint", |r| r.input_to_paint_ms, Some(50.0)),
        row("App: save after the debounce", |r| r.save_ms, Some(1_000.0)),
        row("— serialize and hash", |r| r.serialize_ms, None),
        row("— `upsert_recovery_draft`", |r| r.recovery_draft_ms, None),
        row("— `atomic_write`", |r| r.atomic_write_ms, None),
        row("— count words", |r| r.count_words_ms, None),
        row("— `commit_successful_save`", |r| r.commit_ms, None),
    ];
    Ok(within_budgets.iter().all(|within| *within))
}

/// Prints the median and p95 without the warm-up. Returns whether the p95 is within `budget`.
fn print_row(name: &str, mut times: Vec<f64>, budget: Option<f64>) -> bool {
    times.drain(..WARM_UPS);
    times.sort_unstable_by(f64::total_cmp);
    let [median, p95] = [50, 95].map(|percent| times[(times.len() * percent).div_ceil(100) - 1]);
    let limit = budget.map_or_else(|| "—".to_owned(), |budget| format!("{budget:.0}"));
    println!("| {name} | {median:.1} | {p95:.1} | {limit} |");
    budget.is_none_or(|budget| p95 <= budget)
}

/// Times what the read and write commands do on disk, without the app around them.
fn measure_disk(mib: usize) -> Result<(), Box<dyn Error>> {
    let folder = temporary_folder()?;
    let path = folder.path().join("Document.md");
    let mut bytes = vec![b'x'; mib * MIB];
    fs::write(&path, &bytes)?;
    let mut saved = sha256(&bytes);

    let [mut hashes, mut reads, mut writes] = [const { Vec::new() }; 3];
    for run in 0..WARM_UPS + RUNS {
        // Every save writes other content than the one before.
        bytes[..8].copy_from_slice(format!("{run:08}").as_bytes());

        let started = Instant::now();
        let hash = sha256(&bytes);
        hashes.push(milliseconds(started));

        let started = Instant::now();
        read_markdown(&path)?;
        reads.push(milliseconds(started));

        let request = AtomicWriteRequest {
            path: &path,
            expected_hash: saved,
            bytes: &bytes,
            revision: run as u64,
        };
        let started = Instant::now();
        conditional_atomic_replace(request, &mut NoFaults)?;
        writes.push(milliseconds(started));
        saved = hash;
    }
    print_row(&format!("Rust: hash {mib} MiB"), hashes, None);
    print_row(&format!("Rust: read and hash {mib} MiB"), reads, None);
    print_row(&format!("Rust: replace {mib} MiB"), writes, None);
    Ok(())
}

/// Runs the app with `save_path.js` in its page and returns what that measured.
fn measure_app() -> Result<Vec<Round>, Box<dyn Error>> {
    let folder = temporary_folder()?;
    let root = fs::canonicalize(folder.path())?;
    fs::write(root.join("A short note.md"), "# A short note\n\nShort.\n")?;
    fs::write(root.join("Large.md"), large_document())?;

    let mut context = wordyful_lib::context();
    let config = context.config_mut();
    // Its own identifier keeps the benchmark out of the installed app's recent folders.
    config.identifier.push_str(".benchmark");
    let window = &mut config.app.windows[0];
    window.incognito = true;
    // macOS stops drawing a window that is covered.
    window.always_on_top = true;

    let rounds = WARM_UPS + RUNS;
    let script = format!("const ROUNDS = {rounds}\n{}", include_str!("save_path.js"));
    let app = wordyful_lib::builder()
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("benchmark")
                .js_init_script(script)
                .build(),
        )
        .build(context)?;

    let app_data = app.path().app_data_dir()?;
    remove_folder(&app_data)?;
    // The app starts with the last used workspace, the first in the recent list.
    metadata::record_recent(app.handle(), &root, "Benchmark").map_err(|error| error.message)?;
    // The same size on every screen, so that results stay comparable.
    metadata::record_window_placement(app.handle(), WINDOW).map_err(|error| error.message)?;

    let report = Arc::new(Mutex::new(None));
    let (received, handle) = (Arc::clone(&report), app.handle().clone());
    app.listen_any("benchmark-report", move |event| {
        *received.lock().unwrap() = Some(event.payload().to_owned());
        handle.exit(0);
    });
    let handle = app.handle().clone();
    thread::spawn(move || {
        thread::sleep(APP_TIMEOUT);
        handle.exit(1);
    });
    app.run_return(|_, _| {});
    remove_folder(&app_data)?;

    let report = report.lock().unwrap().take();
    let report = report.ok_or("the app closed or timed out before it was done")?;
    let report: Report = serde_json::from_str(&report)?;
    if let Some(error) = report.error {
        return Err(error.into());
    }
    let edits = fs::read_to_string(root.join("Large.md"))?
        .matches('Ɇ')
        .count();
    if report.rounds.len() != rounds || edits != rounds {
        return Err(format!("{edits} of {rounds} edits reached the disk").into());
    }
    Ok(report.rounds)
}

/// The document of the browser benchmark, `largeFixture` in `src/adapters/in-memory/fixtures.ts`.
fn large_document() -> String {
    const SENTENCE: &str = "measuredword preserves portable prose while the editor records deterministic performance evidence. ";
    let mut document = String::from("# Large document benchmark\n");
    for index in 0..MIB.div_ceil(SENTENCE.len()) {
        if index % 80 == 0 {
            document += &format!("\n## Section {}\n", index / 80 + 1);
        }
        document += SENTENCE;
        if index % 8 == 7 {
            document += "\n\n";
        }
    }
    document
}

/// Not hidden, unlike `tempfile`'s default, because the app skips hidden folders.
fn temporary_folder() -> io::Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix("wordyful-benchmark-")
        .tempdir()
}

fn remove_folder(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn milliseconds(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1_000.0
}
