//! Local bridge for the browser extension.
//!
//! The browser starts `pass100-native-host`, which connects here over a local socket
//! (a user-only Unix socket on macOS, a named pipe on Windows). Rules:
//! - only our extension IDs are accepted;
//! - the extension never gets the item list with secrets, only titles/usernames;
//! - a password is released only for an item whose URL matches the requesting page.

use std::io::{BufRead, BufReader, Write};
use std::time::Instant;

use interprocess::local_socket::{GenericFilePath, GenericNamespaced, ListenerOptions, prelude::*};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use vault_core::generator::{self, PasswordOptions};
use vault_core::ipc::{IpcName, ipc_name};
use vault_core::model::{ItemData, ItemKind};
use vault_core::totp;
use vault_core::url::{host_of, match_score};

use crate::Shared;

/// Extension IDs allowed to talk to the app: the dev / zip-install ID (fixed by the key in
/// apps/extension/wxt.config.ts) and the Chrome Web Store ID.
pub const ALLOWED_EXTENSION_IDS: &[&str] = &[
    "ihaebfmobnipfhaioohlaajnlmbloajm", // zip from the official site, development
    "cnnjolcbdepjehaiciibmafdmdhoegce", // Chrome Web Store
];

pub fn allowed_origins() -> Vec<String> {
    ALLOWED_EXTENSION_IDS.iter().map(|id| format!("chrome-extension://{id}/")).collect()
}

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    origin: String,
    cmd: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    field: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    title: String,
    /// Generator rules from the popup; older extensions don't send them.
    #[serde(default)]
    options: Option<PasswordOptions>,
}

/// A custom field named by the popup as "field:<index>".
fn custom_field<'a>(data: &'a vault_core::model::ItemData, key: &str) -> Result<&'a vault_core::model::Field, String> {
    key.strip_prefix("field:")
        .and_then(|i| i.parse::<usize>().ok())
        .and_then(|i| data.fields.get(i))
        .ok_or_else(|| "bad field".to_string())
}

/// A login waiting for the vault to unlock. The password is wiped from memory when dropped.
#[derive(zeroize::ZeroizeOnDrop)]
pub struct PendingSave {
    url: String,
    title: String,
    username: String,
    password: String,
}

/// At most this many logins wait for unlock; the oldest is dropped first.
const MAX_PENDING: usize = 20;

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        if let Err(e) = serve(app) {
            eprintln!("browser bridge stopped: {e}");
        }
    });
}

fn serve(app: AppHandle) -> std::io::Result<()> {
    let opts = match ipc_name() {
        IpcName::Path(p) => {
            if let Some(dir) = p.parent() {
                std::fs::create_dir_all(dir)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
                }
            }
            let _ = std::fs::remove_file(&p);
            ListenerOptions::new().name(p.to_fs_name::<GenericFilePath>()?)
        }
        IpcName::Pipe(n) => ListenerOptions::new().name(n.to_ns_name::<GenericNamespaced>()?),
    };
    let listener = opts.create_sync()?;
    for conn in listener.incoming().filter_map(Result::ok) {
        let app = app.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(conn);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let reply = match serde_json::from_str::<Value>(&line) {
                    Ok(raw) => {
                        let rid = raw.get("rid").cloned().unwrap_or(Value::Null);
                        let result = if raw.get("origin").and_then(Value::as_str) == Some(crate::cli::ORIGIN) {
                            crate::cli::handle(&app, raw)
                        } else {
                            serde_json::from_value::<Request>(raw)
                                .map_err(|e| format!("bad request: {e}"))
                                .and_then(|req| handle(&app, req))
                        };
                        let mut v = result.unwrap_or_else(|e| json!({"ok": false, "error": e}));
                        v["rid"] = rid;
                        v
                    }
                    Err(e) => json!({"ok": false, "error": format!("bad request: {e}")}),
                };
                let mut out = reply.to_string();
                out.push('\n');
                if reader.get_mut().write_all(out.as_bytes()).is_err() {
                    break;
                }
            }
        });
    }
    Ok(())
}

fn handle(app: &AppHandle, req: Request) -> Result<Value, String> {
    if !allowed_origins().contains(&req.origin) {
        return Err("origin_not_allowed".into());
    }
    if req.cmd == "show" {
        show_window(app);
        return Ok(json!({"ok": true}));
    }
    if req.cmd == "generate" {
        let pw = generator::generate_password(&req.options.clone().unwrap_or_default()).map_err(|e| e.to_string())?;
        return Ok(json!({"ok": true, "password": pw}));
    }

    let state = app.state::<Shared>();
    let mut s = state.lock().unwrap();
    if req.cmd == "status" {
        // The newest extension version the official site lists, so the popup can suggest updating.
        let latest = crate::update::latest().map(|l| l.extension).filter(|e| !e.version.is_empty());
        let latest_extension = latest.as_ref().map(|e| e.version.clone());
        let extension_download = latest.map(|e| e.download).filter(|d| !d.is_empty());
        return Ok(json!({"ok": true, "unlocked": s.vault.is_unlocked(), "initialized": s.vault.is_initialized(), "latest_extension": latest_extension, "extension_download": extension_download, "lang": vault_core::i18n::lang().code()}));
    }
    if !s.vault.is_unlocked() {
        if !s.vault.is_initialized() {
            return Err("locked".into());
        }
        // Locked: still accept logins to save. They wait in memory and go into the vault on unlock.
        return match req.cmd.as_str() {
            "check_save" => Ok(json!({"ok": true, "action": "create", "locked": true})),
            "save" => {
                if req.password.is_empty() {
                    return Err("empty password".into());
                }
                let key = (host_of(&req.url).unwrap_or_default(), req.username.trim().to_lowercase());
                s.pending_saves
                    .retain(|p| (host_of(&p.url).unwrap_or_default(), p.username.trim().to_lowercase()) != key);
                if s.pending_saves.len() >= MAX_PENDING {
                    s.pending_saves.remove(0);
                }
                s.pending_saves.push(PendingSave {
                    url: req.url.clone(),
                    title: req.title.clone(),
                    username: req.username.clone(),
                    password: req.password.clone(),
                });
                Ok(json!({"ok": true, "action": "queued"}))
            }
            _ => Err("locked".into()),
        };
    }
    s.last_activity = Instant::now();
    let v = &mut s.vault;

    match req.cmd.as_str() {
        // Logins for the page, without secrets.
        "find" => {
            let items = v.find_for_url(&req.url).map_err(|e| e.to_string())?;
            let list: Vec<Value> = items
                .into_iter()
                .filter(|i| i.kind == ItemKind::Login)
                .map(|i| json!({"id": i.id, "title": i.title, "username": i.subtitle, "has_totp": i.has_totp}))
                .collect();
            Ok(json!({"ok": true, "items": list}))
        }
        // Bank / credit cards for a payment form, without secrets (number masked).
        "cards" => {
            let f = vault_core::ListFilter { kind: Some(ItemKind::Card), ..Default::default() };
            let list: Vec<Value> = v
                .list(&f)
                .map_err(|e| e.to_string())?
                .into_iter()
                .take(50)
                .map(|i| json!({"id": i.id, "title": i.title, "username": i.subtitle, "brand": i.card_brand}))
                .collect();
            Ok(json!({"ok": true, "items": list}))
        }
        // Card details for filling. Cards are not tied to a site (any shop can take them); the extension
        // asks only after a real click on 填充, and only frames that show card fields receive them.
        "fill_card" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            if item.data.kind != ItemKind::Card {
                return Err("not_a_card".into());
            }
            let c = vault_core::model::card_fill(&item.data);
            // The card's billing address (street, city, state, ZIP, country, phone), if it has one.
            let b = vault_core::model::address_fill(&item.data);
            let billing = json!({"street": b.street, "city": b.city, "province": b.province, "postal_code": b.postal_code, "country": b.country, "phone": b.phone});
            Ok(json!({"ok": true, "number": c.number, "holder": c.holder, "exp_month": c.exp_month, "exp_year": c.exp_year, "cvv": c.cvv, "billing": billing}))
        }
        // Identities (name and city only) for an address form.
        "identities" => {
            let f = vault_core::ListFilter { kind: Some(ItemKind::Identity), ..Default::default() };
            let list: Vec<Value> = v
                .list(&f)
                .map_err(|e| e.to_string())?
                .into_iter()
                .take(50)
                .map(|i| json!({"id": i.id, "title": i.title, "username": i.subtitle}))
                .collect();
            Ok(json!({"ok": true, "items": list}))
        }
        // An address for filling, after a real click (like cards, not tied to a site).
        "fill_identity" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            if item.data.kind != ItemKind::Identity {
                return Err("not_an_identity".into());
            }
            let a = vault_core::model::address_fill(&item.data);
            let mut out = serde_json::to_value(&a).map_err(|e| e.to_string())?;
            out["ok"] = json!(true);
            Ok(out)
        }
        // Search everything (popup), still without secrets.
        "search" => {
            let f = vault_core::ListFilter { query: req.query.clone(), ..Default::default() };
            let list: Vec<Value> = v
                .list(&f)
                .map_err(|e| e.to_string())?
                .into_iter()
                .take(500)
                .map(|i| json!({"id": i.id, "title": i.title, "username": i.subtitle, "url": i.url, "kind": i.kind, "has_totp": i.has_totp}))
                .collect();
            Ok(json!({"ok": true, "items": list}))
        }
        // Credentials for filling: only when the item matches the page the browser says we're on.
        "fill" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            if !item.data.urls.iter().any(|u| match_score(u, &req.url).is_some()) {
                return Err("url_mismatch".into());
            }
            let code = if item.data.totp.is_empty() { None } else { totp::code_now(&item.data.totp).ok().map(|c| c.code) };
            Ok(json!({"ok": true, "username": item.data.username, "password": item.data.password, "totp": code}))
        }
        // Copy from the popup: the desktop app writes the clipboard, the secret never reaches the extension.
        "copy" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            let text = match req.field.as_str() {
                "username" => item.data.username.clone(),
                "password" => item.data.password.clone(),
                "totp" => totp::code_now(&item.data.totp).map_err(|e| e.to_string())?.code,
                "card_number" => vault_core::model::card_fill(&item.data).number,
                "card_cvv" => vault_core::model::card_fill(&item.data).cvv,
                f if f.starts_with("field:") => custom_field(&item.data, f)?.value.clone(),
                _ => return Err("bad field".into()),
            };
            drop(s);
            crate::copy_with_clear(app.clone(), text)?;
            Ok(json!({"ok": true}))
        }
        // Show a login's password in the popup (the user clicked the eye there). Only the popup may
        // ask: the extension's background refuses this from content scripts.
        "reveal" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            let text = match req.field.as_str() {
                "" | "password" => item.data.password.clone(),
                f => custom_field(&item.data, f)?.value.clone(),
            };
            Ok(json!({"ok": true, "password": text}))
        }
        // More of an item for the popup's detail pane: notes and the custom fields of logins and
        // secure notes. Hidden fields go without their value; the popup asks for it with "reveal".
        "detail" => {
            let item = v.get(&req.id).map_err(|e| e.to_string())?;
            let custom = matches!(item.data.kind, vault_core::model::ItemKind::Login | vault_core::model::ItemKind::Note);
            let fields: Vec<Value> = if custom {
                item.data
                    .fields
                    .iter()
                    .enumerate()
                    .filter(|(_, f)| !f.value.is_empty())
                    .map(|(i, f)| {
                        json!({"key": format!("field:{i}"), "name": f.name, "secret": f.secret, "value": if f.secret { "" } else { f.value.as_str() }})
                    })
                    .collect()
            } else {
                Vec::new()
            };
            Ok(json!({"ok": true, "notes": item.data.notes, "fields": fields}))
        }
        // Would saving these credentials create, update, or change nothing?
        "check_save" => {
            let existing = find_same_login(v, &req.url, &req.username)?;
            let action = match existing {
                None => "create",
                Some((_, ref pw)) if *pw == req.password => "none",
                Some(_) => "update",
            };
            Ok(json!({"ok": true, "action": action}))
        }
        "save" => {
            if req.password.is_empty() {
                return Err("empty password".into());
            }
            let p = PendingSave {
                url: req.url.clone(),
                title: req.title.clone(),
                username: req.username.clone(),
                password: req.password.clone(),
            };
            let action = save_login(v, &p)?;
            Ok(json!({"ok": true, "action": action}))
        }
        other => Err(format!("unknown command {other}")),
    }
}

/// Create the login, or update its password if the site already has this username.
/// Returns "created", "updated" or "none" (already saved with this password).
pub fn save_login(v: &mut vault_core::Vault, p: &PendingSave) -> Result<&'static str, String> {
    match find_same_login(v, &p.url, &p.username)? {
        Some((_, pw)) if pw == p.password => Ok("none"),
        Some((id, _)) => {
            let mut data = v.get(&id).map_err(|e| e.to_string())?.data.clone();
            data.password = p.password.clone();
            v.update_item(&id, data).map_err(|e| e.to_string())?;
            Ok("updated")
        }
        None => {
            let host = host_of(&p.url).unwrap_or_default();
            let title = if p.title.trim().is_empty() { host } else { p.title.trim().to_string() };
            v.create_item(ItemData {
                kind: ItemKind::Login,
                title,
                username: p.username.clone(),
                password: p.password.clone(),
                urls: vec![origin_of(&p.url)],
                ..Default::default()
            })
            .map_err(|e| e.to_string())?;
            Ok("created")
        }
    }
}

/// Same site + same username (case-insensitive) → (id, current password).
fn find_same_login(v: &vault_core::Vault, url: &str, username: &str) -> Result<Option<(String, String)>, String> {
    let u = username.trim().to_lowercase();
    for s in v.find_for_url(url).map_err(|e| e.to_string())? {
        let item = v.get(&s.id).map_err(|e| e.to_string())?;
        if item.data.kind == ItemKind::Login && item.data.username.trim().to_lowercase() == u {
            return Ok(Some((item.id.clone(), item.data.password.clone())));
        }
    }
    Ok(None)
}

fn origin_of(url: &str) -> String {
    match url.split_once("://") {
        Some((scheme, rest)) => format!("{scheme}://{}", rest.split(['/', '?', '#']).next().unwrap_or("")),
        None => url.to_string(),
    }
}

pub fn show_window(app: &AppHandle) {
    crate::show_main_window(app);
}

// ---------- registering the native host with browsers ----------

fn host_binary() -> Result<std::path::PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no exe dir")?;
    let name = if cfg!(windows) { "pass100-native-host.exe" } else { "pass100-native-host" };
    let p = dir.join(name);
    if p.exists() {
        Ok(p)
    } else {
        Err(vault_core::i18n::trf(
            "找不到浏览器连接程序：{path}",
            "Browser connector not found: {path}",
            "ブラウザ連携プログラムが見つかりません：{path}",
            &[("path", &p.display().to_string())],
        ))
    }
}

fn manifest_json(host: &std::path::Path) -> String {
    serde_json::to_string_pretty(&json!({
        "name": vault_core::ipc::NATIVE_HOST_NAME,
        "description": "100Pass browser bridge",
        "path": host,
        "type": "stdio",
        "allowed_origins": allowed_origins(),
    }))
    .unwrap()
}

/// At startup: rewrite native-host manifests that were installed by an older version, so a newly
/// allowed extension ID (e.g. the store build) works after an update without clicking 安装 again.
/// Only touches manifests that already exist; never registers browsers on its own.
pub fn refresh_installed_manifests() {
    let Ok(host) = host_binary() else { return };
    let manifest = manifest_json(&host);
    let file = format!("{}.json", vault_core::ipc::NATIVE_HOST_NAME);
    let mut paths: Vec<std::path::PathBuf> = vec![];
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        let base = std::path::PathBuf::from(home).join("Library/Application Support");
        for dir in ["Google/Chrome", "Microsoft Edge", "BraveSoftware/Brave-Browser", "Chromium"] {
            paths.push(base.join(dir).join("NativeMessagingHosts").join(&file));
        }
    }
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        paths.push(std::path::PathBuf::from(appdata).join(vault_core::ipc::APP_ID).join(&file));
    }
    for p in paths {
        if let Ok(old) = std::fs::read_to_string(&p) {
            if old != manifest {
                let _ = std::fs::write(&p, &manifest);
            }
        }
    }
}

/// Register the native host for Chrome, Edge, Brave and Chromium. Returns the browsers configured.
pub fn install_native_host() -> Result<Vec<String>, String> {
    let host = host_binary()?;
    let manifest = manifest_json(&host);
    let file = format!("{}.json", vault_core::ipc::NATIVE_HOST_NAME);
    let mut done = vec![];

    #[cfg(target_os = "macos")]
    {
        let home = std::path::PathBuf::from(std::env::var_os("HOME").ok_or("no HOME")?);
        let base = home.join("Library/Application Support");
        for (name, dir) in [
            ("Chrome", "Google/Chrome"),
            ("Edge", "Microsoft Edge"),
            ("Brave", "BraveSoftware/Brave-Browser"),
            ("Chromium", "Chromium"),
        ] {
            let browser_dir = base.join(dir);
            if !browser_dir.exists() {
                continue;
            }
            let d = browser_dir.join("NativeMessagingHosts");
            std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
            std::fs::write(d.join(&file), &manifest).map_err(|e| e.to_string())?;
            done.push(name.to_string());
        }
    }

    #[cfg(windows)]
    {
        let dir = std::path::PathBuf::from(std::env::var_os("APPDATA").ok_or("no APPDATA")?).join(vault_core::ipc::APP_ID);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(&file);
        std::fs::write(&path, &manifest).map_err(|e| e.to_string())?;
        for (name, key) in [
            ("Chrome", r"Software\Google\Chrome\NativeMessagingHosts"),
            ("Edge", r"Software\Microsoft\Edge\NativeMessagingHosts"),
            ("Brave", r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts"),
        ] {
            let full = format!(r"HKCU\{key}\{}", vault_core::ipc::NATIVE_HOST_NAME);
            let ok = std::process::Command::new("reg")
                .args(["add", &full, "/ve", "/t", "REG_SZ", "/d", &path.to_string_lossy(), "/f"])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                done.push(name.to_string());
            }
        }
    }

    if done.is_empty() {
        return Err(vault_core::i18n::tr(
            "没有找到 Chrome / Edge 浏览器",
            "Chrome or Edge browser not found",
            "Chrome / Edge ブラウザが見つかりません",
        )
        .into());
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_allows_zip_and_store_builds() {
        let m: serde_json::Value = serde_json::from_str(&manifest_json(std::path::Path::new("/x/pass100-native-host"))).unwrap();
        let o: Vec<&str> = m["allowed_origins"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert!(o.contains(&"chrome-extension://ihaebfmobnipfhaioohlaajnlmbloajm/"));
        assert!(o.contains(&"chrome-extension://cnnjolcbdepjehaiciibmafdmdhoegce/"));
    }
}
