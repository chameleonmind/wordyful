//! Opens the app's windows and remembers their placement.
//!
//! There is one remembered placement for the whole app: that of the window that had focus last,
//! which is also the one whose workspace opens on the next start.

use crate::{
    error::{AppError, ErrorCode},
    metadata,
    window_placement::{Desktop, Placement, Rect, Screen},
};
use std::{
    collections::HashMap,
    sync::{
        mpsc::{self, Receiver, Sender},
        Mutex, MutexGuard, PoisonError,
    },
    thread,
    time::Duration,
};
use tauri::{
    AppHandle, LogicalSize, Manager, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};

/// How long a window has to keep still before its placement is read.
///
/// While a window is animated to fill the screen, macOS reports sizes in between about every 10 ms,
/// and not as zoomed. A zoomed window that leaves full screen is not reported as zoomed for about
/// 25 ms. None of these sizes may count as the normal one. But if this were much longer, a window
/// that is zoomed right after it was moved would lose its new position.
const SETTLED: Duration = Duration::from_millis(300);

/// Remembers the placement of the app's windows.
struct WindowManager {
    placements: Mutex<Placements>,
    /// The placement that is in the database, if this run of the app wrote it.
    stored: Mutex<Option<Placement>>,
    /// Has the placement read and stored once the windows have settled.
    changes: Sender<()>,
}

impl WindowManager {
    fn new(changes: Sender<()>) -> Self {
        Self {
            placements: Mutex::default(),
            stored: Mutex::default(),
            changes,
        }
    }

    fn placements(&self) -> MutexGuard<'_, Placements> {
        self.placements
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Has `write` store the remembered placement, unless it already is.
    fn store(&self, write: impl FnOnce(Placement) -> Result<(), AppError>) {
        let mut stored = self.stored.lock().unwrap_or_else(PoisonError::into_inner);
        let remembered = self.placements().remembered;
        if *stored == remembered {
            return;
        }
        // Best effort: without it, the next start uses an older placement or the default one.
        if remembered.is_some_and(|placement| write(placement).is_ok()) {
            *stored = remembered;
        }
    }
}

/// The placements of the open windows, by window label.
#[derive(Default)]
struct Placements {
    windows: HashMap<String, Placement>,
    /// The window that had focus last.
    focused: Option<String>,
    /// Its placement, also after it closed.
    remembered: Option<Placement>,
}

impl Placements {
    fn get(&self, window_label: &str) -> Option<Placement> {
        self.windows.get(window_label).copied()
    }

    /// Notes how a window is arranged now. Its rect only counts while it is neither zoomed nor
    /// in full screen, so that leaving either one can bring back the rect from before.
    fn update(&mut self, window_label: &str, now: Placement) {
        let placement = self.windows.entry(window_label.to_owned()).or_insert(now);
        placement.full_screen = now.full_screen;
        // macOS reports every window in full screen as zoomed.
        if !now.full_screen {
            placement.zoomed = now.zoomed;
            if !now.zoomed {
                placement.rect = now.rect;
            }
        }
        self.remember();
    }

    fn focus(&mut self, window_label: &str) {
        self.focused = Some(window_label.to_owned());
        self.remember();
    }

    fn close(&mut self, window_label: &str) {
        self.windows.remove(window_label);
    }

    fn remember(&mut self) {
        let focused = self.focused.as_deref();
        // A window that closed is still the remembered one, until another gets focus.
        self.remembered = focused
            .and_then(|label| self.get(label))
            .or(self.remembered);
    }
}

/// Opens the window the app starts with, as the remembered one was, and from then on remembers
/// the placement of every window.
///
/// This has to run on the main thread, without returning to the event loop in between.
pub(crate) fn start(app: &AppHandle) -> tauri::Result<()> {
    let (changes, received) = mpsc::channel();
    app.manage(WindowManager::new(changes));
    let handle = app.clone();
    thread::spawn(move || after_changes(&received, SETTLED, || read_and_store(&handle)));

    // Without a placement that can be read, this is like the first start.
    let remembered = metadata::window_placement(app).ok().flatten();
    let placement = desktop(app).map(|desktop| match remembered {
        Some(remembered) => desktop.restored(remembered),
        None => desktop.first_placement(),
    });
    open(app, None, placement)
}

/// Opens another window, next to the one that asks for it. Returns once it exists.
///
/// This is `async` because creating a window in a synchronous command can deadlock on Windows.
#[tauri::command]
pub async fn open_workspace_window(app: AppHandle, window: Window) -> Result<(), AppError> {
    // The window may have been moved just now.
    read_placements(&app);
    let opener = app
        .state::<WindowManager>()
        .placements()
        .get(window.label());
    let placement = desktop(&app).map(|desktop| match opener {
        Some(opener) => desktop.beside(opener.rect),
        None => desktop.first_placement(),
    });
    let label = format!("workspace-{}", uuid::Uuid::new_v4());
    open(&app, Some(label), placement).map_err(|error| {
        AppError::new(
            ErrorCode::PlatformUnavailable,
            "A new window could not be opened.",
        )
        .detail(error.to_string())
    })
}

/// Opens a window from the app's configuration, which has everything but the placement. Without
/// a label it is the one the app starts with.
fn open(app: &AppHandle, label: Option<String>, placement: Option<Placement>) -> tauri::Result<()> {
    let mut config = app.config().app.windows[0].clone();
    if let Some(label) = label {
        config.label = label;
    }
    // It is shown once it has its final size.
    config.visible = false;
    if let Some(Placement {
        rect,
        zoomed,
        full_screen,
    }) = placement
    {
        (config.x, config.y) = (Some(rect.x), Some(rect.y));
        (config.width, config.height) = (rect.width, rect.height);
        config.fullscreen = full_screen;
        // On macOS this would zoom the window only after it is shown.
        config.maximized = zoomed && cfg!(not(target_os = "macos"));
    }
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    if let Some(placement) = placement {
        app.state::<WindowManager>()
            .placements()
            .update(window.label(), placement);
        #[cfg(target_os = "macos")]
        return macos::show(window, placement);
    }
    window.show()
}

/// The screens there are, unless the system does not tell.
fn desktop(app: &AppHandle) -> Option<Desktop> {
    let config = &app.config().app.windows[0];
    let screens: Vec<Screen> = app
        .available_monitors()
        .ok()?
        .iter()
        .map(Screen::from)
        .collect();
    let main = app.primary_monitor().ok().flatten();
    Some(Desktop {
        // Wayland has no main screen.
        main: main
            .as_ref()
            .map(Screen::from)
            .or(screens.first().copied())?,
        screens,
        minimum: LogicalSize::new(
            config.min_width.unwrap_or_default(),
            config.min_height.unwrap_or_default(),
        ),
    })
}

/// Follows a window, so that its placement can be remembered.
pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    let manager = app.state::<WindowManager>();
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {}
        WindowEvent::Focused(true) => manager.placements().focus(window.label()),
        // This is the last time it can be read.
        WindowEvent::CloseRequested { .. } => read_placements(app),
        WindowEvent::Destroyed => manager.placements().close(window.label()),
        _ => return,
    }
    let _ = manager.changes.send(());
}

/// Stores what has not been stored yet, before the app exits.
pub(crate) fn on_exit(app: &AppHandle) {
    read_and_store(app);
}

/// Runs `settled` after every burst of changes, once `quiet` has passed without another one.
/// Returns when nothing can report changes any more.
fn after_changes(changes: &Receiver<()>, quiet: Duration, mut settled: impl FnMut()) {
    while changes.recv().is_ok() {
        while changes.recv_timeout(quiet).is_ok() {}
        settled();
    }
}

fn read_and_store(app: &AppHandle) {
    read_placements(app);
    app.state::<WindowManager>()
        .store(|placement| metadata::record_window_placement(app, placement));
}

fn read_placements(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if let Ok(Some(now)) = read_placement(&window) {
            app.state::<WindowManager>()
                .placements()
                .update(&label, now);
        }
    }
}

/// How the window is arranged now, or nothing if that cannot be told while it is minimized.
fn read_placement(window: &WebviewWindow) -> tauri::Result<Option<Placement>> {
    // The rect is read first: if the window is zoomed or enters full screen meanwhile, the
    // rect from before does not count.
    let placement = Placement {
        rect: Rect::from_pixels(
            window.outer_position()?,
            window.inner_size()?,
            window.scale_factor()?,
        ),
        zoomed: window.is_maximized()?,
        full_screen: window.is_fullscreen()?,
    };
    // On macOS a minimized window keeps its position and size.
    let known = cfg!(target_os = "macos") || !window.is_minimized()?;
    Ok(known.then_some(placement))
}

#[cfg(target_os = "macos")]
mod macos {
    use crate::window_placement::Placement;
    use dispatch2::DispatchQueue;
    use objc2_app_kit::NSWindow;
    use tauri::{LogicalPosition, LogicalSize, WebviewWindow};

    /// Shows a window for the first time, at once with its final size and position.
    pub(super) fn show(window: WebviewWindow, placement: Placement) -> tauri::Result<()> {
        let Placement {
            rect,
            zoomed,
            full_screen,
        } = placement;
        if full_screen {
            // It was built as large as the screen and enters full screen when the event loop goes
            // on. The rect it has then is the one it gets back afterwards.
            window.set_size(LogicalSize::new(rect.width, rect.height))?;
            window.set_position(LogicalPosition::new(rect.x, rect.y))?;
        }
        if zoomed {
            // SAFETY: Tauri returns the `NSWindow` of a window that exists. Only the window the app
            // starts with can be zoomed here. It is opened on the main thread, where nothing can
            // close it meanwhile.
            let ns_window = unsafe { &*window.ns_window()?.cast::<NSWindow>() };
            // Tauri's `maximize` does this too, but only when the event loop goes on.
            ns_window.zoom(None);
        }
        if full_screen {
            // The change to full screen is already in this queue, and gives the window its final
            // size at once. It would also show the window, but without giving it focus.
            DispatchQueue::main().exec_async(move || {
                let _ = window.show();
            });
            return Ok(());
        }
        window.show()?;
        if !zoomed {
            // Showing a window for the first time moves it if it is partly off the screen.
            window.set_position(LogicalPosition::new(rect.x, rect.y))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn normal(x: f64) -> Placement {
        Placement::normal(Rect {
            x,
            y: 50.0,
            width: 900.0,
            height: 700.0,
        })
    }

    #[test]
    fn a_burst_of_changes_settles_once_after_a_quiet_time() {
        const QUIET: Duration = Duration::from_millis(200);
        let (changes, received) = mpsc::channel();
        let (settled, settlings) = mpsc::channel();
        let worker = thread::spawn(move || {
            after_changes(&received, QUIET, || settled.send(Instant::now()).unwrap());
        });

        let mut last = Instant::now();
        for _ in 0..5 {
            thread::sleep(Duration::from_millis(10));
            last = Instant::now();
            changes.send(()).unwrap();
        }
        assert!(settlings.recv().unwrap() - last >= QUIET);
        // Later changes count again.
        changes.send(()).unwrap();
        settlings.recv().unwrap();

        drop(changes);
        worker.join().unwrap();
        assert!(settlings.recv().is_err());
    }

    #[test]
    fn stores_only_a_new_placement_and_tries_again_after_a_failure() {
        let manager = WindowManager::new(mpsc::channel().0);
        let mut written = Vec::new();
        // No window has had focus yet.
        manager.store(|placement| {
            written.push(placement);
            Ok(())
        });
        assert_eq!(written, []);

        manager.placements().update("main", normal(1.0));
        manager.placements().focus("main");
        manager.store(|_| Err(AppError::from_code(ErrorCode::DatabaseFailed)));
        for x in [1.0, 1.0, 2.0] {
            manager.placements().update("main", normal(x));
            manager.store(|placement| {
                written.push(placement);
                Ok(())
            });
        }
        assert_eq!(written, [normal(1.0), normal(2.0)]);
    }

    #[test]
    fn remembers_the_window_that_had_focus_last() {
        let mut placements = Placements::default();
        placements.update("main", normal(1.0));
        placements.focus("main");
        assert_eq!(placements.remembered, Some(normal(1.0)));

        placements.update("workspace-1", normal(2.0));
        assert_eq!(placements.remembered, Some(normal(1.0)));
        placements.focus("workspace-1");
        assert_eq!(placements.remembered, Some(normal(2.0)));

        // macOS moves every window when a screen is disconnected.
        placements.update("workspace-1", normal(3.0));
        placements.update("main", normal(4.0));
        assert_eq!(placements.remembered, Some(normal(3.0)));

        placements.close("workspace-1");
        assert_eq!(placements.remembered, Some(normal(3.0)));
        placements.focus("main");
        assert_eq!(placements.remembered, Some(normal(4.0)));
    }

    #[test]
    fn keeps_the_frame_from_before_zooming_and_full_screen() {
        let mut placements = Placements::default();
        placements.update("main", normal(1.0));
        placements.focus("main");

        let zoomed = Placement {
            zoomed: true,
            ..normal(0.0)
        };
        placements.update("main", zoomed);
        assert_eq!(
            placements.remembered,
            Some(Placement {
                zoomed: true,
                ..normal(1.0)
            })
        );

        // macOS reports every window in full screen as zoomed, so that says nothing about how it
        // was before. This one was zoomed.
        for reported in [true, false] {
            let full_screen = Placement {
                zoomed: reported,
                full_screen: true,
                ..normal(0.0)
            };
            placements.update("main", full_screen);
            assert_eq!(
                placements.remembered,
                Some(Placement {
                    zoomed: true,
                    full_screen: true,
                    ..normal(1.0)
                })
            );
        }

        placements.update("main", normal(5.0));
        assert_eq!(placements.remembered, Some(normal(5.0)));
    }
}
