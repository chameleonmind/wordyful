//! Fades the macOS window buttons together with the page's title bar, which they are drawn over.
//!
//! macOS passes no clicks to transparent buttons. That does not hold for transparent views around
//! them, so the buttons themselves have to fade.

use crate::error::AppError;
use tauri::Window;

/// Fades the window's buttons in or out. Does nothing on other systems, where they are part of a
/// title bar that stays.
///
/// Not `async`, so that it runs on the main thread.
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn set_window_controls_visible(
    window: Window,
    visible: bool,
    duration_ms: u32,
) -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    macos::fade_buttons(&window, visible, duration_ms).map_err(|error| {
        AppError::from_code(crate::error::ErrorCode::PlatformUnavailable).detail(error.to_string())
    })?;
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2_app_kit::{
        NSAnimatablePropertyContainer, NSAnimationContext, NSWindow, NSWindowButton,
    };
    use objc2_quartz_core::{kCAMediaTimingFunctionEaseInEaseOut, CAMediaTimingFunction};
    use tauri::Window;

    pub(super) fn fade_buttons(
        window: &Window,
        visible: bool,
        duration_ms: u32,
    ) -> tauri::Result<()> {
        // SAFETY: Tauri returns the `NSWindow` of a window that exists, and this command runs on
        // the main thread, where nothing can close it meanwhile.
        let ns_window = unsafe { &*window.ns_window()?.cast::<NSWindow>() };

        NSAnimationContext::beginGrouping();
        let animation = NSAnimationContext::currentContext();
        animation.setDuration(f64::from(duration_ms) / 1000.0);
        // SAFETY: The constant is a string that exists as long as the framework is loaded.
        let ease_in_out = unsafe { kCAMediaTimingFunctionEaseInEaseOut };
        animation.setTimingFunction(Some(&CAMediaTimingFunction::functionWithName(ease_in_out)));
        for button in [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ] {
            if let Some(button) = ns_window.standardWindowButton(button) {
                button
                    .animator()
                    .setAlphaValue(if visible { 1.0 } else { 0.0 });
            }
        }
        NSAnimationContext::endGrouping();

        // Another opacity makes macOS put the buttons back where they are by default. Tauri moves
        // them to `trafficLightPosition` again whenever the title is set, even to the same one.
        window.set_title(&window.title()?)
    }
}
