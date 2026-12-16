#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose, Engine as _};
use excalibur_tauri::{
    read_file, revision, save_diagram, write_file, SaveFileRequest, DOCUMENT_IO,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{async_runtime::channel, AppHandle, Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::DialogExt;

mod settings;
use settings::*;
mod credentials;
use credentials::*;
mod recents;
use recents::*;
mod projects;
use projects::*;
mod metadata;
use metadata::*;
mod discovery;
use discovery::*;
mod relocation;
use relocation::*;
mod documents;
use documents::*;
mod startup;
use startup::*;

#[cfg(test)]
mod tests;

const PROJECT_METADATA_FILE: &str = "excalibur.json";

#[derive(Serialize, Deserialize, Clone)]
struct RecentItem {
    kind: String,
    path: String,
    name: Option<String>,
    updated_at: u64,
    /// Display title read from the file (Mermaid frontmatter); never persisted.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    /// Normalized Mermaid diagram type; never persisted.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    diagram_type: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
struct ProjectItem {
    path: String,
    name: String,
    added_at: u64,
}

#[derive(Serialize)]
struct ProjectFile {
    kind: String,
    path: String,
    name: String,
    relative_path: String,
    updated_at: u64,
    /// User-authored label from the project metadata file.
    display_name: Option<String>,
    /// Format-owned title, currently Mermaid YAML frontmatter.
    title: Option<String>,
    /// Normalized Mermaid diagram type ("flowchart", "er", "sequence", ...).
    diagram_type: Option<String>,
}

#[derive(Serialize)]
struct OpenFileResponse {
    revision: String,
    path: String,
    name: Option<String>,
    display_name: Option<String>,
    contents: String,
}

#[derive(Serialize)]
struct SaveFileResponse {
    revision: Option<String>,
    path: String,
}

#[derive(Serialize)]
struct ImageFileResponse {
    path: String,
    name: Option<String>,
    mime_type: String,
    data_url: String,
}

#[derive(Deserialize)]
struct SavePngFileRequest {
    name: Option<String>,
    contents: Vec<u8>,
}

fn now_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("Unable to locate app data: {error}"))
}

/// Missing storage is a first launch. Corruption and read failures are not.
fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
            format!(
                "Unable to read {}: {error}. The file was retained.",
                path.display()
            )
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(format!("Unable to read {}: {error}", path.display())),
    }
}

fn file_name(path: &Path) -> Option<String> {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(PendingFile(Mutex::new(PendingFileState::default())))
        .invoke_handler(tauri::generate_handler![
            list_recents,
            remove_recent,
            load_settings,
            save_settings,
            get_api_key,
            set_api_key,
            delete_api_key,
            list_projects,
            add_project_folder,
            add_project_path,
            remove_project,
            rename_project,
            list_project_files,
            rename_project_file_display_name,
            move_file_to_project,
            rename_file,
            open_excalidraw_file,
            load_excalidraw_path,
            load_image_file,
            save_excalidraw_file,
            save_png_file,
            open_mermaid_file,
            load_mermaid_path,
            save_mermaid_file,
            path_kind,
            take_pending_file,
            exit_app
        ])
        .setup(|app| {
            // Check for a file opened at launch (e.g. double-click in Finder).
            // Store it in state so the frontend can retrieve it when ready.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                eprintln!("[excalibur] deep_link startup URLs: {:?}", urls);
                for url in &urls {
                    if let Some(path) = file_path_from_url(url) {
                        eprintln!("[excalibur] storing pending file for startup: {}", path);
                        let state = app.state::<PendingFile>();
                        state.0.lock().unwrap().receive(path);
                    }
                }
            }

            // Listen for files opened while the app is already running.
            // At this point the frontend is loaded, so emitting an event is fine.
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                eprintln!("[excalibur] deep_link on_open_url: {:?}", urls);
                for url in &urls {
                    if let Some(path) = file_path_from_url(url) {
                        eprintln!("[excalibur] emitting open-file for runtime path: {}", path);
                        let ready_path = handle
                            .state::<PendingFile>()
                            .0
                            .lock()
                            .unwrap()
                            .receive(path);
                        if let Some(path) = ready_path {
                            let _ = handle.emit("open-file", path);
                        }
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
