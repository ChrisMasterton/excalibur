use super::*;

/// Holds the file path from startup (e.g. double-click in Finder) until the frontend is ready.
pub(super) struct PendingFile(pub(super) Mutex<PendingFileState>);

#[derive(Default)]
pub(super) struct PendingFileState {
    paths: Vec<String>,
    ready: bool,
}

impl PendingFileState {
    pub(super) fn receive(&mut self, path: String) -> Option<String> {
        if self.ready {
            Some(path)
        } else {
            self.paths.push(path);
            None
        }
    }
    pub(super) fn take(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.paths)
    }
}

/// Returns (and clears) the file path that was pending from app startup.
#[tauri::command]
pub(super) fn take_pending_file(app: AppHandle) -> Vec<String> {
    app.state::<PendingFile>().0.lock().unwrap().take()
}

#[tauri::command]
pub(super) fn exit_app(app: AppHandle) {
    app.exit(0);
}

pub(super) fn file_path_from_url(url: &url::Url) -> Option<String> {
    url.to_file_path()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
}
