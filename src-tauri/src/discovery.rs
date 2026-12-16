use super::*;

/// Extracts `title:` from a Mermaid YAML frontmatter block (`---` ... `---`) at the top of the source.
pub(super) fn mermaid_frontmatter_title(source: &str) -> Option<String> {
    let mut lines = source.trim_start_matches('\u{feff}').lines();
    let first = lines.next()?.trim();
    if first != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            return None;
        }
        if let Some(value) = trimmed.strip_prefix("title:") {
            let value = value.trim().trim_matches(|c| c == '"' || c == '\'').trim();
            return (!value.is_empty()).then(|| value.to_string());
        }
    }
    None
}

/// Identifies the Mermaid diagram type from the first meaningful line after
/// frontmatter, blank lines, and `%%` comments/directives.
pub(super) fn mermaid_diagram_type(source: &str) -> Option<&'static str> {
    let mut lines = source.trim_start_matches('\u{feff}').lines().peekable();
    if lines.peek().map(|line| line.trim()) == Some("---") {
        lines.next();
        while lines.next()?.trim() != "---" {}
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("%%") {
            continue;
        }
        let keyword: String = trimmed
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        static TYPES: std::sync::OnceLock<HashMap<&'static str, &'static str>> =
            std::sync::OnceLock::new();
        return TYPES
            .get_or_init(|| {
                serde_json::from_str(include_str!("../../frontend/src/data/diagramTypes.json"))
                    .expect("invalid diagram type definitions")
            })
            .get(keyword.as_str())
            .copied();
    }
    None
}

/// Reads the head of a diagram file, enough for its format-owned metadata.
/// Only the head matters; avoids reading large files fully.
pub(super) fn read_diagram_head(path: &Path) -> Option<String> {
    let mut buffer = vec![0u8; 4096];
    let mut file = fs::File::open(path).ok()?;
    let read = std::io::Read::read(&mut file, &mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer[..read]).into_owned())
}

/// Maps a file extension to the workspace that can open it.
pub(super) fn diagram_kind(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("excalidraw") => Some("excalidraw"),
        Some("mmd") | Some("mermaid") => Some("mermaid"),
        _ => None,
    }
}

pub(super) fn supported_image_mime_type(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

pub(super) fn classify_path(path: &Path) -> Result<&'static str, String> {
    let metadata = fs::metadata(path).map_err(|error| format!("{}: {error}", path.display()))?;
    if metadata.is_dir() {
        return Ok("directory");
    }
    if let Some(kind) = diagram_kind(path) {
        return Ok(kind);
    }
    if supported_image_mime_type(path).is_some() {
        return Ok("image");
    }
    Ok("unsupported")
}

#[tauri::command]
pub(super) fn path_kind(path: String) -> Result<String, String> {
    classify_path(Path::new(&path)).map(str::to_string)
}
