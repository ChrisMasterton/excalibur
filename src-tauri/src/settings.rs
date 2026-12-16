use super::*;

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("settings.json"))
}

fn load_settings_value(app: &AppHandle) -> Result<serde_json::Value, String> {
    let map: serde_json::Map<String, serde_json::Value> = read_json(&settings_path(app)?)?;
    Ok(serde_json::Value::Object(map))
}

fn setting_u64(
    app: &AppHandle,
    key: &str,
    default: u64,
    min: u64,
    max: u64,
) -> Result<u64, String> {
    Ok(load_settings_value(app)?
        .get(key)
        .and_then(|value| value.as_f64())
        .map(|value| value.round().clamp(min as f64, max as f64) as u64)
        .unwrap_or(default))
}

pub(super) fn recents_limit(app: &AppHandle) -> Result<usize, String> {
    Ok(setting_u64(app, "recentsLimit", 10, 1, 100)? as usize)
}

pub(super) fn project_scan_depth(app: &AppHandle) -> Result<usize, String> {
    Ok(setting_u64(app, "projectScanDepth", 4, 0, 10)? as usize)
}

#[tauri::command]
pub(super) fn load_settings(app: AppHandle) -> Result<serde_json::Value, String> {
    load_settings_value(&app)
}

#[tauri::command]
pub(super) fn save_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    if !settings.is_object() {
        return Err("Settings must be an object.".to_string());
    }
    let contents = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    write_file(&settings_path(&app)?, contents)
}
