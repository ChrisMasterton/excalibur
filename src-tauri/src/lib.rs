use serde::Deserialize;
use std::{fs, io::Write, path::Path, sync::Mutex};
#[derive(Deserialize)]
pub struct SaveFileRequest {
    pub expected_revision: Option<String>,
    #[serde(default)]
    pub save_copy: bool,
    pub path: Option<String>,
    pub name: Option<String>,
    /// Directory the save dialog should start in when no path is set.
    pub directory: Option<String>,
    pub contents: String,
}

pub fn read_file(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|error| error.to_string())
}

pub fn revision(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

pub static DOCUMENT_IO: Mutex<()> = Mutex::new(());

pub fn save_diagram(path: &Path, request: &SaveFileRequest) -> Result<String, String> {
    let _guard = DOCUMENT_IO.lock().map_err(|e| e.to_string())?;
    let policy = if request.save_copy {
        WritePolicy::New
    } else if request.path.is_some() {
        WritePolicy::Match(request.expected_revision.as_deref().ok_or(CONFLICT)?)
    } else {
        // The native Save As dialog handles overwrite confirmation.
        WritePolicy::Replace
    };
    atomic_write(path, request.contents.as_bytes(), policy)?;
    Ok(revision(request.contents.as_bytes()))
}

pub const CONFLICT: &str = "Document conflict";
enum WritePolicy<'a> {
    Replace,
    New,
    Match(&'a str),
}

pub fn write_file(path: &Path, contents: impl AsRef<[u8]>) -> Result<(), String> {
    atomic_write(path, contents.as_ref(), WritePolicy::Replace)
}

fn atomic_write(path: &Path, contents: &[u8], policy: WritePolicy) -> Result<(), String> {
    // Follow an existing symlink rather than replacing the link itself.
    let target = if path.exists() {
        fs::canonicalize(path).map_err(|error| error.to_string())?
    } else {
        path.to_path_buf()
    };
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if matches!(policy, WritePolicy::Match(_)) && !target.exists() {
        return Err(CONFLICT.into());
    }
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let permissions = fs::metadata(&target)
        .ok()
        .map(|metadata| metadata.permissions());
    if permissions
        .as_ref()
        .is_some_and(|permissions| permissions.readonly())
    {
        return Err(format!("{} is read-only.", target.display()));
    }
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    temporary
        .write_all(contents)
        .map_err(|error| error.to_string())?;
    if let Some(permissions) = permissions {
        temporary
            .as_file()
            .set_permissions(permissions)
            .map_err(|error| error.to_string())?;
    }
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    // Check after writing the temporary file to minimize the external race window.
    if let WritePolicy::Match(expected) = policy {
        let current = fs::read(&target).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                CONFLICT.to_owned()
            } else {
                error.to_string()
            }
        })?;
        if revision(&current) != expected {
            return Err(CONFLICT.into());
        }
    }
    if matches!(policy, WritePolicy::New) {
        temporary.persist_noclobber(&target).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                "Choose a new file name for the copy. Existing files are protected.".to_owned()
            } else {
                error.to_string()
            }
        })?;
    } else {
        temporary
            .persist(&target)
            .map_err(|error| error.to_string())?;
    }
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| {
            format!(
                "Saved {}, but syncing its directory failed: {error}",
                target.display()
            )
        })?;
    Ok(())
}
