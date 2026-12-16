use super::*;

/// Reads the user-facing name from the project-owned metadata file.
///
/// Invalid or missing metadata must not make a registered project disappear; the
/// folder name remains a safe display fallback until the file is repaired.
pub(super) fn project_display_name(folder: &Path) -> Option<String> {
    let contents = fs::read_to_string(folder.join(PROJECT_METADATA_FILE)).ok()?;
    let metadata: serde_json::Value = serde_json::from_str(&contents).ok()?;
    metadata
        .get("displayName")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

pub(super) fn project_diagram_display_names(folder: &Path) -> HashMap<String, String> {
    let Ok(contents) = fs::read_to_string(folder.join(PROJECT_METADATA_FILE)) else {
        return HashMap::new();
    };
    let Ok(metadata) = serde_json::from_str::<serde_json::Value>(&contents) else {
        return HashMap::new();
    };
    metadata
        .get("diagrams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let path = entry.get("path")?.as_str()?.trim();
            let display_name = entry.get("displayName")?.as_str()?.trim();
            if path.is_empty() || display_name.is_empty() {
                return None;
            }
            Some((path.to_string(), display_name.to_string()))
        })
        .collect()
}

pub(super) fn validate_project_display_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Project name cannot be empty.".to_string());
    }
    if trimmed.chars().count() > 120 {
        return Err("Project name must be 120 characters or fewer.".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Project name cannot contain control characters.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Merges the display name into `excalibur.json`, preserving future or
/// user-authored metadata fields that Excalibur does not understand yet.
fn project_metadata_for_write(
    folder: &Path,
) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let metadata_path = folder.join(PROJECT_METADATA_FILE);
    if metadata_path.exists() {
        let contents = fs::read_to_string(&metadata_path).map_err(|error| error.to_string())?;
        let value: serde_json::Value = serde_json::from_str(&contents).map_err(|error| {
            format!("{} contains invalid JSON: {error}", metadata_path.display())
        })?;
        match value {
            serde_json::Value::Object(map) => Ok(map),
            _ => Err(format!(
                "{} must contain a JSON object.",
                metadata_path.display()
            )),
        }
    } else {
        Ok(serde_json::Map::new())
    }
}

fn save_project_metadata(
    folder: &Path,
    metadata: serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let metadata_path = folder.join(PROJECT_METADATA_FILE);
    let mut contents =
        serde_json::to_string_pretty(&metadata).map_err(|error| error.to_string())?;
    contents.push('\n');
    write_file(&metadata_path, contents)
}

pub(super) fn write_project_display_name(folder: &Path, name: &str) -> Result<(), String> {
    let mut metadata = project_metadata_for_write(folder)?;
    metadata.insert(
        "displayName".to_string(),
        serde_json::Value::String(name.to_string()),
    );
    save_project_metadata(folder, metadata)
}

fn portable_relative_path(root: &Path, path: &Path) -> Result<String, String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| format!("{} is not inside {}.", path.display(), root.display()))?;
    Ok(relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/"))
}

pub(super) fn write_diagram_display_name(
    root: &Path,
    path: &Path,
    name: &str,
) -> Result<(), String> {
    if !path.is_file() {
        return Err(format!("{} no longer exists.", path.display()));
    }
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    let path = path.canonicalize().map_err(|error| error.to_string())?;
    let relative_path = portable_relative_path(&root, &path)?;
    let mut metadata = project_metadata_for_write(&root)?;
    let diagrams = metadata
        .entry("diagrams".to_string())
        .or_insert_with(|| serde_json::Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| "The diagrams field in excalibur.json must be an array.".to_string())?;

    if let Some(entry) = diagrams.iter_mut().find(|entry| {
        entry.get("path").and_then(serde_json::Value::as_str) == Some(relative_path.as_str())
    }) {
        let object = entry
            .as_object_mut()
            .ok_or_else(|| "Diagram metadata entries must be JSON objects.".to_string())?;
        object.insert(
            "displayName".to_string(),
            serde_json::Value::String(name.to_string()),
        );
    } else {
        diagrams.push(serde_json::json!({
            "path": relative_path,
            "displayName": name,
        }));
    }
    save_project_metadata(&root, metadata)
}

fn registered_project_root(app: &AppHandle, path: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load_projects(app)?
        .into_iter()
        .map(|project| PathBuf::from(project.path))
        .filter(|root| path.strip_prefix(root).is_ok())
        .max_by_key(|root| root.components().count()))
}

pub(super) fn diagram_display_name_for_path(
    app: &AppHandle,
    path: &Path,
) -> Result<Option<String>, String> {
    let Some(root) = registered_project_root(app, path)? else {
        return Ok(None);
    };
    let relative_path = portable_relative_path(&root, path)?;
    Ok(project_diagram_display_names(&root).remove(&relative_path))
}

pub(super) fn validate_diagram_metadata_relocation(
    app: &AppHandle,
    source: &Path,
    target: &Path,
) -> Result<(), String> {
    let roots = [
        registered_project_root(app, source)?,
        registered_project_root(app, target)?,
    ];
    for root in roots.into_iter().flatten() {
        let metadata = project_metadata_for_write(&root)?;
        if metadata
            .get("diagrams")
            .is_some_and(|diagrams| !diagrams.is_array())
        {
            return Err(format!(
                "The diagrams field in {} must be an array.",
                root.join(PROJECT_METADATA_FILE).display()
            ));
        }
    }
    Ok(())
}

/// Keeps a diagram's metadata attached to it when its real file path changes.
pub(super) fn relocate_diagram_metadata(
    app: &AppHandle,
    source: &Path,
    target: &Path,
) -> Result<(), String> {
    let Some(source_root) = registered_project_root(app, source)? else {
        return Ok(());
    };
    let Some(target_root) = registered_project_root(app, target)? else {
        return Ok(());
    };
    relocate_diagram_metadata_between(&source_root, &target_root, source, target)
}

pub(super) fn relocate_diagram_metadata_between(
    source_root: &Path,
    target_root: &Path,
    source: &Path,
    target: &Path,
) -> Result<(), String> {
    let old_relative = portable_relative_path(source_root, source)?;
    let new_relative = portable_relative_path(target_root, target)?;
    let mut source_metadata = project_metadata_for_write(source_root)?;
    let Some(source_diagrams) = source_metadata
        .get_mut("diagrams")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return Ok(());
    };
    let Some(index) = source_diagrams.iter().position(|entry| {
        entry.get("path").and_then(serde_json::Value::as_str) == Some(old_relative.as_str())
    }) else {
        return Ok(());
    };
    let mut entry = source_diagrams.remove(index);
    entry
        .as_object_mut()
        .ok_or_else(|| "Diagram metadata entries must be JSON objects.".to_string())?
        .insert(
            "path".to_string(),
            serde_json::Value::String(new_relative.clone()),
        );

    if source_root == target_root {
        source_diagrams.push(entry);
        return save_project_metadata(source_root, source_metadata);
    }

    let mut target_metadata = project_metadata_for_write(target_root)?;
    let target_path = target_root.join(PROJECT_METADATA_FILE);
    let previous_target = read_optional_bytes(&target_path)?;
    let target_diagrams = target_metadata
        .entry("diagrams".to_string())
        .or_insert_with(|| serde_json::Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| "The diagrams field in excalibur.json must be an array.".to_string())?;
    target_diagrams.retain(|candidate| {
        candidate.get("path").and_then(serde_json::Value::as_str) != Some(new_relative.as_str())
    });
    target_diagrams.push(entry);
    save_project_metadata(target_root, target_metadata)?;
    if let Err(error) = save_project_metadata(source_root, source_metadata) {
        return Err(rollback_metadata(&target_path, previous_target, error));
    }
    Ok(())
}

fn read_optional_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn rollback_metadata(path: &Path, previous: Option<Vec<u8>>, error: String) -> String {
    let rollback = match previous {
        Some(bytes) => write_file(path, bytes),
        None => fs::remove_file(path).map_err(|error| error.to_string()),
    };
    match rollback {
        Ok(()) => error,
        Err(rollback_error) => format!(
            "{error} Restoring {} also failed: {rollback_error}",
            path.display()
        ),
    }
}
