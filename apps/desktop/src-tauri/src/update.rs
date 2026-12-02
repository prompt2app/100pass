//! New-version reminder. Twice a day the app reads one small public JSON file from the official
//! site and compares version numbers. Nothing about the user or the vault is sent: it is a plain
//! GET of a fixed URL. Installing stays manual (the reminder links to the download page).

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::Shared;

const LATEST_URL: &str = "https://prompt2app.dev/downloads/100pass-latest.json";
pub const DOWNLOAD_PAGE: &str = "https://prompt2app.dev/apps/100pass/";
const CHECK_EVERY: Duration = Duration::from_secs(12 * 3600);
const FIRST_CHECK_AFTER: Duration = Duration::from_secs(20);

/// The JSON file published with each release.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Latest {
    /// Desktop app version, e.g. "0.1.9".
    pub version: String,
    /// Browser extension version.
    pub extension: String,
    /// What changed, one line per point.
    pub notes: Vec<String>,
    pub url: String,
}

static LATEST: OnceLock<Mutex<Option<Latest>>> = OnceLock::new();

fn slot() -> &'static Mutex<Option<Latest>> {
    LATEST.get_or_init(|| Mutex::new(None))
}

/// Last fetched info, if any.
pub fn latest() -> Option<Latest> {
    slot().lock().unwrap().clone()
}

/// "0.1.10" > "0.1.9": numeric comparison, missing parts count as 0, junk as 0.
pub fn newer(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> { v.trim().trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    let (x, y) = (parse(a), parse(b));
    for i in 0..x.len().max(y.len()) {
        let (p, q) = (x.get(i).copied().unwrap_or(0), y.get(i).copied().unwrap_or(0));
        if p != q {
            return p > q;
        }
    }
    false
}

async fn fetch() -> Result<Latest, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("100Pass/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let r = client.get(LATEST_URL).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("HTTP {}", r.status()));
    }
    let body = r.bytes().await.map_err(|e| e.to_string())?;
    let mut l: Latest = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    if l.url.is_empty() || !l.url.starts_with("https://") {
        l.url = DOWNLOAD_PAGE.into();
    }
    Ok(l)
}

/// Fetch now, remember the result and tell the window when there is a newer app version.
pub async fn check(app: &AppHandle) -> Result<Option<Latest>, String> {
    let l = fetch().await?;
    *slot().lock().unwrap() = Some(l.clone());
    if newer(&l.version, env!("CARGO_PKG_VERSION")) {
        let _ = app.emit("update-available", &l);
    }
    Ok(Some(l))
}

/// Background checks while the setting is on.
pub fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_AFTER).await;
        loop {
            let on = app.state::<Shared>().lock().unwrap().settings.check_updates;
            if on {
                let _ = check(&app).await;
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_order() {
        assert!(newer("0.1.10", "0.1.9"));
        assert!(newer("0.2", "0.1.9"));
        assert!(newer("v1.0.0", "0.9.9"));
        assert!(!newer("0.1.8", "0.1.8"));
        assert!(!newer("0.1.8", "0.1.9"));
        assert!(!newer("", "0.1.8"));
    }

    #[test]
    fn parses_partial_json() {
        let l: Latest = serde_json::from_str(r#"{"version":"0.1.9"}"#).unwrap();
        assert_eq!(l.version, "0.1.9");
        assert!(l.notes.is_empty());
    }
}
