pub mod error;
pub mod filesystem_safety;
pub mod metadata;
pub mod workspace;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(workspace::WorkspaceManager::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            workspace::register_workspace,
            workspace::scan_workspace,
            workspace::read_document,
            workspace::create_document,
            workspace::create_directory,
            workspace::rename_entry,
            workspace::move_entry,
            workspace::trash_entry,
            workspace::atomic_write,
            workspace::save_copy,
            workspace::watch_workspace,
            metadata::migrate_metadata,
            metadata::get_workspace_state,
            metadata::set_workspace_state,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
