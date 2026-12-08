//! New-version reminder. Twice a day the app reads one small public JSON file from the official
//! site and compares version numbers. Nothing about the user or the vault is sent: it is a plain
//! GET of a fixed URL, no query string. Installing stays manual (the reminder links to the download).
//!
//! The file is `https://prompt2app.dev/apps/100pass/latest.json` (the same layout for every
//! Prompt2App product). If it cannot be read, the older `downloads/100pass-latest.json` is tried.
//! For testing, `PASS100_UPDATE_URL` replaces both (e.g. `http://127.0.0.1:8000/latest.json`).

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::Shared;

const LATEST_URL: &str = "https://prompt2app.dev/apps/100pass/latest.json";
/// The first version file (`version`, `extension`, `notes: [..]`, `url`); still on the site.
const LEGACY_URL: &str = "https://prompt2app.dev/downloads/100pass-latest.json";
const URL_ENV: &str = "PASS100_UPDATE_URL";
pub const DOWNLOAD_PAGE: &str = "https://prompt2app.dev/apps/100pass/";
const CHECK_EVERY: Duration = Duration::from_secs(12 * 3600);
const FIRST_CHECK_AFTER: Duration = Duration::from_secs(15);

/// One downloadable part released separately (the browser extension).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Part {
    pub version: String,
    pub download: String,
}

/// What the site says about the newest release, in one shape for both file layouts.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Latest {
    /// Desktop app version, e.g. "0.1.16".
    pub version: String,
    /// Release date, "2026-12-07" (may be empty).
    pub date: String,
    /// What changed, per language ("zh" / "en" / "ja"), one line per point.
    pub notes: BTreeMap<String, Vec<String>>,
    /// Release page per language.
    pub page: BTreeMap<String, String>,
    /// Installer per platform: "mac-arm64", "mac-x64", "win-x64", "extension".
    pub downloads: BTreeMap<String, String>,
    /// Newest browser extension.
    pub extension: Part,
}

/// `notes` is per language in the current file, a plain list in the old one.
#[derive(Deserialize)]
#[serde(untagged)]
enum RawNotes {
    ByLang(BTreeMap<String, Vec<String>>),
    List(Vec<String>),
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawParts {
    extension: Option<Part>,
}

/// Both layouts. Unknown or missing fields are ignored; only `version` is needed.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Raw {
    version: String,
    date: String,
    notes: Option<RawNotes>,
    page: BTreeMap<String, String>,
    downloads: BTreeMap<String, String>,
    parts: RawParts,
    // old layout
    extension: Option<String>,
    url: Option<String>,
}

fn https(u: &str) -> bool {
    u.starts_with("https://")
}

/// Read either layout. Links that are not https are dropped (the reminder only opens https pages).
pub fn parse(body: &[u8]) -> Result<Latest, String> {
    let r: Raw = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let version = r.version.trim().trim_start_matches(['v', 'V']).to_string();
    if version.is_empty() {
        return Err("no version".into());
    }
    let notes = match r.notes {
        Some(RawNotes::ByLang(m)) => m,
        Some(RawNotes::List(l)) => BTreeMap::from([("zh".to_string(), l)]),
        None => BTreeMap::new(),
    };
    let notes = notes
        .into_iter()
        .map(|(k, v)| (k, v.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>()))
        .filter(|(_, v)| !v.is_empty())
        .collect();
    let mut page: BTreeMap<String, String> = r.page.into_iter().filter(|(_, u)| https(u)).collect();
    if let Some(u) = r.url.filter(|u| https(u)) {
        page.entry("zh".into()).or_insert(u);
    }
    let downloads: BTreeMap<String, String> = r.downloads.into_iter().filter(|(_, u)| https(u)).collect();
    let mut extension = r.parts.extension.unwrap_or_default();
    if extension.version.is_empty() {
        extension.version = r.extension.unwrap_or_default();
    }
    extension.version = extension.version.trim().trim_start_matches(['v', 'V']).to_string();
    if !https(&extension.download) {
        extension.download = downloads.get("extension").cloned().unwrap_or_default();
    }
    Ok(Latest { version, date: r.date, notes, page, downloads, extension })
}

/// Key of this build in `downloads`, if the site offers one.
pub fn platform() -> Option<&'static str> {
    if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        Some("mac-arm64")
    } else if cfg!(target_os = "macos") && cfg!(target_arch = "x86_64") {
        Some("mac-x64")
    } else if cfg!(target_os = "windows") && cfg!(target_arch = "x86_64") {
        Some("win-x64")
    } else {
        None
    }
}

impl Latest {
    /// Release page in `lang`, else Chinese, else English, else the product page.
    pub fn page_for(&self, lang: &str) -> String {
        [lang, "zh", "en"].iter().find_map(|l| self.page.get(*l)).cloned().unwrap_or_else(|| DOWNLOAD_PAGE.into())
    }

    /// Up to `max` points in `lang`, else Chinese, else English.
    pub fn notes_for(&self, lang: &str, max: usize) -> Vec<String> {
        [lang, "zh", "en"].iter().find_map(|l| self.notes.get(*l)).map(|n| n.iter().take(max).cloned().collect()).unwrap_or_default()
    }

    /// Installer for `platform`, else the release page.
    pub fn download_for(&self, platform: Option<&str>, lang: &str) -> String {
        platform.and_then(|p| self.downloads.get(p)).cloned().unwrap_or_else(|| self.page_for(lang))
    }
}

static LATEST: OnceLock<Mutex<Option<Latest>>> = OnceLock::new();

fn slot() -> &'static Mutex<Option<Latest>> {
    LATEST.get_or_init(|| Mutex::new(None))
}

/// Last fetched info, if any.
pub fn latest() -> Option<Latest> {
    slot().lock().unwrap().clone()
}

/// "0.1.10" > "0.1.9": numeric comparison, missing parts count as 0. A part stops at the first
/// non-digit ("1-beta" = 1); junk counts as 0.
pub fn newer(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> {
        v.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| p.chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap_or(0))
            .collect()
    };
    let (x, y) = (parse(a), parse(b));
    for i in 0..x.len().max(y.len()) {
        let (p, q) = (x.get(i).copied().unwrap_or(0), y.get(i).copied().unwrap_or(0));
        if p != q {
            return p > q;
        }
    }
    false
}

async fn fetch_one(client: &reqwest::Client, url: &str) -> Result<Latest, String> {
    let r = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("HTTP {}", r.status()));
    }
    let body = r.bytes().await.map_err(|e| e.to_string())?;
    parse(&body)
}

async fn fetch() -> Result<Latest, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("100Pass/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    if let Some(url) = std::env::var(URL_ENV).ok().filter(|u| !u.trim().is_empty()) {
        return fetch_one(&client, url.trim()).await;
    }
    match fetch_one(&client, LATEST_URL).await {
        Ok(l) => Ok(l),
        Err(e) => fetch_one(&client, LEGACY_URL).await.map_err(|_| e),
    }
}

/// Fetch now, remember the result and tell the window when there is a newer app version.
pub async fn check(app: &AppHandle) -> Result<Option<Latest>, String> {
    let l = fetch().await?;
    *slot().lock().unwrap() = Some(l.clone());
    if newer(&l.version, env!("CARGO_PKG_VERSION")) {
        let _ = app.emit("update-available", &l.version);
    }
    Ok(Some(l))
}

/// Background checks while the setting is on. Errors are ignored (offline, file not there yet).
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
        assert!(newer("0.1.16", "0.1.15"));
        assert!(newer("0.1.15.1", "0.1.15"));
        assert!(newer("0.1.16-beta", "0.1.15"));
        assert!(!newer("0.1.8", "0.1.8"));
        assert!(!newer("0.1.8.0", "0.1.8"));
        assert!(!newer("0.1.8", "0.1.9"));
        assert!(!newer("", "0.1.8"));
        assert!(!newer("garbage", "0.1.8"));
    }

    const NEW: &str = r#"{
      "slug": "100pass", "name": "百密 100Pass", "version": "0.1.16", "date": "2026-12-07",
      "notes": { "zh": ["新版本提醒", "跳过此版本", "按系统下载", "第四条"], "en": ["Update reminder"], "ja": [] },
      "page": { "zh": "https://prompt2app.dev/apps/100pass/", "en": "https://prompt2app.dev/en/apps/100pass/", "ja": "http://insecure.example/" },
      "downloads": {
        "mac-arm64": "https://prompt2app.dev/downloads/100pass_0.1.16_aarch64.dmg",
        "mac-x64": "https://prompt2app.dev/downloads/100pass_0.1.16_x64.dmg",
        "win-x64": "https://prompt2app.dev/downloads/100pass_0.1.16_x64-setup.exe",
        "extension": "https://prompt2app.dev/downloads/100pass-extension-0.1.12.zip"
      },
      "parts": { "extension": { "version": "0.1.12", "download": "https://prompt2app.dev/downloads/100pass-extension-0.1.12.zip" } }
    }"#;

    #[test]
    fn parses_new_layout() {
        let l = parse(NEW.as_bytes()).unwrap();
        assert_eq!(l.version, "0.1.16");
        assert_eq!(l.date, "2026-12-07");
        assert_eq!(l.extension, Part { version: "0.1.12".into(), download: "https://prompt2app.dev/downloads/100pass-extension-0.1.12.zip".into() });
        // up to 3 notes, in the UI language, else Chinese
        assert_eq!(l.notes_for("zh", 3), vec!["新版本提醒", "跳过此版本", "按系统下载"]);
        assert_eq!(l.notes_for("en", 3), vec!["Update reminder"]);
        assert_eq!(l.notes_for("ja", 3), vec!["新版本提醒", "跳过此版本", "按系统下载"]);
        // pages: the language, else Chinese; non-https links are dropped
        assert_eq!(l.page_for("en"), "https://prompt2app.dev/en/apps/100pass/");
        assert_eq!(l.page_for("ja"), "https://prompt2app.dev/apps/100pass/");
        // downloads per platform, else the page
        assert_eq!(l.download_for(Some("win-x64"), "zh"), "https://prompt2app.dev/downloads/100pass_0.1.16_x64-setup.exe");
        assert_eq!(l.download_for(Some("linux-x64"), "en"), "https://prompt2app.dev/en/apps/100pass/");
        assert_eq!(l.download_for(None, "zh"), "https://prompt2app.dev/apps/100pass/");
    }

    #[test]
    fn parses_old_layout() {
        let l = parse(br#"{"version":"0.1.9","extension":"0.1.7","notes":["a","b"],"url":"https://prompt2app.dev/apps/100pass/"}"#).unwrap();
        assert_eq!(l.version, "0.1.9");
        assert_eq!(l.extension.version, "0.1.7");
        assert_eq!(l.notes_for("en", 3), vec!["a", "b"]);
        assert_eq!(l.download_for(Some("mac-arm64"), "en"), "https://prompt2app.dev/apps/100pass/");
    }

    #[test]
    fn parses_partial_and_rejects_junk() {
        let l = parse(br#"{"version":"v0.1.9"}"#).unwrap();
        assert_eq!(l.version, "0.1.9");
        assert!(l.notes.is_empty());
        assert_eq!(l.page_for("zh"), DOWNLOAD_PAGE);
        assert!(parse(b"{}").is_err());
        assert!(parse(b"<html>404</html>").is_err());
        assert!(parse(br#"{"version":"0.2","notes":42}"#).is_err());
    }
}
