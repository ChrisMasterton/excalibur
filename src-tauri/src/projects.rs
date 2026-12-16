use super::*;

pub(super) fn load_projects(app: &AppHandle) -> Result<Vec<ProjectItem>, String> {
    let mut projects: Vec<ProjectItem> = read_json(&app_data_dir(app)?.join("projects.json"))?;
    for project in &mut projects {
        project.name = project_display_name(Path::new(&project.path)).unwrap_or_else(|| {
            file_name(Path::new(&project.path)).unwrap_or_else(|| project.name.clone())
        });
    }
    Ok(projects)
}

fn save_projects(app: &AppHandle, projects: &[ProjectItem]) -> Result<(), String> {
    write_file(
        &app_data_dir(app)?.join("projects.json"),
        serde_json::to_vec_pretty(projects).map_err(|error| error.to_string())?,
    )
}

fn register_project(app: &AppHandle, folder: &Path) -> Result<ProjectItem, String> {
    if !folder.is_dir() {
        return Err(format!("{} is not a folder.", folder.display()));
    }
    let path_string = folder.to_string_lossy().to_string();
    let mut projects = load_projects(app)?;
    if let Some(existing) = projects.iter().find(|item| item.path == path_string) {
        return Ok(existing.clone());
    }
    let item = ProjectItem {
        path: path_string,
        name: project_display_name(folder)
            .or_else(|| file_name(folder))
            .unwrap_or_else(|| "Project".to_string()),
        added_at: now_epoch(),
    };
    projects.push(item.clone());
    save_projects(app, &projects)?;
    Ok(item)
}

fn collect_project_files(
    root: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    display_names: &HashMap<String, String>,
    out: &mut Vec<ProjectFile>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = file_name(&path).unwrap_or_default();
        if name.starts_with('.') || name == "node_modules" || name == "target" {
            continue;
        }
        if path.is_dir() {
            if depth < max_depth {
                collect_project_files(root, &path, depth + 1, max_depth, display_names, out);
            }
            continue;
        }
        let Some(kind) = diagram_kind(&path) else {
            continue;
        };
        let updated_at = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs())
            .unwrap_or_default();
        let relative_path = path
            .strip_prefix(root)
            .map(|rest| rest.to_string_lossy().to_string())
            .unwrap_or_else(|_| name.clone());
        let head = (kind == "mermaid")
            .then(|| read_diagram_head(&path))
            .flatten();
        out.push(ProjectFile {
            kind: kind.to_string(),
            display_name: display_names
                .get(&relative_path.replace('\\', "/"))
                .cloned(),
            title: head.as_deref().and_then(mermaid_frontmatter_title),
            diagram_type: head
                .as_deref()
                .and_then(mermaid_diagram_type)
                .map(str::to_string),
            path: path.to_string_lossy().to_string(),
            name,
            relative_path,
            updated_at,
        });
    }
}

#[tauri::command]
pub(super) fn list_projects(app: AppHandle) -> Result<Vec<ProjectItem>, String> {
    load_projects(&app)
}

/// Opens a folder picker (which can also create a new folder) and registers the choice as a project.
#[tauri::command]
pub(super) async fn add_project_folder(app: AppHandle) -> Result<Option<ProjectItem>, String> {
    let (sender, mut receiver) = channel(1);
    app.dialog()
        .file()
        .set_title("Choose or create a project folder")
        .set_can_create_directories(true)
        .pick_folder(move |folder| {
            let _ = sender.try_send(folder);
        });

    let Some(Some(folder)) = receiver.recv().await else {
        return Ok(None);
    };
    let folder = folder.into_path().map_err(|e| e.to_string())?;
    register_project(&app, &folder).map(Some)
}

#[tauri::command]
pub(super) fn add_project_path(app: AppHandle, path: String) -> Result<ProjectItem, String> {
    register_project(&app, &PathBuf::from(path))
}

#[tauri::command]
pub(super) fn remove_project(app: AppHandle, path: String) -> Result<Vec<ProjectItem>, String> {
    let mut projects = load_projects(&app)?;
    projects.retain(|item| item.path != path);
    save_projects(&app, &projects)?;
    Ok(projects)
}

/// Changes only the project's display name. The folder path and every diagram
/// inside it stay put; the name travels with the folder in `excalibur.json`.
#[tauri::command]
pub(super) fn rename_project(
    app: AppHandle,
    path: String,
    name: String,
) -> Result<ProjectItem, String> {
    let name = validate_project_display_name(&name)?;
    let project_path = PathBuf::from(&path);
    if !project_path.is_dir() {
        return Err(format!("{} is not available.", project_path.display()));
    }
    let mut projects = load_projects(&app)?;
    let item = projects
        .iter_mut()
        .find(|item| item.path == path)
        .ok_or_else(|| "Project is not registered.".to_string())?;
    write_project_display_name(&project_path, &name)?;
    item.name = name;
    let updated = item.clone();
    save_projects(&app, &projects)?;
    Ok(updated)
}

#[tauri::command]
pub(super) fn list_project_files(app: AppHandle, path: String) -> Result<Vec<ProjectFile>, String> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(format!("{} is not available.", root.display()));
    }
    let mut files = Vec::new();
    let display_names = project_diagram_display_names(&root);
    collect_project_files(
        &root,
        &root,
        0,
        project_scan_depth(&app)?,
        &display_names,
        &mut files,
    );
    files.sort_by(|a, b| {
        a.relative_path
            .to_lowercase()
            .cmp(&b.relative_path.to_lowercase())
    });
    Ok(files)
}

/// Gives one diagram a project-local display name without renaming the file.
#[tauri::command]
pub(super) fn rename_project_file_display_name(
    app: AppHandle,
    project_path: String,
    path: String,
    name: String,
) -> Result<(), String> {
    let name = validate_project_display_name(&name)?;
    let root = PathBuf::from(&project_path);
    if !root.is_dir() {
        return Err(format!("{} is not available.", root.display()));
    }
    if !load_projects(&app)?
        .iter()
        .any(|project| project.path == project_path)
    {
        return Err("Project is not registered.".to_string());
    }
    write_diagram_display_name(&root, &PathBuf::from(path), &name)
}
