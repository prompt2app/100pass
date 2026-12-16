//! Desktop app backend. All keys and plaintext stay in this Rust process; the web UI
//! only receives what it needs to display, through the commands below.

mod biometric;
mod bridge;
mod cli;
mod favicon;
mod platform;
mod settings;
mod update;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu, AboutMetadata};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_clipboard_manager::ClipboardExt;
use vault_core::audit::{self, AuditReport};
use vault_core::generator::{self, PasswordOptions};
use vault_core::import::{self, ImportOptions, ParsedImport, Source};
use vault_core::totp::{self, TotpCode};
use vault_core::{
    AccountKey, Error, Item, ItemData, ItemKind, ItemSummary, KdfParams, ListFilter, Vault,
};

use vault_core::i18n::{tr, trf};

const KEYRING_SERVICE: &str = "com.pass100.desktop";
const CLIPBOARD_CLEAR_SECS: u64 = 30;

pub(crate) struct AppState {
    vault: Vault,
    account_key: Option<AccountKey>,
    last_activity: Instant,
    settings: settings::Settings,
    settings_path: PathBuf,
    /// Logins the browser asked to save while the vault was locked. Memory only (never written
    /// to disk unencrypted); saved into the vault on the next unlock, lost if the app quits first.
    pending_saves: Vec<bridge::PendingSave>,
    /// The user allowed the command-line tool; cleared on lock.
    cli_grant: Option<cli::Grant>,
    /// Master key kept while locked, for Touch ID / Windows Hello. Memory only, wiped on drop;
    /// gone when the app quits, so the first unlock after a start always needs the master password.
    quick_key: Option<vault_core::crypto::SecretKey>,
    /// Enrolled-fingerprints marker taken at the last master-password unlock (macOS); a fingerprint
    /// unlock is refused when it changed since.
    bio_domain: Option<Vec<u8>>,
}

impl AppState {
    fn new(vault: Vault, settings: settings::Settings, settings_path: PathBuf) -> Self {
        AppState {
            vault,
            account_key: None,
            last_activity: Instant::now(),
            settings,
            settings_path,
            pending_saves: Vec::new(),
            cli_grant: None,
            quick_key: None,
            bio_domain: None,
        }
    }

    /// Every lock goes through here. `keep_quick_key`: the lock may keep the master key in memory
    /// for a fingerprint unlock (only when the setting is on); quitting passes false.
    pub(crate) fn lock_now(&mut self, keep_quick_key: bool) {
        if keep_quick_key && self.settings.biometric_unlock {
            if let Some(mk) = self.vault.lock_keep_key() {
                self.quick_key = Some(mk);
            }
        } else {
            self.vault.lock();
            self.quick_key = None;
        }
        self.cli_grant = None;
    }

    /// Takes new (already validated and saved) preferences. Turning fingerprint unlock off
    /// forgets the kept key at once.
    fn apply_settings(&mut self, value: settings::Settings) {
        if !value.biometric_unlock {
            self.quick_key = None;
        }
        self.settings = value;
    }
}

pub(crate) type Shared = Mutex<AppState>;
type CmdResult<T> = Result<T, String>;

/// User-facing error text, in the interface language.
fn msg(e: Error) -> String {
    match e {
        Error::Locked => tr("已锁定，请先解锁", "Locked. Unlock it first.", "ロックされています。先にロックを解除してください。").into(),
        Error::WrongPassword => tr("主密码或账户密钥不对", "Wrong master password or Account Key.", "マスターパスワードまたはアカウントキーが正しくありません。").into(),
        Error::InvalidAccountKey => tr("账户密钥格式不对，请检查是否抄错", "The Account Key is in the wrong format. Check it for typos.", "アカウントキーの形式が正しくありません。入力ミスがないか確認してください。").into(),
        Error::AccountMismatch => tr("这个账户密钥不属于本机的账户", "This Account Key does not belong to the account on this computer.", "このアカウントキーは、このコンピューターのアカウントのものではありません。").into(),
        Error::AlreadyInitialized => tr("本机已经有账户了", "This computer already has an account.", "このコンピューターにはすでにアカウントがあります。").into(),
        Error::NotInitialized => tr("还没有创建账户", "No account has been created yet.", "アカウントがまだ作成されていません。").into(),
        Error::NotFound => tr("条目不存在", "Item not found.", "アイテムが見つかりません。").into(),
        Error::Invalid(s) if s.contains("at least 8") => tr("主密码至少 8 个字符", "The master password must be at least 8 characters.", "マスターパスワードは 8 文字以上にしてください。").into(),
        Error::Invalid(s) => trf("输入有误：{s}", "Invalid input: {s}", "入力に誤りがあります：{s}", &[("s", s.as_str())]),
        Error::Import(s) => trf("导入失败：{s}", "Import failed: {s}", "インポートに失敗しました：{s}", &[("s", s.as_str())]),
        other => {
            let o = other.to_string();
            trf("出错了：{o}", "Something went wrong: {o}", "エラーが発生しました：{o}", &[("o", o.as_str())])
        }
    }
}

fn keyring_entry(account_id: &str) -> CmdResult<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, account_id).map_err(|e| {
        trf("无法访问系统钥匙串：{e}", "Cannot access the system keychain: {e}", "システムのキーチェーンにアクセスできません：{e}", &[("e", e.to_string().as_str())])
    })
}

fn load_account_key(account_id: &str) -> Option<AccountKey> {
    let s = keyring_entry(account_id).ok()?.get_password().ok()?;
    AccountKey::parse(&s).ok()
}

fn store_account_key(ak: &AccountKey) -> CmdResult<()> {
    keyring_entry(ak.account_id())?
        .set_password(&ak.to_display())
        .map_err(|e| {
            trf("无法保存到系统钥匙串：{e}", "Cannot save to the system keychain: {e}", "システムのキーチェーンに保存できません：{e}", &[("e", e.to_string().as_str())])
        })
}

/// Run `f` with the state, refreshing the idle timer.
fn with<T>(
    state: &State<Shared>,
    f: impl FnOnce(&mut AppState) -> vault_core::Result<T>,
) -> CmdResult<T> {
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
    /// This computer has Touch ID / Windows Hello set up.
    biometric_available: bool,
    /// "touch_id" | "windows_hello" | "" — which wording the UI uses.
    biometric_kind: &'static str,
    /// A master key is kept in memory and the setting is on: the lock screen offers the fingerprint.
    quick_unlock_ready: bool,
}

#[tauri::command]
fn status(state: State<Shared>) -> Status {
    // Read the keychain without holding the state lock: macOS may show a permission prompt
    // (e.g. after an update), and the browser bridge and CLI must not hang meanwhile.
    let need_key = {
        let s = state.lock().unwrap();
        if s.account_key.is_none() { s.vault.account().map(|m| m.account_id.clone()) } else { None }
    };
    let loaded = need_key.and_then(|id| load_account_key(&id));
    let biometric_available = biometric::capable();
    // Fingerprints may have been set up since; refresh for the next status / lock.
    biometric::refresh_capable();
    let mut s = state.lock().unwrap();
    if s.account_key.is_none() && loaded.is_some() {
        s.account_key = loaded;
    }
    let meta = s.vault.account();
    Status {
        initialized: s.vault.is_initialized(),
        unlocked: s.vault.is_unlocked(),
        email: meta.map(|m| m.email.clone()).unwrap_or_default(),
        account_id: meta.map(|m| m.account_id.clone()).unwrap_or_default(),
        has_account_key: s.account_key.is_some(),
        auto_lock_minutes: s.settings.auto_lock_minutes,
        biometric_available,
        biometric_kind: biometric::kind(),
        quick_unlock_ready: s.quick_key.is_some() && s.settings.biometric_unlock && biometric_available,
    }
}

/// Create the account. Returns the account key for the user to write down.
#[tauri::command]
fn create_account(state: State<Shared>, email: String, password: String) -> CmdResult<String> {
    let mut s = state.lock().unwrap();
    let ak = s
        .vault
        .create_account(&email, &password, KdfParams::default())
        .map_err(msg)?;
    store_account_key(&ak)?;
    let display = ak.to_display();
    s.account_key = Some(ak);
    s.last_activity = Instant::now();
    Ok(display)
}

/// Unlocks, then saves any logins the browser queued while locked. Returns how many were saved.
#[tauri::command]
fn unlock(state: State<Shared>, password: String, account_key: Option<String>) -> CmdResult<usize> {
    // Read before taking the state lock (a quick local call on macOS, None elsewhere).
    let bio_domain = biometric::domain_state();
    let mut s = state.lock().unwrap();
    let ak = match account_key.filter(|k| !k.trim().is_empty()) {
        Some(text) => AccountKey::parse(&text).map_err(msg)?,
        None => s
            .account_key
            .clone()
            .ok_or(tr("请输入账户密钥（在应急包上）", "Enter the Account Key (it is on your Emergency Kit).", "アカウントキーを入力してください（緊急キットに記載されています）。"))?,
    };
    s.vault.unlock(&password, &ak).map_err(msg)?;
    // Entered by hand and correct: remember it in the keychain for next time.
    if s.account_key.is_none() {
        let _ = store_account_key(&ak);
    }
    s.account_key = Some(ak);
    s.bio_domain = bio_domain;
    Ok(after_unlock(&mut s))
}

/// After any unlock: refresh the idle timer and save the logins the browser queued while locked.
/// Returns how many were saved.
fn after_unlock(s: &mut AppState) -> usize {
    s.last_activity = Instant::now();
    let pending = std::mem::take(&mut s.pending_saves);
    let mut saved = 0;
    for p in &pending {
        if let Ok(action) = bridge::save_login(&mut s.vault, p) {
            if action != "none" {
                saved += 1;
            }
        }
    }
    saved
}

/// Touch ID / Windows Hello unlock with the master key kept in memory since the last lock.
/// "cancelled" when the user dismissed the prompt (the UI shows nothing for it).
#[tauri::command]
async fn biometric_unlock(app: AppHandle) -> CmdResult<usize> {
    {
        let state = app.state::<Shared>();
        let s = state.lock().unwrap();
        if s.vault.is_unlocked() {
            return Ok(0);
        }
        if s.quick_key.is_none() || !s.settings.biometric_unlock {
            return Err(tr("请输入主密码", "Enter your master password.", "マスターパスワードを入力してください。").into());
        }
    }
    let window = main_window_handle(&app);
    let reason = tr("解锁 100Pass", "unlock 100Pass", "100Pass のロックを解除").to_string();
    // Wait for the system prompt off the main thread and without the state lock.
    let verdict = tauri::async_runtime::spawn_blocking(move || biometric::verify(&reason, window))
        .await
        .map_err(|e| e.to_string())?;
    let domain_now = match verdict {
        Ok(d) => d,
        Err(biometric::VerifyError::Cancelled) => return Err("cancelled".into()),
        Err(biometric::VerifyError::Unavailable) => {
            return Err(tr("指纹识别现在不可用，请输入主密码", "Fingerprint unlock is not available right now. Enter your master password.", "指紋認証は現在使用できません。マスターパスワードを入力してください。").into())
        }
        Err(biometric::VerifyError::Failed) => {
            return Err(tr("没有验证通过，请再试一次或输入主密码", "Verification failed. Try again or enter your master password.", "認証できませんでした。もう一度試すか、マスターパスワードを入力してください。").into())
        }
        Err(biometric::VerifyError::Other(e)) => return Err(e),
    };
    let state = app.state::<Shared>();
    let mut s = state.lock().unwrap();
    if !biometric::enrollment_unchanged(s.bio_domain.as_deref(), domain_now.as_deref()) {
        // A finger was added or removed since the master password was entered: do not trust it.
        s.quick_key = None;
        return Err(tr("指纹设置有变化，请输入主密码", "Your fingerprints have changed. Enter your master password.", "指紋の設定が変更されました。マスターパスワードを入力してください。").into());
    }
    // Unlocked with the master password meanwhile: nothing more to do.
    if s.vault.is_unlocked() {
        return Ok(0);
    }
    let mk = s
        .quick_key
        .clone()
        .ok_or(tr("请输入主密码", "Enter your master password.", "マスターパスワードを入力してください。"))?;
    if let Err(e) = s.vault.unlock_with_key(mk) {
        s.quick_key = None;
        return Err(msg(e));
    }
    Ok(after_unlock(&mut s))
}

/// The main window's HWND for anchoring the Windows Hello prompt; None elsewhere.
fn main_window_handle(app: &AppHandle) -> Option<isize> {
    #[cfg(windows)]
    {
        app.get_webview_window("main").and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
}

#[tauri::command]
fn lock(state: State<Shared>) {
    state.lock().unwrap().lock_now(biometric::capable());
}

/// The language the interface should use ("zh" | "en" | "ja"), with "auto" already resolved
/// against the system language, so the front end and the Rust side always agree.
#[tauri::command]
fn ui_language() -> &'static str {
    vault_core::i18n::lang().code()
}

#[tauri::command]
fn get_settings(state: State<Shared>) -> settings::Settings {
    state.lock().unwrap().settings.clone()
}

/// Validates, applies and saves the preferences. Rejected values are not partially applied.
#[tauri::command]
fn set_settings(app: AppHandle, state: State<Shared>, value: settings::Settings) -> CmdResult<()> {
    if !settings::AUTO_LOCK_CHOICES.contains(&value.auto_lock_minutes) {
        return Err(tr("不支持的自动锁定时间", "Unsupported auto-lock time.", "サポートされていない自動ロック時間です。").into());
    }
    // Never hide both the Dock icon and the menu-bar icon: there would be no way back to the window.
    let mut value = value;
    if cfg!(target_os = "macos") && !value.show_dock_icon && !value.show_tray_icon {
        return Err(tr("程序坞图标和菜单栏图标至少要保留一个", "Keep at least one of the Dock icon and the menu bar icon.", "Dock のアイコンとメニューバーのアイコンのうち、少なくとも一方は表示してください。").into());
    }
    if !cfg!(target_os = "macos") {
        value.show_dock_icon = true;
    }
    let mut s = state.lock().unwrap();
    let lang_changed = s.settings.language != value.language;
    value
        .save(&s.settings_path)
        .map_err(|e| trf("保存设置失败：{e}", "Failed to save settings: {e}", "設定を保存できませんでした：{e}", &[("e", e.to_string().as_str())]))?;
    let dock = value.show_dock_icon;
    let dock_changed = s.settings.show_dock_icon != dock;
    let tray = value.show_tray_icon;
    let language = value.language.clone();
    s.apply_settings(value);
    drop(s);
    if lang_changed {
        vault_core::i18n::set_lang(settings::resolve_language(&language));
        refresh_tray_menu(&app);
        refresh_app_menu(&app);
    }
    apply_tray_icon(&app, tray);
    if dock_changed {
        apply_dock_icon(&app, dock);
        // Changing the policy can push the window behind other apps; keep it in front.
        show_main_window(&app);
    }
    Ok(())
}

/// Show or hide the menu-bar / notification-area icon.
fn apply_tray_icon(app: &AppHandle, show: bool) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(show);
    }
}

/// The last version info fetched from the official site, with this app's own version, worded
/// for the interface language and this platform.
#[derive(Serialize)]
struct UpdateState {
    current: &'static str,
    /// Newest version on the site ("" before the first successful check).
    latest: String,
    available: bool,
    date: String,
    /// Up to three points in the interface language (Chinese if missing).
    notes: Vec<String>,
    /// Installer for this OS / CPU, or the release page.
    download_url: String,
    /// Release page in the interface language.
    page_url: String,
}

fn update_state(latest: Option<update::Latest>) -> UpdateState {
    let current = env!("CARGO_PKG_VERSION");
    let lang = vault_core::i18n::lang().code();
    match latest {
        Some(l) => UpdateState {
            current,
            available: update::newer(&l.version, current),
            notes: l.notes_for(lang, 3),
            download_url: l.download_for(update::platform(), lang),
            page_url: l.page_for(lang),
            date: l.date,
            latest: l.version,
        },
        None => UpdateState {
            current,
            latest: String::new(),
            available: false,
            date: String::new(),
            notes: Vec::new(),
            download_url: update::DOWNLOAD_PAGE.into(),
            page_url: update::DOWNLOAD_PAGE.into(),
        },
    }
}

#[tauri::command]
fn get_update() -> UpdateState {
    update_state(update::latest())
}

#[tauri::command]
async fn check_update(app: AppHandle) -> CmdResult<UpdateState> {
    let l = update::check(&app).await.map_err(|e| {
        trf("检查更新失败：{e}", "Failed to check for updates: {e}", "アップデートの確認に失敗しました：{e}", &[("e", e.as_str())])
    })?;
    Ok(update_state(l))
}

/// macOS: Dock icon on (regular app) or off (menu-bar only). Other systems: nothing to do.
#[allow(unused_variables)]
fn apply_dock_icon(app: &AppHandle, show: bool) {
    #[cfg(target_os = "macos")]
    {
        // Menu-bar only while the window is open would hide the window: that waits until it is closed.
        let window_open = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
        if !show && window_open {
            return;
        }
        let policy = if show { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
        let _ = app.set_activation_policy(policy);
    }
}

/// Website icon for a login URL as a `data:` URL, or `None` (show the letter avatar).
#[tauri::command]
async fn site_icon(state: State<'_, Shared>, url: String) -> CmdResult<Option<String>> {
    let Some(host) = favicon::icon_host(&url) else { return Ok(None) };
    let now = vault_core::vault::now_ms();
    let cached = {
        let s = state.lock().unwrap();
        if !s.settings.show_site_icons {
            return Ok(None);
        }
        s.vault
            .get_local_cache(favicon::CACHE_KIND, &host)
            .map_err(msg)?
            .and_then(|b| serde_json::from_slice::<favicon::Cached>(&b).ok())
    };
    if let Some(c) = &cached
        && c.is_fresh(now)
    {
        return Ok(c.icon.clone());
    }
    let fetched = favicon::fetch(&host).await;
    // A site that is down now keeps its old icon.
    let icon = fetched.or_else(|| cached.and_then(|c| c.icon));
    let entry = favicon::Cached { at: now, icon: icon.clone() };
    let s = state.lock().unwrap();
    if s.vault.is_unlocked()
        && let Ok(bytes) = serde_json::to_vec(&entry)
    {
        let _ = s.vault.put_local_cache(favicon::CACHE_KIND, &host, &bytes);
    }
    Ok(icon)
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
        totp::validate(&d.totp)
            .map_err(|_| {
                tr(
                    "两步验证密钥格式不对（应为 base32 或 otpauth:// 链接）",
                    "The two-step verification key is in the wrong format (expected base32 or an otpauth:// link).",
                    "2 段階認証キーの形式が正しくありません（base32 または otpauth:// リンクである必要があります）。",
                )
                .to_string()
            })?;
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

/// Rename a tag on every item; a name that is already a tag merges the two. Returns how many items changed.
#[tauri::command]
fn rename_tag(state: State<Shared>, from: String, to: String) -> CmdResult<usize> {
    with(&state, |s| s.vault.rename_tag(&from, &to))
}

/// Remove a tag from every item (the items stay). Returns how many items changed.
#[tauri::command]
fn delete_tag(state: State<Shared>, tag: String) -> CmdResult<usize> {
    with(&state, |s| s.vault.delete_tag(&tag))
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
            other => i
                .data
                .fields
                .iter()
                .find(|f| f.name == other)
                .map(|f| f.value.clone())
                .unwrap_or_default(),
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
    app.clipboard()
        .write_text(text.clone())
        .map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(CLIPBOARD_CLEAR_SECS));
        if app.clipboard().read_text().ok().as_deref() == Some(text.as_str()) {
            let _ = app.clipboard().write_text(String::new());
        }
    });
    Ok(())
}

/// Warnings shown to the user are capped; the total is still reported.
const MAX_WARNINGS: usize = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportRequest {
    path: String,
    /// Source chosen in the UI, or null for automatic detection.
    source: Option<Source>,
    #[serde(default)]
    options: ImportOptions,
}

#[derive(Serialize, Default)]
struct KindCounts {
    login: usize,
    note: usize,
    card: usize,
    identity: usize,
}

#[derive(Serialize)]
struct SampleRow {
    kind: ItemKind,
    title: String,
    username: String,
    url: String,
}

#[derive(Serialize)]
struct ImportPreview {
    source: Option<Source>,
    source_label: String,
    total: usize,
    by_kind: KindCounts,
    sample: Vec<SampleRow>,
    to_create: usize,
    to_update: usize,
    skipped_duplicates: usize,
    failed_rows: usize,
    warnings: Vec<String>,
    warnings_total: usize,
}

#[derive(Serialize)]
struct ImportSummary {
    imported: usize,
    updated: usize,
    skipped_duplicates: usize,
    failed_rows: usize,
    warnings: Vec<String>,
    warnings_total: usize,
}

fn read_import_file(req: &ImportRequest) -> CmdResult<ParsedImport> {
    let bytes = std::fs::read(&req.path).map_err(|e| read_error(&e))?;
    import::parse_file(&bytes, req.source).map_err(msg)
}

fn capped(warnings: &[String]) -> (Vec<String>, usize) {
    (
        warnings.iter().take(MAX_WARNINGS).cloned().collect(),
        warnings.len(),
    )
}

/// Parse the file and work out what an import would do, without writing anything.
#[tauri::command]
fn import_preview(state: State<Shared>, request: ImportRequest) -> CmdResult<ImportPreview> {
    let parsed = read_import_file(&request)?;
    let mut s = state.lock().unwrap();
    s.last_activity = Instant::now();
    let mut by_kind = KindCounts::default();
    for it in &parsed.items {
        match it.kind {
            ItemKind::Login => by_kind.login += 1,
            ItemKind::Note => by_kind.note += 1,
            ItemKind::Card => by_kind.card += 1,
            ItemKind::Identity => by_kind.identity += 1,
        }
    }
    let sample = parsed
        .items
        .iter()
        .take(20)
        .map(|d| SampleRow {
            kind: d.kind,
            title: d.title.clone(),
            username: d.username.clone(),
            url: d.urls.first().cloned().unwrap_or_default(),
        })
        .collect();
    let plan = {
        let existing = s.vault.all_items().map_err(msg)?;
        import::plan::plan(&existing, parsed.items.clone(), &request.options)
    };
    let (warnings, warnings_total) = capped(&parsed.warnings);
    let source = parsed.source;
    Ok(ImportPreview {
        source,
        source_label: source.map(|x| x.label().to_string()).unwrap_or_default(),
        total: parsed.items.len(),
        by_kind,
        sample,
        to_create: plan.to_create,
        to_update: plan.to_update,
        skipped_duplicates: plan.skipped_duplicates,
        failed_rows: parsed.failed_rows,
        warnings,
        warnings_total,
    })
}

/// Import for real. Everything is written in one transaction: on failure nothing is imported.
#[tauri::command]
fn import_commit(state: State<Shared>, request: ImportRequest) -> CmdResult<ImportSummary> {
    let parsed = read_import_file(&request)?;
    let mut s = state.lock().unwrap();
    s.last_activity = Instant::now();
    let plan = {
        let existing = s.vault.all_items().map_err(msg)?;
        import::plan::plan(&existing, parsed.items, &request.options)
    };
    let counts = s
        .vault
        .apply_import(plan.ops)
        .map_err(|e| {
            let m = msg(e);
            trf(
                "{m}。没有导入任何条目（已全部撤销）",
                "{m} No items were imported (all changes were undone).",
                "{m} インポートされた項目はありません（すべて取り消しました）。",
                &[("m", m.as_str())],
            )
        })?;
    let (warnings, warnings_total) = capped(&parsed.warnings);
    Ok(ImportSummary {
        imported: counts.created,
        updated: counts.updated,
        skipped_duplicates: plan.skipped_duplicates,
        failed_rows: parsed.failed_rows,
        warnings,
        warnings_total,
    })
}

#[tauri::command]
fn export_backup(state: State<Shared>, path: String, password: String) -> CmdResult<usize> {
    let (json, n) = with(&state, |s| {
        let items = s.vault.all_items()?;
        Ok((
            import::export_backup(&items, &password, KdfParams::default())?,
            items.len(),
        ))
    })?;
    std::fs::write(&path, json).map_err(|e| write_error(&e))?;
    Ok(n)
}

#[tauri::command]
fn restore_backup(
    state: State<Shared>,
    path: String,
    password: String,
) -> CmdResult<RestoreResult> {
    let text = std::fs::read_to_string(&path).map_err(|e| read_error(&e))?;
    let items = import::import_backup(&text, &password).map_err(msg)?;
    with(&state, |s| {
        let existing: std::collections::HashSet<String> =
            s.vault.all_items()?.iter().map(|i| i.id.clone()).collect();
        let mut n = 0;
        for it in items.into_iter().filter(|i| !existing.contains(&i.id)) {
            s.vault.create_item(it.data)?;
            n += 1;
        }
        Ok(RestoreResult { imported: n })
    })
}

/// "Cannot read the file" with the OS error. Used by the file commands.
fn read_error(e: &std::io::Error) -> String {
    trf("读不了文件：{e}", "Cannot read the file: {e}", "ファイルを読み込めません：{e}", &[("e", e.to_string().as_str())])
}

/// "Cannot write the file" with the OS error. Used by the file commands.
fn write_error(e: &std::io::Error) -> String {
    trf("写不了文件：{e}", "Cannot write the file: {e}", "ファイルに書き込めません：{e}", &[("e", e.to_string().as_str())])
}

#[derive(Serialize)]
struct RestoreResult {
    imported: usize,
}

#[tauri::command]
fn change_master_password(state: State<Shared>, old: String, new: String) -> CmdResult<()> {
    let mut s = state.lock().unwrap();
    let ak = s.account_key.clone().ok_or(tr("找不到账户密钥", "Account Key not found.", "アカウントキーが見つかりません。"))?;
    s.vault.change_master_password(&old, &new, &ak).map_err(msg)
}

/// Show the account key again (after re-entering the master password).
#[tauri::command]
fn reveal_account_key(state: State<Shared>, password: String) -> CmdResult<String> {
    let s = state.lock().unwrap();
    let ak = s.account_key.clone().ok_or(tr("找不到账户密钥", "Account Key not found.", "アカウントキーが見つかりません。"))?;
    s.vault
        .verify_master_password(&password, &ak)
        .map_err(msg)?;
    Ok(ak.to_display())
}

/// Register the browser-extension bridge with installed browsers (user clicks a button in Settings).
#[tauri::command]
fn install_browser_integration() -> CmdResult<Vec<String>> {
    bridge::install_native_host()
}

#[tauri::command]
fn cli_installed() -> Option<String> {
    cli::installed_path()
}

#[tauri::command]
async fn install_cli() -> CmdResult<String> {
    cli::install()
}

/// Passed on the command line when the system starts 100Pass at login: start in the tray only.
const AUTOSTART_ARG: &str = "--autostart";

#[tauri::command]
fn autostart_enabled(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> CmdResult<()> {
    let launcher = app.autolaunch();
    let r = if on { launcher.enable() } else { launcher.disable() };
    r.map_err(|e| trf("设置登录时启动失败：{e}", "Failed to change launch at login: {e}", "ログイン時に起動する設定を変更できませんでした：{e}", &[("e", e.to_string().as_str())]))
}

#[tauri::command]
fn save_text_file(path: String, text: String) -> CmdResult<()> {
    std::fs::write(&path, text).map_err(|e| write_error(&e))
}

/// How often the lock conditions are checked.
const LOCK_CHECK_INTERVAL: Duration = Duration::from_secs(2);
/// A gap between two checks much longer than the interval means the machine was asleep.
const SLEEP_GAP: Duration = Duration::from_secs(30);

/// Locks the vault on idle timeout, on sleep (wall-clock jump), or while the screen is locked,
/// and tells the UI.
fn spawn_auto_lock(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_tick = SystemTime::now();
        loop {
            std::thread::sleep(LOCK_CHECK_INTERVAL);
            let now = SystemTime::now();
            let slept = now
                .duration_since(last_tick)
                .is_ok_and(|gap| gap > SLEEP_GAP);
            last_tick = now;
            let state = app.state::<Shared>();
            let mut s = state.lock().unwrap();
            if !s.vault.is_unlocked() {
                continue;
            }
            let idle_limit = s.settings.auto_lock_minutes;
            let idle =
                idle_limit > 0 && s.last_activity.elapsed() > Duration::from_secs(idle_limit * 60);
            let sleep_or_screen = s.settings.lock_on_sleep && (slept || platform::screen_locked());
            if idle || sleep_or_screen {
                s.lock_now(biometric::capable());
                drop(s);
                let _ = app.emit("vault-locked", ());
            }
        }
    });
}

/// Shows the main window, used by the tray, Dock click and second launches.
pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    activate_app(app);
}

/// macOS: make 100Pass the active app, so the window comes in front of other apps' windows.
/// A menu-bar-only app (Dock icon off) cannot take the activation: opening it again from Spotlight /
/// Launchpad / the extension left the window behind whatever was in front. So while the window is open
/// it is a regular app (its Dock icon shows); closing the window puts the saved choice back
/// (see CloseRequested). Switching back while the window is open would hide the window again.
#[allow(unused_variables)]
fn activate_app(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(|| {
            let Some(mtm) = objc2::MainThreadMarker::new() else { return };
            let ns_app = objc2_app_kit::NSApplication::sharedApplication(mtm);
            ns_app.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Regular);
            ns_app.activate();
            #[allow(deprecated)]
            ns_app.activateIgnoringOtherApps(true);
        });
    }
}

/// Locks the vault and tells the UI. `quitting`: also forget the key kept for fingerprint unlock.
fn lock_vault(app: &AppHandle, quitting: bool) {
    let state = app.state::<Shared>();
    let mut s = state.lock().unwrap();
    let was_unlocked = s.vault.is_unlocked();
    s.lock_now(!quitting && biometric::capable());
    drop(s);
    if was_unlocked {
        let _ = app.emit("vault-locked", ());
    }
}

const MENU_OPEN: &str = "open";
const MENU_LOCK: &str = "lock";
const MENU_QUIT: &str = "quit";
const MENU_CHECK_UPDATE: &str = "check-update";
const MENU_FEEDBACK: &str = "feedback";

/// Menu 检查更新: bring the window up and let it check (it shows the result, also "up to date").
fn menu_check_update(app: &AppHandle) {
    show_main_window(app);
    let _ = app.emit("update://check", ());
}

/// Menu 反馈问题…: bring the window up and open the feedback dialog there (the front end does that).
fn menu_feedback(app: &AppHandle) {
    show_main_window(app);
    let _ = app.emit("feedback://open", ());
}

/// Menu-bar (macOS) / notification-area (Windows) icon. Closing the window only hides it;
/// the icon is how the user brings it back or quits.
fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    use vault_core::i18n::tr;
    let open = MenuItem::with_id(app, MENU_OPEN, tr("打开 100Pass", "Open 100Pass", "100Pass を開く"), true, None::<&str>)?;
    let lock = MenuItem::with_id(app, MENU_LOCK, tr("立即锁定", "Lock Now", "今すぐロック"), true, None::<&str>)?;
    let check = MenuItem::with_id(app, MENU_CHECK_UPDATE, tr("检查更新…", "Check for Updates…", "アップデートを確認…"), true, None::<&str>)?;
    let feedback = MenuItem::with_id(app, MENU_FEEDBACK, tr("反馈问题…", "Send Feedback…", "フィードバックを送る…"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, tr("退出", "Quit", "終了"), true, None::<&str>)?;
    Menu::with_items(app, &[&open, &lock, &check, &feedback, &quit])
}

/// macOS top menu bar (100Pass / File / Edit / View / Window / Help), worded in the interface
/// language. Tauri's built-in default menu is English only.
#[cfg(target_os = "macos")]
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let name = app.package_info().name.clone();
    let line = brand_line();
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(app.package_info().version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        ..Default::default()
    };
    let sep = || PredefinedMenuItem::separator(app);
    let app_sub = Submenu::with_items(
        app,
        &name,
        true,
        &[
            &PredefinedMenuItem::about(app, Some(&trf("关于 {n}", "About {n}", "{n} について", &[("n", line)])), Some(about))?,
            &MenuItem::with_id(app, MENU_CHECK_UPDATE, tr("检查更新…", "Check for Updates…", "アップデートを確認…"), true, None::<&str>)?,
            &MenuItem::with_id(app, MENU_FEEDBACK, tr("反馈问题…", "Send Feedback…", "フィードバックを送る…"), true, None::<&str>)?,
            &sep()?,
            &PredefinedMenuItem::services(app, Some(tr("服务", "Services", "サービス")))?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some(&trf("隐藏 {n}", "Hide {n}", "{n} を非表示", &[("n", line)])))?,
            &PredefinedMenuItem::hide_others(app, Some(tr("隐藏其他", "Hide Others", "ほかを非表示")))?,
            &PredefinedMenuItem::show_all(app, Some(tr("全部显示", "Show All", "すべてを表示")))?,
            &sep()?,
            &PredefinedMenuItem::quit(app, Some(&trf("退出 {n}", "Quit {n}", "{n} を終了", &[("n", line)])))?,
        ],
    )?;
    let close = || PredefinedMenuItem::close_window(app, Some(tr("关闭窗口", "Close Window", "ウインドウを閉じる")));
    let file = Submenu::with_items(app, tr("文件", "File", "ファイル"), true, &[&close()?])?;
    let edit = Submenu::with_items(
        app,
        tr("编辑", "Edit", "編集"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(tr("撤销", "Undo", "取り消す")))?,
            &PredefinedMenuItem::redo(app, Some(tr("重做", "Redo", "やり直す")))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, Some(tr("剪切", "Cut", "カット")))?,
            &PredefinedMenuItem::copy(app, Some(tr("拷贝", "Copy", "コピー")))?,
            &PredefinedMenuItem::paste(app, Some(tr("粘贴", "Paste", "ペースト")))?,
            &PredefinedMenuItem::select_all(app, Some(tr("全选", "Select All", "すべてを選択")))?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        tr("显示", "View", "表示"),
        true,
        &[&PredefinedMenuItem::fullscreen(app, Some(tr("进入全屏幕", "Enter Full Screen", "フルスクリーンにする")))?],
    )?;
    let window = Submenu::with_items(
        app,
        tr("窗口", "Window", "ウインドウ"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(tr("最小化", "Minimize", "しまう")))?,
            &PredefinedMenuItem::maximize(app, Some(tr("缩放", "Zoom", "拡大/縮小")))?,
            &sep()?,
            &close()?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        tr("帮助", "Help", "ヘルプ"),
        true,
        &[&MenuItem::with_id(app, MENU_FEEDBACK, tr("反馈问题…", "Send Feedback…", "フィードバックを送る…"), true, None::<&str>)?],
    )?;
    let _ = window.set_as_windows_menu_for_nsapp();
    let _ = help.set_as_help_menu_for_nsapp();
    Menu::with_items(app, &[&app_sub, &file, &edit, &view, &window, &help])
}

/// Set (or rebuild, after a language change) the macOS top menu bar.
fn refresh_app_menu(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Ok(menu) = app_menu(app) {
        let _ = app.set_menu(menu);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Rebuild the tray menu after the interface language changes.
fn refresh_tray_menu(app: &AppHandle) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("main-tray"), tray_menu(app)) {
        let _ = tray.set_menu(Some(menu));
        let _ = tray.set_tooltip(Some(brand_line()));
    }
}

/// Product name for one-line titles (tray tooltip, app menu): "100Pass 百密" in Chinese, else "100Pass".
fn brand_line() -> &'static str {
    use vault_core::i18n::tr;
    tr("100Pass 百密", "100Pass", "100Pass")
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app)?;
    let builder = TrayIconBuilder::with_id("main-tray")
        .tooltip(brand_line())
        .menu(&menu)
        // macOS convention: a click opens the menu. Elsewhere a left click opens the window.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        // Tauri hands this handler every menu event of the app, so it also serves the macOS top
        // menu's 100Pass → 检查更新… (same ID).
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_OPEN => show_main_window(app),
            MENU_LOCK => lock_vault(app, false),
            MENU_CHECK_UPDATE => menu_check_update(app),
            MENU_FEEDBACK => menu_feedback(app),
            MENU_QUIT => {
                lock_vault(app, true);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main_window(tray.app_handle());
            }
        });
    // macOS uses a monochrome padlock template so it adapts to light and dark menu bars.
    // Windows keeps the coloured app icon.
    let icon = if cfg!(target_os = "macos") {
        tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?
    } else {
        app.default_window_icon().cloned().ok_or(tauri::Error::WindowNotFound)?
    };
    builder.icon(icon).icon_as_template(cfg!(target_os = "macos")).build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Must be registered first: a second launch hands over to the running instance.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main_window(app)))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Hide instead of quitting: the vault stays unlocked until the auto-lock rules fire.
                api.prevent_close();
                let app = window.app_handle();
                let lock_on_close = app.state::<Shared>().lock().unwrap().settings.lock_on_close;
                if lock_on_close {
                    lock_vault(app, false);
                }
                let _ = window.hide();
                // Something (a system dialog, the WebView) can turn the app back into a regular
                // Dock app while it runs; closing the window puts the saved choice back.
                let dock = app.state::<Shared>().lock().unwrap().settings.show_dock_icon;
                apply_dock_icon(app, dock);
            }
        })
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let vault = Vault::open(dir.join("vault.db"))?;
            let settings_path = settings::Settings::path_in(&dir);
            let settings = settings::Settings::load(&settings_path);
            vault_core::i18n::set_lang(settings::resolve_language(&settings.language));
            apply_dock_icon(app.handle(), settings.show_dock_icon);
            app.manage::<Shared>(Mutex::new(AppState::new(vault, settings, settings_path)));
            biometric::refresh_capable();
            spawn_auto_lock(app.handle().clone());
            bridge::spawn(app.handle().clone());
            std::thread::spawn(bridge::refresh_installed_manifests);
            setup_tray(app.handle())?;
            refresh_app_menu(app.handle());
            let tray_on = app.state::<Shared>().lock().unwrap().settings.show_tray_icon;
            apply_tray_icon(app.handle(), tray_on);
            update::spawn(app.handle().clone());
            // Started by the system at login: stay in the menu bar / notification area.
            if std::env::args().any(|a| a == AUTOSTART_ARG) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ui_language,
            site_icon,
            status,
            create_account,
            unlock,
            biometric_unlock,
            lock,
            get_settings,
            set_settings,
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
            rename_tag,
            delete_tag,
            item_totp,
            generate_password,
            generate_passphrase,
            password_strength,
            run_audit,
            copy_field,
            copy_text,
            import_preview,
            import_commit,
            export_backup,
            restore_backup,
            change_master_password,
            reveal_account_key,
            save_text_file,
            install_browser_integration,
            cli_installed,
            install_cli,
            autostart_enabled,
            get_update,
            check_update,
            set_autostart,
        ])
        .build(tauri::generate_context!())
        .expect("error while building 100pass");
    app.run(|app, event| match event {
        // macOS sets the regular (Dock icon) policy when launching finishes, after setup ran:
        // apply the saved choice again now, or "在程序坞中显示图标" off would still show the icon.
        #[cfg(target_os = "macos")]
        RunEvent::Ready => {
            let dock = app.state::<Shared>().lock().unwrap().settings.show_dock_icon;
            apply_dock_icon(app, dock);
        }
        // Dock icon clicked while no window is visible.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main_window(app),
        // Quit (⌘Q, menu, tray): never leave the vault unlocked after the process ends.
        RunEvent::Exit => lock_vault(app, true),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unlocked_state(dir: &std::path::Path) -> AppState {
        let mut vault = Vault::open(dir.join("v.db")).unwrap();
        vault.create_account("a@b.c", "correct horse", KdfParams { m_kib: 64, t: 1, p: 1 }).unwrap();
        AppState::new(vault, settings::Settings::default(), settings::Settings::path_in(dir))
    }

    #[test]
    fn lock_keeps_quick_key_when_enabled() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = unlocked_state(dir.path());
        s.lock_now(true);
        assert!(!s.vault.is_unlocked());
        assert!(s.quick_key.is_some());
        // Locking again while locked keeps the key it already has.
        s.lock_now(true);
        assert!(s.quick_key.is_some());
        s.vault.unlock_with_key(s.quick_key.clone().unwrap()).unwrap();
        assert!(s.vault.is_unlocked());
    }

    #[test]
    fn disabling_setting_clears_quick_key() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = unlocked_state(dir.path());
        s.lock_now(true);
        assert!(s.quick_key.is_some());
        s.apply_settings(settings::Settings { biometric_unlock: false, ..settings::Settings::default() });
        assert!(s.quick_key.is_none(), "turning the switch off forgets the kept key at once");
        let dir2 = tempfile::tempdir().unwrap();
        let mut s = unlocked_state(dir2.path());
        s.apply_settings(settings::Settings { biometric_unlock: false, ..settings::Settings::default() });
        s.lock_now(true);
        assert!(s.quick_key.is_none(), "switch off: locking keeps nothing");
    }

    #[test]
    fn quick_key_only_after_successful_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = unlocked_state(dir.path());
        s.lock_now(false);
        assert!(s.quick_key.is_none(), "a lock that must not keep the key (quit) drops it");
        s.lock_now(true);
        assert!(s.quick_key.is_none(), "nothing to keep while locked without a key");
    }
}
