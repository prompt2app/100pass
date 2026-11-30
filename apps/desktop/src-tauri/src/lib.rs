//! Desktop app backend. All keys and plaintext stay in this Rust process; the web UI
//! only receives what it needs to display, through the commands below.

mod bridge;

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use vault_core::audit::{self, AuditReport};
use vault_core::generator::{self, PasswordOptions};
use vault_core::import;
use vault_core::totp::{self, TotpCode};
use vault_core::{AccountKey, Error, Item, ItemData, ItemSummary, KdfParams, ListFilter, Vault};

const KEYRING_SERVICE: &str = "com.pass100.desktop";
const CLIPBOARD_CLEAR_SECS: u64 = 30;

pub(crate) struct AppState {
    vault: Vault,
    account_key: Option<AccountKey>,
    last_activity: Instant,
    auto_lock_minutes: u64,
}

pub(crate) type Shared = Mutex<AppState>;
type CmdResult<T> = Result<T, String>;

/// User-facing error text (Chinese UI).
fn msg(e: Error) -> String {
    match e {
        Error::Locked => "已锁定，请先解锁".into(),
        Error::WrongPassword => "主密码或账户密钥不对".into(),
        Error::InvalidAccountKey => "账户密钥格式不对，请检查是否抄错".into(),
        Error::AccountMismatch => "这个账户密钥不属于本机的账户".into(),
        Error::AlreadyInitialized => "本机已经有账户了".into(),
        Error::NotInitialized => "还没有创建账户".into(),
        Error::NotFound => "条目不存在".into(),
        Error::Invalid(s) if s.contains("at least 8") => "主密码至少 8 个字符".into(),
        Error::Invalid(s) => format!("输入有误：{s}"),
        Error::Import(s) => format!("导入失败：{s}"),
        other => format!("出错了：{other}"),
    }
}

fn keyring_entry(account_id: &str) -> CmdResult<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, account_id).map_err(|e| format!("无法访问系统钥匙串：{e}"))
}

fn load_account_key(account_id: &str) -> Option<AccountKey> {
    let s = keyring_entry(account_id).ok()?.get_password().ok()?;
    AccountKey::parse(&s).ok()
}

fn store_account_key(ak: &AccountKey) -> CmdResult<()> {
    keyring_entry(ak.account_id())?
        .set_password(&ak.to_display())
        .map_err(|e| format!("无法保存到系统钥匙串：{e}"))
}

/// Run `f` with the state, refreshing the idle timer.
fn with<T>(state: &State<Shared>, f: impl FnOnce(&mut AppState) -> vault_core::Result<T>) -> CmdResult<T> {
    let mut s = state.lock().unwrap();
    s.last_activity = Instant::now();
    f(&mut s).map_err(msg)
}

#[derive(Serialize)]
struct Status {
    initialized: bool,
    unlocked: bool,
    email: String,
    account_id: String,
    /// The account key is in the OS keychain, so the user only needs the master password.
    has_account_key: bool,
    auto_lock_minutes: u64,
}

#[tauri::command]
fn status(state: State<Shared>) -> Status {
    let mut s = state.lock().unwrap();
    if s.account_key.is_none() {
        if let Some(id) = s.vault.account().map(|m| m.account_id.clone()) {
            s.account_key = load_account_key(&id);
        }
    }
    let meta = s.vault.account();
    Status {
        initialized: s.vault.is_initialized(),
        unlocked: s.vault.is_unlocked(),
        email: meta.map(|m| m.email.clone()).unwrap_or_default(),
        account_id: meta.map(|m| m.account_id.clone()).unwrap_or_default(),
        has_account_key: s.account_key.is_some(),
        auto_lock_minutes: s.auto_lock_minutes,
    }
}

/// Create the account. Returns the account key for the user to write down.
#[tauri::command]
fn create_account(state: State<Shared>, email: String, password: String) -> CmdResult<String> {
    let mut s = state.lock().unwrap();
    let ak = s.vault.create_account(&email, &password, KdfParams::default()).map_err(msg)?;
    store_account_key(&ak)?;
    let display = ak.to_display();
    s.account_key = Some(ak);
    s.last_activity = Instant::now();
    Ok(display)
}

#[tauri::command]
fn unlock(state: State<Shared>, password: String, account_key: Option<String>) -> CmdResult<()> {
    let mut s = state.lock().unwrap();
    let ak = match account_key.filter(|k| !k.trim().is_empty()) {
        Some(text) => AccountKey::parse(&text).map_err(msg)?,
        None => s.account_key.clone().ok_or("请输入账户密钥（在应急包上）")?,
    };
    s.vault.unlock(&password, &ak).map_err(msg)?;
    // Entered by hand and correct: remember it in the keychain for next time.
    if s.account_key.is_none() {
        let _ = store_account_key(&ak);
    }
    s.account_key = Some(ak);
    s.last_activity = Instant::now();
    Ok(())
}

#[tauri::command]
fn lock(state: State<Shared>) {
    state.lock().unwrap().vault.lock();
}

#[tauri::command]
fn set_auto_lock(state: State<Shared>, minutes: u64) {
    state.lock().unwrap().auto_lock_minutes = minutes.clamp(1, 240);
}

#[tauri::command]
fn list_items(state: State<Shared>, filter: ListFilter) -> CmdResult<Vec<ItemSummary>> {
    with(&state, |s| s.vault.list(&filter))
}

#[tauri::command]
fn get_item(state: State<Shared>, id: String) -> CmdResult<Item> {
    with(&state, |s| s.vault.get(&id).cloned())
}

#[tauri::command]
fn create_item(state: State<Shared>, data: ItemData) -> CmdResult<Item> {
    check_totp(&data)?;
    with(&state, |s| s.vault.create_item(data))
}

#[tauri::command]
fn update_item(state: State<Shared>, id: String, data: ItemData) -> CmdResult<Item> {
    check_totp(&data)?;
    with(&state, |s| s.vault.update_item(&id, data))
}

fn check_totp(d: &ItemData) -> CmdResult<()> {
    if !d.totp.trim().is_empty() {
        totp::validate(&d.totp).map_err(|_| "两步验证密钥格式不对（应为 base32 或 otpauth:// 链接）".to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn trash_item(state: State<Shared>, id: String) -> CmdResult<()> {
    with(&state, |s| s.vault.trash(&id).map(|_| ()))
}

#[tauri::command]
fn restore_item(state: State<Shared>, id: String) -> CmdResult<()> {
    with(&state, |s| s.vault.restore(&id).map(|_| ()))
}

#[tauri::command]
fn purge_item(state: State<Shared>, id: String) -> CmdResult<()> {
    with(&state, |s| s.vault.purge(&id))
}

#[tauri::command]
fn empty_trash(state: State<Shared>) -> CmdResult<usize> {
    with(&state, |s| s.vault.empty_trash(true))
}

#[tauri::command]
fn item_history(state: State<Shared>, id: String) -> CmdResult<Vec<Item>> {
    with(&state, |s| s.vault.history(&id))
}

#[tauri::command]
fn list_tags(state: State<Shared>) -> CmdResult<Vec<(String, usize)>> {
    with(&state, |s| s.vault.tags())
}

#[tauri::command]
fn item_totp(state: State<Shared>, id: String) -> CmdResult<TotpCode> {
    with(&state, |s| {
        let item = s.vault.get(&id)?;
        totp::code_now(&item.data.totp)
    })
}

#[tauri::command]
fn generate_password(options: PasswordOptions) -> CmdResult<String> {
    generator::generate_password(&options).map_err(msg)
}

#[tauri::command]
fn generate_passphrase(words: usize, separator: String) -> CmdResult<String> {
    generator::generate_passphrase(words, &separator).map_err(msg)
}

#[tauri::command]
fn password_strength(password: String) -> (f64, bool) {
    (audit::strength_bits(&password), audit::is_weak(&password))
}

#[tauri::command]
fn run_audit(state: State<Shared>) -> CmdResult<AuditReport> {
    with(&state, |s| Ok(audit::audit(s.vault.all_items()?)))
}

/// Copy a field of an item to the clipboard and clear it after 30 s (if unchanged).
#[tauri::command]
fn copy_field(app: AppHandle, state: State<Shared>, id: String, field: String) -> CmdResult<()> {
    let value = with(&state, |s| {
        let i = s.vault.get(&id)?;
        Ok(match field.as_str() {
            "username" => i.data.username.clone(),
            "password" => i.data.password.clone(),
            "totp" => totp::code_now(&i.data.totp)?.code,
            "url" => i.data.urls.first().cloned().unwrap_or_default(),
            other => i.data.fields.iter().find(|f| f.name == other).map(|f| f.value.clone()).unwrap_or_default(),
        })
    })?;
    copy_text(app, value)
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> CmdResult<()> {
    copy_with_clear(app, text)
}

/// Copy to the clipboard and clear it after 30 s if it still holds the same text.
pub(crate) fn copy_with_clear(app: AppHandle, text: String) -> CmdResult<()> {
    app.clipboard().write_text(text.clone()).map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(CLIPBOARD_CLEAR_SECS));
        if app.clipboard().read_text().ok().as_deref() == Some(text.as_str()) {
            let _ = app.clipboard().write_text(String::new());
        }
    });
    Ok(())
}

#[derive(Serialize)]
struct ImportResult {
    imported: usize,
}

#[tauri::command]
fn import_file(state: State<Shared>, path: String) -> CmdResult<ImportResult> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读不了文件：{e}"))?;
    let items = import::parse_any(&text).map_err(msg)?;
    with(&state, |s| {
        let n = items.len();
        for d in items {
            s.vault.create_item(d)?;
        }
        Ok(ImportResult { imported: n })
    })
}

#[tauri::command]
fn export_backup(state: State<Shared>, path: String, password: String) -> CmdResult<usize> {
    let (json, n) = with(&state, |s| {
        let items = s.vault.all_items()?;
        Ok((import::export_backup(&items, &password, KdfParams::default())?, items.len()))
    })?;
    std::fs::write(&path, json).map_err(|e| format!("写不了文件：{e}"))?;
    Ok(n)
}

#[tauri::command]
fn restore_backup(state: State<Shared>, path: String, password: String) -> CmdResult<ImportResult> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读不了文件：{e}"))?;
    let items = import::import_backup(&text, &password).map_err(msg)?;
    with(&state, |s| {
        let existing: std::collections::HashSet<String> =
            s.vault.all_items()?.iter().map(|i| i.id.clone()).collect();
        let mut n = 0;
        for it in items.into_iter().filter(|i| !existing.contains(&i.id)) {
            s.vault.create_item(it.data)?;
            n += 1;
        }
        Ok(ImportResult { imported: n })
    })
}

#[tauri::command]
fn change_master_password(state: State<Shared>, old: String, new: String) -> CmdResult<()> {
    let mut s = state.lock().unwrap();
    let ak = s.account_key.clone().ok_or("找不到账户密钥")?;
    s.vault.change_master_password(&old, &new, &ak).map_err(msg)
}

/// Show the account key again (after re-entering the master password).
#[tauri::command]
fn reveal_account_key(state: State<Shared>, password: String) -> CmdResult<String> {
    let s = state.lock().unwrap();
    let ak = s.account_key.clone().ok_or("找不到账户密钥")?;
    s.vault.verify_master_password(&password, &ak).map_err(msg)?;
    Ok(ak.to_display())
}

/// Register the browser-extension bridge with installed browsers (user clicks a button in Settings).
#[tauri::command]
fn install_browser_integration() -> CmdResult<Vec<String>> {
    bridge::install_native_host()
}

#[tauri::command]
fn save_text_file(path: String, text: String) -> CmdResult<()> {
    std::fs::write(&path, text).map_err(|e| format!("写不了文件：{e}"))
}

/// Lock after the idle timeout and tell the UI.
fn spawn_auto_lock(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(10));
        let state = app.state::<Shared>();
        let mut s = state.lock().unwrap();
        let timeout = Duration::from_secs(s.auto_lock_minutes * 60);
        if s.vault.is_unlocked() && s.last_activity.elapsed() > timeout {
            s.vault.lock();
            drop(s);
            let _ = app.emit("vault-locked", ());
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let vault = Vault::open(dir.join("vault.db"))?;
            app.manage::<Shared>(Mutex::new(AppState {
                vault,
                account_key: None,
                last_activity: Instant::now(),
                auto_lock_minutes: 10,
            }));
            spawn_auto_lock(app.handle().clone());
            bridge::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            status,
            create_account,
            unlock,
            lock,
            set_auto_lock,
            list_items,
            get_item,
            create_item,
            update_item,
            trash_item,
            restore_item,
            purge_item,
            empty_trash,
            item_history,
            list_tags,
            item_totp,
            generate_password,
            generate_passphrase,
            password_strength,
            run_audit,
            copy_field,
            copy_text,
            import_file,
            export_backup,
            restore_backup,
            change_master_password,
            reveal_account_key,
            save_text_file,
            install_browser_integration,
        ])
        .run(tauri::generate_context!())
        .expect("error while running 100pass");
}
