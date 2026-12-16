use super::*;

fn default_excalidraw_file_name(name: Option<&str>) -> String {
    let base_name = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("drawing");

    if base_name.ends_with(".excalidraw") || base_name.ends_with(".json") {
        base_name.to_string()
    } else {
        format!("{base_name}.excalidraw")
    }
}

fn default_mermaid_file_name(name: Option<&str>) -> String {
    let base_name = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("diagram");
    let lower = base_name.to_ascii_lowercase();
    if lower.ends_with(".mmd") || lower.ends_with(".mermaid") || lower.ends_with(".md") {
        base_name.to_string()
    } else {
        format!("{base_name}.mmd")
    }
}

fn default_png_file_name(name: Option<&str>) -> String {
    let base_name = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("drawing");

    if base_name.to_ascii_lowercase().ends_with(".png") {
        return base_name.to_string();
    }

    let stem = Path::new(base_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or(base_name);

    format!("{stem}.png")
}

struct DiagramFormat {
    kind: &'static str,
    label: &'static str,
    extensions: &'static [&'static str],
    filename: fn(Option<&str>) -> String,
}

const DRAWING: DiagramFormat = DiagramFormat {
    kind: "excalidraw",
    label: "Excalidraw",
    extensions: &["excalidraw", "json"],
    filename: default_excalidraw_file_name,
};
const MERMAID: DiagramFormat = DiagramFormat {
    kind: "mermaid",
    label: "Mermaid",
    extensions: &["mmd", "mermaid", "md", "txt"],
    filename: default_mermaid_file_name,
};

#[tauri::command]
pub(super) async fn open_excalidraw_file(
    app: AppHandle,
) -> Result<Option<OpenFileResponse>, String> {
    open_dialog(app, DRAWING).await
}

async fn open_dialog(
    app: AppHandle,
    format: DiagramFormat,
) -> Result<Option<OpenFileResponse>, String> {
    let (sender, mut receiver) = channel(1);
    app.dialog()
        .file()
        .add_filter(format.label, format.extensions)
        .pick_file(move |file_path| {
            let _ = sender.try_send(file_path);
        });
    let Some(Some(file)) = receiver.recv().await else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    load_diagram_path(&app, path, format.kind, true).map(Some)
}

/// All file-open routes read labels and update Recent in the same place.
fn load_diagram_path(
    app: &AppHandle,
    path: PathBuf,
    kind: &str,
    track_recent: bool,
) -> Result<OpenFileResponse, String> {
    let contents = read_file(&path)?;
    let name = file_name(&path);
    let path_string = path.to_string_lossy().to_string();
    if track_recent {
        report_recent_error(app, update_recents(app, kind, &path_string, name.clone()));
    }
    Ok(OpenFileResponse {
        revision: revision(contents.as_bytes()),
        path: path_string,
        name,
        display_name: diagram_display_name_for_path(app, &path)?,
        contents,
    })
}

#[tauri::command]
pub(super) fn load_excalidraw_path(
    app: AppHandle,
    path: String,
    track_recent: Option<bool>,
) -> Result<OpenFileResponse, String> {
    load_diagram_path(
        &app,
        PathBuf::from(path),
        "excalidraw",
        track_recent.unwrap_or(true),
    )
}

#[tauri::command]
pub(super) fn load_image_file(path: String) -> Result<ImageFileResponse, String> {
    eprintln!("[excalibur] load_image_file: loading from path={}", path);
    let path_buf = PathBuf::from(&path);
    let mime_type = supported_image_mime_type(&path_buf)
        .ok_or_else(|| "Unsupported image type. Use PNG, JPEG, or WebP.".to_string())?;
    let contents = fs::read(&path_buf).map_err(|error| {
        eprintln!(
            "[excalibur] load_image_file: FAILED to read {:?}: {}",
            path_buf, error
        );
        error.to_string()
    })?;
    let data_url = format!(
        "data:{};base64,{}",
        mime_type,
        general_purpose::STANDARD.encode(contents)
    );

    Ok(ImageFileResponse {
        path: path_buf.to_string_lossy().to_string(),
        name: file_name(&path_buf),
        mime_type: mime_type.to_string(),
        data_url,
    })
}

#[tauri::command]
pub(super) async fn save_excalidraw_file(
    app: AppHandle,
    request: SaveFileRequest,
) -> Result<SaveFileResponse, String> {
    save_dialog(app, request, DRAWING).await
}

async fn save_dialog(
    app: AppHandle,
    request: SaveFileRequest,
    format: DiagramFormat,
) -> Result<SaveFileResponse, String> {
    let suggested_name = (format.filename)(request.name.as_deref());
    let path = if let Some(path) = &request.path {
        PathBuf::from(path)
    } else {
        let (sender, mut receiver) = channel(1);
        let mut dialog = app
            .dialog()
            .file()
            .add_filter(format.label, format.extensions)
            .set_file_name(suggested_name);
        if let Some(directory) = request
            .directory
            .as_deref()
            .filter(|dir| Path::new(dir).is_dir())
        {
            dialog = dialog.set_directory(directory);
        }
        dialog.save_file(move |file_path| {
            let _ = sender.try_send(file_path);
        });
        let target = receiver
            .recv()
            .await
            .ok_or_else(|| "Save cancelled".to_string())?;
        target
            .ok_or_else(|| "Save cancelled".to_string())?
            .into_path()
            .map_err(|e| e.to_string())?
    };

    let revision = save_diagram(&path, &request)?;
    let name = request.name.or_else(|| file_name(&path));
    let path_string = path.to_string_lossy().to_string();
    report_recent_error(&app, update_recents(&app, format.kind, &path_string, name));

    Ok(SaveFileResponse {
        path: path_string,
        revision: Some(revision),
    })
}

#[tauri::command]
pub(super) async fn save_png_file(
    app: AppHandle,
    request: SavePngFileRequest,
) -> Result<SaveFileResponse, String> {
    let suggested_name = default_png_file_name(request.name.as_deref());
    let (sender, mut receiver) = channel(1);
    app.dialog()
        .file()
        .add_filter("PNG", &["png"])
        .set_file_name(suggested_name)
        .save_file(move |file_path| {
            let _ = sender.try_send(file_path);
        });
    let target = receiver
        .recv()
        .await
        .ok_or_else(|| "Save cancelled".to_string())?;
    let path = target
        .ok_or_else(|| "Save cancelled".to_string())?
        .into_path()
        .map_err(|e| e.to_string())?;

    write_file(&path, &request.contents)?;
    Ok(SaveFileResponse {
        revision: None,
        path: path.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub(super) async fn open_mermaid_file(app: AppHandle) -> Result<Option<OpenFileResponse>, String> {
    open_dialog(app, MERMAID).await
}

#[tauri::command]
pub(super) fn load_mermaid_path(
    app: AppHandle,
    path: String,
    track_recent: Option<bool>,
) -> Result<OpenFileResponse, String> {
    load_diagram_path(
        &app,
        PathBuf::from(path),
        "mermaid",
        track_recent.unwrap_or(true),
    )
}

#[tauri::command]
pub(super) async fn save_mermaid_file(
    app: AppHandle,
    request: SaveFileRequest,
) -> Result<SaveFileResponse, String> {
    save_dialog(app, request, MERMAID).await
}
