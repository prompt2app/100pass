//! Requests from the `100pass` command-line tool (crates/cli), over the same local socket
//! as the browser bridge. The CLI holds no keys: it asks this running, unlocked app.
//!
//! Access rules:
//! - the vault must be unlocked in the app (the CLI never sees the master password);
//! - the first request asks the user in a dialog; an allowed grant lasts while the CLI keeps
//!   being used (10 minutes idle, 12 hours at most) and ends when the vault locks;
//! - read-only: list, search, get items, TOTP codes, password generation.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use vault_core::generator::{self, PasswordOptions};
use vault_core::model::{Item, ItemKind};
use vault_core::url::match_score;
use vault_core::i18n::{tr, trf};
use vault_core::{ListFilter, Vault, totp};

use crate::Shared;

pub const ORIGIN: &str = "cli";
const GRANT_IDLE: Duration = Duration::from_secs(10 * 60);
const GRANT_MAX: Duration = Duration::from_secs(12 * 3600);

/// The user's "allow" for the CLI. Cleared when the vault locks.
pub struct Grant {
    granted_at: Instant,
    last_used: Instant,
}

impl Grant {
    fn valid(&self) -> bool {
        self.last_used.elapsed() < GRANT_IDLE && self.granted_at.elapsed() < GRANT_MAX
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CliRequest {
    cmd: String,
    /// Shown in the permission dialog, e.g. "zsh — Terminal".
    client: String,
    item: String,
    query: String,
    kind: Option<ItemKind>,
    tag: Option<String>,
    length: Option<usize>,
}

pub fn handle(app: &AppHandle, raw: Value) -> Result<Value, String> {
    let req: CliRequest = serde_json::from_value(raw).map_err(|e| format!("bad request: {e}"))?;
    match req.cmd.as_str() {
        "status" => {
            let state = app.state::<Shared>();
            let s = state.lock().unwrap();
            let authorized = s.vault.is_unlocked() && s.cli_grant.as_ref().is_some_and(Grant::valid);
            return Ok(json!({
                "ok": true,
                "initialized": s.vault.is_initialized(),
                "unlocked": s.vault.is_unlocked(),
                "authorized": authorized,
            }));
        }
        // Bring the app forward so the user can unlock it.
        "show" => {
            crate::bridge::show_window(app);
            return Ok(json!({"ok": true}));
        }
        "generate" => {
            let opts = PasswordOptions { length: req.length.unwrap_or(20).clamp(8, 128), ..Default::default() };
            let pw = generator::generate_password(&opts).map_err(|e| e.to_string())?;
            return Ok(json!({"ok": true, "password": pw}));
        }
        _ => {}
    }

    authorize(app, &req.client)?;

    let state = app.state::<Shared>();
    let mut s = state.lock().unwrap();
    if !s.vault.is_unlocked() {
        return Err("locked".into());
    }
    s.last_activity = Instant::now();
    let v = &s.vault;
    match req.cmd.as_str() {
        "list" => {
            let f = ListFilter { query: req.query.clone(), kind: req.kind, tag: req.tag.clone(), ..Default::default() };
            let items: Vec<Value> = v
                .list(&f)
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|i| {
                    json!({"id": i.id, "title": i.title, "kind": i.kind, "subtitle": i.subtitle,
                           "url": i.url, "tags": i.tags, "has_totp": i.has_totp, "updated_at": i.updated_at})
                })
                .collect();
            Ok(json!({"ok": true, "items": items}))
        }
        "get" => {
            let item = resolve(v, &req.item)?;
            let d = &item.data;
            let code = if d.totp.trim().is_empty() { None } else { totp::code_now(&d.totp).ok().map(|c| c.code) };
            Ok(json!({
                "ok": true,
                "item": {
                    "id": item.id, "kind": d.kind, "title": d.title, "username": d.username,
                    "password": d.password, "urls": d.urls, "totp": code, "notes": d.notes,
                    "fields": d.fields, "tags": d.tags, "favorite": d.favorite,
                    "created_at": item.created_at, "updated_at": item.updated_at,
                }
            }))
        }
        other => Err(format!("unknown command {other}")),
    }
}

/// Make sure the user has allowed CLI access, asking once if needed.
fn authorize(app: &AppHandle, client: &str) -> Result<(), String> {
    static ASKING: Mutex<()> = Mutex::new(());
    let state = app.state::<Shared>();
    let check = || -> Result<bool, String> {
        let mut s = state.lock().unwrap();
        if !s.vault.is_initialized() {
            return Err("not_initialized".into());
        }
        if !s.vault.is_unlocked() {
            s.cli_grant = None;
            return Err("locked".into());
        }
        match s.cli_grant.as_mut() {
            Some(g) if g.valid() => {
                g.last_used = Instant::now();
                Ok(true)
            }
            _ => Ok(false),
        }
    };
    if check()? {
        return Ok(());
    }
    // One dialog at a time; requests that waited behind it reuse its answer.
    let _asking = ASKING.lock().unwrap_or_else(|e| e.into_inner());
    if check()? {
        return Ok(());
    }
    crate::bridge::show_window(app);
    let from = if client.trim().is_empty() { tr("终端", "Terminal", "ターミナル").to_string() } else { client.trim().chars().take(80).collect() };
    let allowed = app
        .dialog()
        .message(trf(
            "命令行工具想读取 100Pass 里的条目（包括密码）。\n\n来自：{from}\n\n允许后，10 分钟内持续使用不再询问；锁定 100Pass 后需要重新允许。如果不是你或你让 AI 发起的，请点「拒绝」。",
            "The command-line tool wants to read items in 100Pass, including passwords.\n\nFrom: {from}\n\nOnce allowed, it keeps working for 10 minutes without asking again. After you lock 100Pass, you must allow it again. If this was not you or an AI you asked, click \"Deny\".",
            "コマンドラインツールが 100Pass のアイテム（パスワードを含む）を読み取ろうとしています。\n\n送信元：{from}\n\n許可すると、10 分間は再度確認せずに使い続けます。100Pass をロックすると、再度許可が必要になります。ご自身の操作、または AI に依頼したものでなければ「拒否」を押してください。",
            &[("from", from.as_str())],
        ))
        .title(tr("允许命令行访问 100Pass？", "Allow command-line access to 100Pass?", "コマンドラインから 100Pass へのアクセスを許可しますか？"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            tr("允许", "Allow", "許可").into(),
            tr("拒绝", "Deny", "拒否").into(),
        ))
        .blocking_show();
    if !allowed {
        return Err("denied".into());
    }
    let mut s = state.lock().unwrap();
    if !s.vault.is_unlocked() {
        return Err("locked".into());
    }
    let now = Instant::now();
    s.cli_grant = Some(Grant { granted_at: now, last_used: now });
    Ok(())
}

/// Find one item by id, exact title, website, or a unique part of the title.
pub fn resolve<'a>(v: &'a Vault, query: &str) -> Result<&'a Item, String> {
    let q = query.trim();
    if q.is_empty() {
        return Err(tr("请指定条目（名称、ID 或网址）", "Specify an item by name, ID or website.", "アイテムを指定してください（名前、ID、またはウェブサイト）。").into());
    }
    if let Ok(item) = v.get(q)
        && item.trashed_at.is_none()
    {
        return Ok(item);
    }
    let live: Vec<&Item> = v.all_items().map_err(|e| e.to_string())?.into_iter().filter(|i| i.trashed_at.is_none()).collect();
    let ql = q.to_lowercase();
    let pick = |found: Vec<&'a Item>| -> Option<Result<&'a Item, String>> {
        match found.len() {
            0 => None,
            1 => Some(Ok(found[0])),
            _ => {
                let names: Vec<String> = found
                    .iter()
                    .take(10)
                    .map(|i| format!("  {}  {}  {}", i.id, i.data.title, i.data.username))
                    .collect();
                Some(Err(format!(
                    "{}\n{}",
                    trf(
                        "有 {n} 个条目匹配「{q}」，请改用 ID：",
                        "{n} items match \"{q}\". Use an ID instead:",
                        "「{q}」に一致するアイテムが {n} 件あります。ID を指定してください：",
                        &[("n", found.len().to_string().as_str()), ("q", q)],
                    ),
                    names.join("\n"),
                )))
            }
        }
    };
    let exact: Vec<&Item> = live.iter().copied().filter(|i| i.data.title.trim().to_lowercase() == ql).collect();
    if let Some(r) = pick(exact) {
        return r;
    }
    if q.contains('.') {
        let by_url: Vec<&Item> = live
            .iter()
            .copied()
            .filter(|i| i.data.urls.iter().any(|u| match_score(u, q) == Some(2)))
            .collect();
        if let Some(r) = pick(by_url) {
            return r;
        }
        let by_site: Vec<&Item> =
            live.iter().copied().filter(|i| i.data.urls.iter().any(|u| match_score(u, q).is_some())).collect();
        if let Some(r) = pick(by_site) {
            return r;
        }
    }
    let partial: Vec<&Item> = live.iter().copied().filter(|i| i.data.title.to_lowercase().contains(&ql)).collect();
    pick(partial).unwrap_or_else(|| {
        Err(trf(
            "没有找到条目「{q}」",
            "No item found for \"{q}\".",
            "「{q}」に一致するアイテムが見つかりません。",
            &[("q", q)],
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use vault_core::{ItemData, KdfParams};

    fn vault() -> (Vault, Vec<String>) {
        let mut v = Vault::open_in_memory().unwrap();
        v.create_account("", "password1", KdfParams { m_kib: 64, t: 1, p: 1 }).unwrap();
        let mut ids = vec![];
        for (t, u, url) in [
            ("GitHub", "scott", "https://github.com/login"),
            ("GitHub 工作", "work", "https://github.com"),
            ("Cloudflare", "me", "https://dash.cloudflare.com/login"),
            ("阿里云", "a", "https://account.aliyun.com"),
        ] {
            let d = ItemData { kind: ItemKind::Login, title: t.into(), username: u.into(), password: "p".into(), urls: vec![url.into()], ..Default::default() };
            ids.push(v.create_item(d).unwrap().id);
        }
        (v, ids)
    }

    #[test]
    fn resolves_by_id_title_url_and_partial_title() {
        let (v, ids) = vault();
        assert_eq!(resolve(&v, &ids[2]).unwrap().data.title, "Cloudflare");
        assert_eq!(resolve(&v, "github").unwrap().data.username, "scott", "exact title wins over partial");
        assert_eq!(resolve(&v, "cloudflare.com").unwrap().data.title, "Cloudflare", "same site");
        assert_eq!(resolve(&v, "阿里").unwrap().data.title, "阿里云");
        let err = resolve(&v, "github.com").unwrap_err();
        assert!(err.contains("2 个条目"), "{err}");
        assert!(resolve(&v, "nothing-here").is_err());
        assert!(resolve(&v, " ").is_err());
    }

    #[test]
    fn trashed_items_are_not_found() {
        let (mut v, ids) = vault();
        v.trash(&ids[2]).unwrap();
        assert!(resolve(&v, &ids[2]).is_err());
        assert!(resolve(&v, "Cloudflare").is_err());
    }
}

// ---------- putting `100pass` on the PATH ----------

fn cli_binary() -> Result<std::path::PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no exe dir")?;
    let p = dir.join(if cfg!(windows) { "pass100-cli.exe" } else { "pass100-cli" });
    if p.exists() { Ok(p) } else { Err(trf(
        "找不到命令行程序：{p}",
        "Command-line tool not found: {p}",
        "コマンドラインツールが見つかりません：{p}",
        &[("p", p.display().to_string().as_str())],
    )) }
}

#[cfg(target_os = "macos")]
const MAC_LINK: &str = "/usr/local/bin/100pass";

#[cfg(windows)]
fn win_bin_dir() -> Result<std::path::PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA").ok_or("no LOCALAPPDATA")?;
    Ok(std::path::PathBuf::from(base).join("100Pass").join("bin"))
}

/// Where `100pass` is installed, if it points at this app's CLI.
pub fn installed_path() -> Option<String> {
    let target = cli_binary().ok()?;
    #[cfg(target_os = "macos")]
    {
        let link = std::fs::read_link(MAC_LINK).ok()?;
        return (link == target).then(|| MAC_LINK.to_string());
    }
    #[cfg(windows)]
    {
        let shim = win_bin_dir().ok()?.join("100pass.cmd");
        let text = std::fs::read_to_string(&shim).ok()?;
        return text.contains(&*target.to_string_lossy()).then(|| shim.to_string_lossy().into_owned());
    }
    #[allow(unreachable_code)]
    {
        let _ = target;
        None
    }
}

/// Make `100pass` available in terminals. Returns where it was installed.
pub fn install() -> Result<String, String> {
    let target = cli_binary()?;
    #[cfg(target_os = "macos")]
    {
        let direct = (|| -> std::io::Result<()> {
            std::fs::create_dir_all("/usr/local/bin")?;
            if std::fs::symlink_metadata(MAC_LINK).is_ok() {
                std::fs::remove_file(MAC_LINK)?;
            }
            std::os::unix::fs::symlink(&target, MAC_LINK)
        })();
        if direct.is_err() {
            // /usr/local/bin is usually root-owned: ask for an administrator password, like other apps do.
            let sh = format!(
                "mkdir -p /usr/local/bin && ln -sfn '{}' '{MAC_LINK}'",
                target.to_string_lossy().replace('\'', r"'\''")
            );
            let script = format!(
                "do shell script \"{}\" with prompt \"{}\" with administrator privileges",
                sh.replace('\\', "\\\\").replace('"', "\\\""),
                tr(
                    "100Pass 要在 /usr/local/bin 安装 100pass 命令",
                    "100Pass needs to install the 100pass command in /usr/local/bin",
                    "100Pass が /usr/local/bin に 100pass コマンドをインストールします",
                ),
            );
            let out = std::process::Command::new("osascript").args(["-e", &script]).output().map_err(|e| e.to_string())?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(if err.contains("-128") {
                    tr("已取消", "Cancelled.", "キャンセルしました。").into()
                } else {
                    trf("安装失败：{err}", "Installation failed: {err}", "インストールに失敗しました：{err}", &[("err", err.trim())])
                });
            }
        }
        return Ok(MAC_LINK.into());
    }
    #[cfg(windows)]
    {
        let dir = win_bin_dir()?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let shim = dir.join("100pass.cmd");
        std::fs::write(&shim, format!("@echo off\r\n\"{}\" %*\r\n", target.display())).map_err(|e| e.to_string())?;
        let d = dir.to_string_lossy().replace('\'', "''");
        let ps = format!(
            "$p=[Environment]::GetEnvironmentVariable('Path','User'); if(-not $p){{$p=''}}; \
             if(($p -split ';') -notcontains '{d}'){{[Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';')+';{d}').TrimStart(';'), 'User')}}"
        );
        use std::os::windows::process::CommandExt;
        let ok = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            return Err(trf(
                "已写入 {shim}，但没能加入 PATH，请手动把 {dir} 加到 PATH",
                "Wrote {shim}, but could not add it to PATH. Add {dir} to PATH manually.",
                "{shim} に書き込みましたが、PATH に追加できませんでした。{dir} を手動で PATH に追加してください。",
                &[("shim", shim.display().to_string().as_str()), ("dir", dir.display().to_string().as_str())],
            ));
        }
        return Ok(shim.to_string_lossy().into_owned());
    }
    #[allow(unreachable_code)]
    {
        let _ = target;
        Err(tr("这个系统暂不支持自动安装", "Automatic installation is not supported on this system yet.", "このシステムにはまだ自動インストールに対応していません。").into())
    }
}
