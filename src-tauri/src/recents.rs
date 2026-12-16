use super::*;

fn load_recents(app: &AppHandle) -> Result<Vec<RecentItem>, String> {
    read_json(&app_data_dir(app)?.join("recents.json"))
}

fn save_recents(app: &AppHandle, recents: &[RecentItem]) -> Result<(), String> {
    write_file(
        &app_data_dir(app)?.join("recents.json"),
        serde_json::to_vec_pretty(recents).map_err(|error| error.to_string())?,
    )
}

/// A diagram operation can succeed even when its secondary Recent update fails.
pub(super) fn report_recent_error(app: &AppHandle, result: Result<(), String>) {
    if let Err(error) = result {
        let _ = app.emit(
            "persistence-warning",
            format!("The file operation completed, but Recent could not be updated: {error}"),
        );
    }
}

pub(super) fn update_recents(
    app: &AppHandle,
    kind: &str,
    path: &str,
    name: Option<String>,
) -> Result<(), String> {
    let mut recents = load_recents(app)?;
    recents.retain(|item| !(item.kind == kind && item.path == path));
    recents.insert(
        0,
        RecentItem {
            kind: kind.to_string(),
            path: path.to_string(),
            name,
            updated_at: now_epoch(),
            title: None,
            diagram_type: None,
        },
    );
    let limit = recents_limit(app)?;
    if recents.len() > limit {
        recents.truncate(limit);
    }
    save_recents(app, &recents)
}

pub(super) fn remove_recent_entry(app: &AppHandle, kind: &str, path: &str) -> Result<(), String> {
    let mut recents = load_recents(app)?;
    recents.retain(|item| !(item.kind == kind && item.path == path));
    save_recents(app, &recents)
}

fn recents_with_titles(app: &AppHandle) -> Result<Vec<RecentItem>, String> {
    let mut recents = load_recents(app)?;
    for item in recents.iter_mut() {
        let path = Path::new(&item.path);
        let head = (item.kind == "mermaid")
            .then(|| read_diagram_head(path))
            .flatten();
        item.title = diagram_display_name_for_path(app, path)?
            .or_else(|| head.as_deref().and_then(mermaid_frontmatter_title));
        item.diagram_type = head
            .as_deref()
            .and_then(mermaid_diagram_type)
            .map(str::to_string);
    }
    Ok(recents)
}

#[tauri::command]
pub(super) fn list_recents(app: AppHandle) -> Result<Vec<RecentItem>, String> {
    recents_with_titles(&app)
}

#[tauri::command]
pub(super) fn remove_recent(
    app: AppHandle,
    kind: String,
    path: String,
) -> Result<Vec<RecentItem>, String> {
    remove_recent_entry(&app, &kind, &path)?;
    recents_with_titles(&app)
}
