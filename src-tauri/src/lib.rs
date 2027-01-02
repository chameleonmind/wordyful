pub mod error;
mod file_metadata;
pub mod filesystem_safety;
mod format_menu;
mod frame;
pub mod metadata;
mod quit;
mod window_controls;
pub mod window_placement;
mod windows;
pub mod workspace;

use error::{AppError, ErrorCode};
use tauri::{webview::PageLoadEvent, AppHandle, Manager, RunEvent, WindowEvent};

/// Runs blocking filesystem or SQLite work on Tauri's blocking thread pool.
///
/// Every command that does I/O is `async` and hands it to this function, so a slow disk, a large
/// folder or a network volume never stalls the main thread, which also drives the UI of
/// every window.
pub(crate) async fn blocking<T, F>(work: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| AppError::from_code(ErrorCode::WriteFailed).detail(error.to_string()))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    builder()
        .run(context())
        .expect("error while running tauri application");
}

/// The configuration, capabilities and bundled frontend. Apart from `run`, only the desktop
/// benchmark uses this and `builder`, to start the same app.
pub fn context() -> tauri::Context {
    tauri::generate_context!()
}

/// The app with its state, window handling and commands.
pub fn builder() -> tauri::Builder<tauri::Wry> {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(format_menu::macos::menu_bar);
    builder
        .manage(format_menu::FormatMenuManager::default())
        .manage(workspace::WorkspaceManager::default())
        .manage(quit::QuitManager::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                quit::macos::intercept(app.handle());
                format_menu::macos::add_icons();
            }
            windows::start(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            windows::on_window_event(window, event);
            format_menu::on_window_event(window, event);
            let manager = window.state::<workspace::WorkspaceManager>();
            match event {
                WindowEvent::Destroyed => release_window(window.app_handle(), window.label()),
                WindowEvent::Focused(true) => {
                    if let Some(root) = manager.window_root(window.label()) {
                        metadata::record_use(window.app_handle().clone(), root);
                    }
                }
                _ => {}
            }
        })
        .on_menu_event(|app, event| format_menu::on_menu_event(app, &event))
        // A page that starts loading replaces the one that knew the window's session.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Started {
                release_window(webview.app_handle(), webview.window().label());
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            // A plugin hears of the exit in the benchmark too, which does not go through `run`.
            tauri::plugin::Builder::<tauri::Wry>::new("window-placement")
                .on_event(|app, event| {
                    if matches!(event, RunEvent::Exit) {
                        windows::on_exit(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            workspace::choose_workspace,
            workspace::reopen_workspace,
            workspace::scan_workspace,
            workspace::read_document,
            workspace::create_document,
            workspace::create_directory,
            workspace::rename_entry,
            workspace::move_entry,
            workspace::trash_entry,
            workspace::remove_empty_document,
            workspace::open_in_default_editor,
            workspace::atomic_write,
            workspace::save_copy,
            workspace::watch_workspace,
            metadata::migrate_metadata,
            metadata::get_workspace_state,
            metadata::set_workspace_state,
            metadata::list_recent_documents,
            metadata::get_temporary_name,
            metadata::set_temporary_name,
            metadata::get_document_state,
            metadata::upsert_document_state,
            metadata::move_document_state,
            metadata::delete_entry_state,
            metadata::get_recovery_draft,
            metadata::upsert_recovery_draft,
            metadata::commit_successful_save,
            metadata::discard_recovery_draft,
            metadata::list_recent_workspaces,
            metadata::forget_recent_workspace,
            format_menu::set_format_menu_items,
            format_menu::register_format_menu_handler,
            quit::register_quit_handler,
            quit::answer_quit,
            window_controls::set_window_controls_visible,
            windows::open_workspace_window,
        ])
}

/// Lets go of what belonged to a window's page, because the window closed or the page is gone.
fn release_window(app: &AppHandle, window_label: &str) {
    app.state::<workspace::WorkspaceManager>()
        .release_window(window_label);
    quit::release_window(app, window_label);
    format_menu::release_window(app, window_label);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn blocking_work_runs_off_the_calling_thread() {
        let caller = thread::current().id();
        let worker = tauri::async_runtime::block_on(blocking(|| Ok(thread::current().id())));
        assert_ne!(worker.unwrap(), caller);
    }

    #[test]
    fn blocking_work_passes_errors_through_and_reports_panics() {
        let error = tauri::async_runtime::block_on(blocking::<(), _>(|| {
            Err(AppError::from_code(ErrorCode::NotFound))
        }))
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::NotFound);

        let error = tauri::async_runtime::block_on(blocking::<(), _>(|| panic!("worker failed")))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::WriteFailed);
    }
}
