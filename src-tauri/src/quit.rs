//! Lets every window save before the app quits.
//!
//! ⌘Q, Quit in the Dock menu, logging out and shutting down all end the app without closing its
//! windows, so their pages would not hear of it. macOS asks the app first, though, and waits for
//! the answer. Meanwhile every page saves as it does before its window closes, and the app stays
//! open if one of them could not. No window closes along the way: the next one would get focus,
//! and with it become the last used workspace.
//!
//! On other systems the app quits when its last window closes, so nothing asks here.

use crate::error::AppError;
use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, MutexGuard, PoisonError},
};
use tauri::{ipc::Channel, AppHandle, Manager, State, Window};

/// What came of asking the windows whether the app may quit.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Request {
    /// There is nothing to save, so the app may quit now.
    Quit,
    /// They have been asked. The last `answer` decides.
    Asked,
    /// They still have to answer an earlier request.
    AlreadyAsked,
}

/// The windows whose pages want to save before the app quits.
#[derive(Default)]
pub struct QuitManager(Mutex<QuitState>);

#[derive(Default)]
struct QuitState {
    /// Has a window's page save and then answer, by window label.
    handlers: HashMap<String, Channel<()>>,
    /// The windows that have not answered yet.
    waiting: HashSet<String>,
    /// The windows that could not save.
    refused: HashSet<String>,
    /// Whether the app may quit after these answers. A window that has answered can still get
    /// new text while another one saves, so several windows are asked twice. The second time
    /// there is little left to save, and hardly any time to type.
    last_round: bool,
}

impl QuitState {
    fn ask(&mut self) {
        self.waiting = self
            .handlers
            .iter()
            .filter(|(_, handler)| handler.send(()).is_ok())
            .map(|(window_label, _)| window_label.clone())
            .collect();
    }

    /// Whether the app may quit, once no window has to answer any more.
    fn decide(&mut self) -> Option<bool> {
        if !self.waiting.is_empty() {
            return None;
        }
        if !self.refused.is_empty() {
            return Some(false);
        }
        if !self.last_round {
            self.last_round = true;
            self.ask();
        }
        self.waiting.is_empty().then_some(true)
    }
}

impl QuitManager {
    fn register(&self, window_label: &str, handler: Channel<()>) {
        let mut state = self.state();
        state.handlers.insert(window_label.to_owned(), handler);
        // If the others are saving right now, this window has not been asked yet.
        state.last_round = false;
    }

    /// Asks every window to save, unless they still have to answer an earlier request.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn request(&self) -> Request {
        let mut state = self.state();
        if !state.waiting.is_empty() {
            return Request::AlreadyAsked;
        }
        state.ask();
        state.refused.clear();
        state.last_round = state.waiting.len() == 1;
        if state.waiting.is_empty() {
            Request::Quit
        } else {
            Request::Asked
        }
    }

    /// Notes whether the window's document is safe. Returns whether the app may quit, once every
    /// window has answered.
    fn answer(&self, window_label: &str, saved: bool) -> Option<bool> {
        let mut state = self.state();
        if !state.waiting.remove(window_label) {
            return None;
        }
        if !saved {
            state.refused.insert(window_label.to_owned());
        }
        state.decide()
    }

    /// Stops asking the window and drops its answer. Returns what `answer` does.
    fn release_window(&self, window_label: &str) -> Option<bool> {
        let mut state = self.state();
        state.handlers.remove(window_label);
        state.refused.remove(window_label);
        if !state.waiting.remove(window_label) {
            return None;
        }
        state.decide()
    }

    fn state(&self) -> MutexGuard<'_, QuitState> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Has the window's page asked through `on_quit` before the app quits. It must then call
/// `answer_quit`.
///
/// Neither command is `async`, so both run on the main thread, in order with the events on which
/// a window is released.
#[tauri::command]
pub fn register_quit_handler(
    window: Window,
    manager: State<'_, QuitManager>,
    on_quit: Channel<()>,
) -> Result<(), AppError> {
    manager.register(window.label(), on_quit);
    Ok(())
}

/// Says whether the window's document is safe, after its page was asked to save.
#[tauri::command]
pub fn answer_quit(
    window: Window,
    manager: State<'_, QuitManager>,
    saved: bool,
) -> Result<(), AppError> {
    let decision = manager.answer(window.label(), saved);
    if !saved {
        // It says why the app stays open. The app may be hidden, or the window minimized or
        // behind another one. `show` is for the hidden app: `set_focus` does nothing for a window
        // that does not count as visible, and right after `unhide` it does not yet.
        #[cfg(target_os = "macos")]
        macos::unhide();
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    reply(window.app_handle(), decision);
    Ok(())
}

/// Stops asking a window that closed or whose page is gone, and no longer waits for it.
pub(crate) fn release_window(app: &AppHandle, window_label: &str) {
    let decision = app.state::<QuitManager>().release_window(window_label);
    reply(app, decision);
}

/// Passes a decision on to macOS, if there is one.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn reply(app: &AppHandle, decision: Option<bool>) {
    #[cfg(target_os = "macos")]
    if let Some(quit) = decision {
        let _ = app.run_on_main_thread(move || macos::reply(quit));
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use super::{QuitManager, Request};
    use objc2::{
        ffi::class_addMethod,
        rc::Retained,
        runtime::{AnyClass, AnyObject, Imp, Sel},
        sel, MainThreadMarker,
    };
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
    use std::{mem, sync::OnceLock};
    use tauri::{AppHandle, Manager};

    type ShouldTerminate =
        extern "C-unwind" fn(&AnyObject, Sel, &NSApplication) -> NSApplicationTerminateReply;

    /// The app that `should_terminate` is about. AppKit passes it nothing that leads there.
    static APP: OnceLock<AppHandle> = OnceLock::new();

    /// Makes macOS ask the windows before it quits the app.
    ///
    /// Tauri's application delegate does not implement the method for this, and cannot be
    /// replaced, because Tauri relies on its class. So the method is added to that class.
    pub(crate) fn intercept(app: &AppHandle) {
        let _ = APP.set(app.clone());
        let delegate = application()
            .delegate()
            .expect("Tauri sets an application delegate");
        let delegate: &AnyObject = (*delegate).as_ref();
        let class: *const AnyClass = delegate.class();
        // SAFETY: `ShouldTerminate` is the signature AppKit declares for this selector, which the type
        // encoding repeats: it returns an `NSUInteger` and takes an object after `self` and
        // `_cmd`. AppKit only calls it on the main thread. Adding a method to a registered class
        // is allowed, and fails if the class already has it.
        let added = unsafe {
            class_addMethod(
                class.cast_mut(),
                sel!(applicationShouldTerminate:),
                mem::transmute::<ShouldTerminate, Imp>(should_terminate),
                c"Q@:@".as_ptr(),
            )
        };
        assert!(
            added.as_bool(),
            "Tauri now decides itself whether the app may quit, so windows would not save first"
        );
    }

    extern "C-unwind" fn should_terminate(
        _delegate: &AnyObject,
        _selector: Sel,
        _application: &NSApplication,
    ) -> NSApplicationTerminateReply {
        let Some(app) = APP.get() else {
            return NSApplicationTerminateReply::TerminateNow;
        };
        match app.state::<QuitManager>().request() {
            Request::Quit => NSApplicationTerminateReply::TerminateNow,
            Request::Asked => NSApplicationTerminateReply::TerminateLater,
            // The earlier request is still open, and its answer counts for this one too.
            Request::AlreadyAsked => NSApplicationTerminateReply::TerminateCancel,
        }
    }

    /// Answers the request that `should_terminate` left open.
    pub(super) fn reply(quit: bool) {
        application().replyToApplicationShouldTerminate(quit);
    }

    /// Shows the app's windows again if it is hidden, and makes it the active app.
    pub(super) fn unhide() {
        application().unhide(None);
    }

    fn application() -> Retained<NSApplication> {
        let main_thread = MainThreadMarker::new().expect("AppKit is used on the main thread");
        NSApplication::sharedApplication(main_thread)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tauri::ipc::Channel;

    /// Stands in for a page. Counts how often it was asked to save.
    fn page(manager: &QuitManager, window: &str) -> Arc<AtomicUsize> {
        let asked = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&asked);
        manager.register(
            window,
            Channel::new(move |_| {
                count.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }),
        );
        asked
    }

    #[test]
    fn quits_once_the_only_window_has_saved() {
        let manager = QuitManager::default();
        let asked = page(&manager, "main");

        assert_eq!(manager.request(), Request::Asked);
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        assert_eq!(manager.answer("main", true), Some(true));
    }

    #[test]
    fn asks_again_for_what_was_typed_while_another_window_saved() {
        let manager = QuitManager::default();
        let pages = ["main", "workspace-1"].map(|window| page(&manager, window));

        assert_eq!(manager.request(), Request::Asked);
        assert_eq!(manager.answer("workspace-1", true), None);
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(pages.map(|asked| asked.load(Ordering::Relaxed)), [2, 2]);

        assert_eq!(manager.answer("main", true), None);
        assert_eq!(manager.answer("workspace-1", true), Some(true));
    }

    #[test]
    fn stays_open_if_any_window_could_not_save() {
        let manager = QuitManager::default();
        let _pages = ["main", "workspace-1"].map(|window| page(&manager, window));

        manager.request();
        assert_eq!(manager.answer("main", false), None);
        assert_eq!(manager.answer("workspace-1", true), Some(false));

        // The next attempt starts over.
        assert_eq!(manager.request(), Request::Asked);
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(manager.answer("workspace-1", true), None);
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(manager.answer("workspace-1", true), Some(true));
    }

    #[test]
    fn quits_at_once_without_a_page_to_ask() {
        assert_eq!(QuitManager::default().request(), Request::Quit);
    }

    #[test]
    fn does_not_wait_for_a_window_that_closed_or_reloaded() {
        let manager = QuitManager::default();
        let _pages = ["main", "workspace-1"].map(|window| page(&manager, window));

        manager.request();
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(manager.release_window("workspace-1"), None);
        // Only the other one is asked again.
        assert_eq!(manager.answer("main", true), Some(true));
    }

    #[test]
    fn decides_only_once_and_only_when_asked() {
        let manager = QuitManager::default();
        let asked = page(&manager, "main");
        assert_eq!(manager.answer("main", true), None);

        manager.request();
        assert_eq!(manager.request(), Request::AlreadyAsked);
        assert_eq!(asked.load(Ordering::Relaxed), 1);

        assert_eq!(manager.answer("main", false), Some(false));
        assert_eq!(manager.release_window("main"), None);
    }

    #[test]
    fn does_not_wait_for_a_page_it_cannot_reach() {
        let manager = QuitManager::default();
        manager.register("main", Channel::new(|_| Err(tauri::Error::WebviewNotFound)));

        assert_eq!(manager.request(), Request::Quit);
    }

    #[test]
    fn a_window_that_closes_takes_its_refusal_with_it() {
        let manager = QuitManager::default();
        let _pages = ["main", "workspace-1"].map(|window| page(&manager, window));

        manager.request();
        assert_eq!(manager.answer("main", false), None);
        assert_eq!(manager.release_window("main"), None);
        assert_eq!(manager.answer("workspace-1", true), None);
        assert_eq!(manager.answer("workspace-1", true), Some(true));
    }

    #[test]
    fn asks_a_window_that_opened_while_another_saved() {
        let manager = QuitManager::default();
        let _main = page(&manager, "main");

        manager.request();
        let opened = page(&manager, "workspace-1");
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(opened.load(Ordering::Relaxed), 1);
        assert_eq!(manager.answer("main", true), None);
        assert_eq!(manager.answer("workspace-1", true), Some(true));
    }
}
