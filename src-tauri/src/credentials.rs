/// Keychain service the assistant's API key lives under.
const API_KEY_SERVICE: &str = "com.excalibur.canvas.assistant";

/// The one account under that service. The webview never names it, so it
/// cannot read or write any other entry.
const API_KEY_ACCOUNT: &str = "openrouter";

fn api_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(API_KEY_SERVICE, API_KEY_ACCOUNT).map_err(keychain_error)
}

/// `BadEncoding` carries the stored bytes, so it gets a fixed message rather than its Display.
fn keychain_error(error: keyring::Error) -> String {
    match error {
        keyring::Error::BadEncoding(_) => {
            "The stored API key is unreadable. Remove it and save it again.".to_string()
        }
        error => format!("Unable to use the system keychain: {error}"),
    }
}

/// Keychain calls can block on an OS prompt, so they run off the main thread.
async fn run_keychain<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(super) async fn get_api_key() -> Result<Option<String>, String> {
    run_keychain(|| match api_key_entry()?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(keychain_error(error)),
    })
    .await
}

#[tauri::command]
pub(super) async fn set_api_key(key: String) -> Result<(), String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("API key cannot be empty.".to_string());
    }
    run_keychain(move || api_key_entry()?.set_password(&key).map_err(keychain_error)).await
}

#[tauri::command]
pub(super) async fn delete_api_key() -> Result<(), String> {
    run_keychain(|| match api_key_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(keychain_error(error)),
    })
    .await
}
