use super::*;

fn sanitize_file_stem(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Name cannot be empty.".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed == "." || trimmed == ".." {
        return Err("Name cannot contain path separators.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Moves a file or folder, falling back to copy + delete when crossing volumes.
fn move_path(from: &Path, to: &Path) -> Result<(), String> {
    if to.exists() {
        return Err(format!("{} already exists.", to.display()));
    }
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    if from.is_dir() {
        return Err("Unable to move folder across volumes.".to_string());
    }
    fs::copy(from, to).map_err(|error| error.to_string())?;
    fs::remove_file(from).map_err(|error| error.to_string())
}

/// Moves a diagram file into a project folder and returns its new path.
#[tauri::command]
pub(super) fn move_file_to_project(
    app: AppHandle,
    path: String,
    project_path: String,
) -> Result<String, String> {
    let source = PathBuf::from(&path);
    let kind =
        diagram_kind(&source).ok_or_else(|| "Only diagram files can be moved.".to_string())?;
    if !source.is_file() {
        return Err(format!("{} no longer exists.", source.display()));
    }
    let project = PathBuf::from(&project_path);
    if !project.is_dir() {
        return Err(format!("{} is not a folder.", project.display()));
    }
    let name = file_name(&source).ok_or_else(|| "File has no name.".to_string())?;
    let target = project.join(&name);
    if target == source {
        return Ok(path);
    }
    let _guard = DOCUMENT_IO.lock().map_err(|e| e.to_string())?;
    validate_diagram_metadata_relocation(&app, &source, &target)?;
    move_path(&source, &target)?;
    if let Err(error) = relocate_diagram_metadata(&app, &source, &target) {
        let rollback = move_path(&target, &source);
        return Err(match rollback {
            Ok(()) => error,
            Err(rollback_error) => format!(
                "{error} The file was moved to {}, and moving it back also failed: {rollback_error}",
                target.display()
            ),
        });
    }
    let target_string = target.to_string_lossy().to_string();
    report_recent_error(&app, remove_recent_entry(&app, kind, &path));
    report_recent_error(&app, update_recents(&app, kind, &target_string, Some(name)));
    Ok(target_string)
}

/// Renames a diagram file in place (keeping its extension) and returns the new path.
#[tauri::command]
pub(super) fn rename_file(app: AppHandle, path: String, name: String) -> Result<String, String> {
    let stem = sanitize_file_stem(&name)?;
    let source = PathBuf::from(&path);
    let kind =
        diagram_kind(&source).ok_or_else(|| "Only diagram files can be renamed.".to_string())?;
    let parent = source
        .parent()
        .ok_or_else(|| "File has no parent folder.".to_string())?;
    let extension = source
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default();
    let target = parent.join(format!("{stem}.{extension}"));
    if target == source {
        return Ok(path);
    }
    let _guard = DOCUMENT_IO.lock().map_err(|e| e.to_string())?;
    validate_diagram_metadata_relocation(&app, &source, &target)?;
    move_path(&source, &target)?;
    if let Err(error) = relocate_diagram_metadata(&app, &source, &target) {
        let rollback = move_path(&target, &source);
        return Err(match rollback {
            Ok(()) => error,
            Err(rollback_error) => format!(
                "{error} The file was renamed to {}, and restoring its old name also failed: {rollback_error}",
                target.display()
            ),
        });
    }
    let target_string = target.to_string_lossy().to_string();
    report_recent_error(&app, remove_recent_entry(&app, kind, &path));
    report_recent_error(
        &app,
        update_recents(&app, kind, &target_string, file_name(&target)),
    );
    Ok(target_string)
}
