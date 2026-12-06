//! `100pass`: read items from the running 100Pass desktop app in a terminal or script
//! (and from AI coding agents). Holds no keys: every request goes to the desktop app over
//! its user-only local socket, and the app asks the user before allowing access.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, IsTerminal, Write};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use interprocess::local_socket::{GenericFilePath, GenericNamespaced, Stream, prelude::*};
use serde_json::{Value, json};
use vault_core::i18n::{Lang, lang, tr, trf};
use vault_core::ipc::{IpcName, ipc_name};

const SCHEME: &str = "100pass://";

const HELP_ZH: &str = "\
100pass —— 在终端里读取 100Pass 的条目（需要桌面 App 在运行并已解锁）

用法:
  100pass list [--kind 类型] [--tag 标签] [--query 关键词] [--json]
                                  列出条目（不含密码）。类型: login note card identity
  100pass search <关键词> [--json]  按标题、用户名、网址搜索
  100pass get <条目> [--field 字段] [--reveal] [--json]
                                  查看条目。<条目> 可以是 ID、标题、网址或标题的一部分
                                  --field 只输出一个字段的原始值（适合脚本和 AI）
                                  --reveal 显示密码等隐藏字段
  100pass read 100pass://<条目>/<字段>
                                  读取一个字段，例: 100pass read 100pass://github.com/password
  100pass totp <条目>             输出当前一次性验证码
  100pass run [--no-mask] -- <命令> [参数...]
                                  运行命令；值为 100pass://条目/字段 的环境变量会换成真实值，
                                  命令输出里出现的这些值会被替换成 <concealed by 100Pass>
  100pass generate [--length N]   生成随机密码
  100pass status                  查看 App 是否运行、是否解锁、是否已允许命令行访问

字段: username password totp notes url title id，以及条目里的自定义字段名
      （银行卡: cardholder number expiry cvv pin；身份: full_name id_number phone email address）

第一次读取时，100Pass 会弹窗请你确认；允许后 10 分钟内持续使用不再询问，锁定后需要重新允许。
";

const HELP_EN: &str = "\
100pass — read items from 100Pass in the terminal (the desktop app must be running and unlocked)

Usage:
  100pass list [--kind TYPE] [--tag TAG] [--query KEYWORD] [--json]
                                  List items (passwords not included). TYPE: login note card identity
  100pass search <keyword> [--json]  Search by title, username or URL
  100pass get <item> [--field FIELD] [--reveal] [--json]
                                  Show an item. <item> can be an ID, a title, a URL, or part of a title
                                  --field prints only the raw value of one field (good for scripts and AI)
                                  --reveal shows hidden fields such as the password
  100pass read 100pass://<item>/<field>
                                  Read one field, e.g. 100pass read 100pass://github.com/password
  100pass totp <item>             Print the current one-time code
  100pass run [--no-mask] -- <command> [args...]
                                  Run a command. Environment variables whose value is 100pass://item/field
                                  are replaced with the real value, and those values in the command's
                                  output are replaced with <concealed by 100Pass>
  100pass generate [--length N]   Generate a random password
  100pass status                  Check whether the app is running, unlocked, and allows command-line access

Fields: username password totp notes url title id, plus custom field names in the item
      (card: cardholder number expiry cvv pin; identity: full_name id_number phone email address)

The first time you read, 100Pass asks you to confirm in a dialog. After you allow it, access continues
for 10 minutes without asking; after the vault locks, you need to allow access again.
";

const HELP_JA: &str = "\
100pass —— ターミナルから 100Pass のアイテムを読み取ります（デスクトップアプリが起動していて、ロックが解除されている必要があります）

使い方:
  100pass list [--kind 種類] [--tag タグ] [--query キーワード] [--json]
                                  アイテムを一覧表示します（パスワードは含みません）。種類：login note card identity
  100pass search <キーワード> [--json]  タイトル、ユーザー名、URL で検索します
  100pass get <アイテム> [--field フィールド] [--reveal] [--json]
                                  アイテムを表示します。<アイテム> は ID、タイトル、URL、またはタイトルの一部を指定できます
                                  --field は 1 つのフィールドの生の値だけを出力します（スクリプトや AI 向け）
                                  --reveal はパスワードなどの非表示フィールドを表示します
  100pass read 100pass://<アイテム>/<フィールド>
                                  フィールドを 1 つ読み取ります。例：100pass read 100pass://github.com/password
  100pass totp <アイテム>         現在のワンタイムパスワードを出力します
  100pass run [--no-mask] -- <コマンド> [引数...]
                                  コマンドを実行します。値が 100pass://アイテム/フィールド の環境変数は実際の値に置き換えられ、
                                  コマンドの出力に現れたそれらの値は <concealed by 100Pass> に置き換えられます
  100pass generate [--length N]   ランダムなパスワードを生成します
  100pass status                  アプリが起動しているか、ロックが解除されているか、コマンドラインアクセスが許可されているかを確認します

フィールド: username password totp notes url title id、およびアイテム内のカスタムフィールド名
      （カード: cardholder number expiry cvv pin；個人情報: full_name id_number phone email address）

初めて読み取るときは、100Pass が確認のダイアログを表示します。許可すると 10 分間は再度尋ねられず、ロックした後はもう一度許可が必要です。
";

fn help_text() -> &'static str {
    tr(HELP_ZH, HELP_EN, HELP_JA)
}

/// Pick the language once at startup: LC_ALL / LANG when set (terminals and AI agents set them),
/// otherwise the system locale.
fn init_language() {
    let env_tag = ["LC_ALL", "LANG"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()));
    let tag = env_tag.or_else(sys_locale::get_locale).unwrap_or_default();
    vault_core::i18n::set_lang(Lang::from_tag(&tag));
}

fn main() -> ExitCode {
    init_language();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(args) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("100pass: {e}");
            ExitCode::from(1)
        }
    }
}

// ---------- talking to the desktop app ----------

struct App {
    conn: BufReader<Stream>,
    client: String,
}

fn connect_once() -> io::Result<BufReader<Stream>> {
    let stream = match ipc_name() {
        IpcName::Path(p) => Stream::connect(p.to_fs_name::<GenericFilePath>()?)?,
        IpcName::Pipe(n) => Stream::connect(n.to_ns_name::<GenericNamespaced>()?)?,
    };
    Ok(BufReader::new(stream))
}

fn launch_app() {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").args(["-g", "-b", vault_core::ipc::APP_ID]).spawn();
    #[cfg(windows)]
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())) {
        let _ = std::process::Command::new(dir.join("100pass.exe")).spawn();
    }
}

/// Describe who is calling, for the permission dialog ("zsh · iTerm.app").
fn client_name() -> String {
    let mut parts = vec![];
    #[cfg(unix)]
    {
        let ppid = std::os::unix::process::parent_id();
        if let Ok(out) = std::process::Command::new("ps").args(["-o", "comm=", "-p", &ppid.to_string()]).output() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if let Some(base) = name.rsplit('/').next().filter(|s| !s.is_empty()) {
                parts.push(base.trim_start_matches('-').to_string());
            }
        }
    }
    if std::env::var_os("CLAUDECODE").is_some() {
        parts.push("Claude Code".into());
    }
    if let Ok(t) = std::env::var("TERM_PROGRAM") {
        parts.push(t);
    }
    if parts.is_empty() { tr("命令行", "Command line", "コマンドライン").into() } else { parts.join(" · ") }
}

impl App {
    fn connect(start_if_needed: bool) -> Result<App, String> {
        let client = client_name();
        match connect_once() {
            Ok(conn) => return Ok(App { conn, client }),
            Err(_) if !start_if_needed => {
                return Err(tr("100Pass 桌面 App 没有运行", "The 100Pass desktop app is not running", "100Pass デスクトップアプリが起動していません").into());
            }
            Err(_) => {}
        }
        eprintln!("{}", tr("100Pass 没有运行，正在启动…", "100Pass is not running, starting it…", "100Pass が起動していないため、起動しています…"));
        launch_app();
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(500));
            if let Ok(conn) = connect_once() {
                return Ok(App { conn, client });
            }
        }
        Err(tr(
            "无法连接 100Pass 桌面 App，请先打开它",
            "Could not connect to the 100Pass desktop app. Please open it first.",
            "100Pass デスクトップアプリに接続できません。先にアプリを開いてください。",
        )
        .into())
    }

    fn call_raw(&mut self, req: Value) -> Result<Value, String> {
        // Normal replies are instant; a request may wait while the user answers the
        // permission dialog, so allow a few minutes before giving up.
        let limit = if req["cmd"] == "status" || req["cmd"] == "show" { 10 } else { 300 };
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = done.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(limit));
            if !flag.load(std::sync::atomic::Ordering::SeqCst) {
                eprintln!(
                    "100pass: {}",
                    tr(
                        "100Pass 没有响应（可能有系统弹窗在等你处理，比如钥匙串授权）",
                        "100Pass is not responding (a system dialog may be waiting for you, such as a Keychain prompt)",
                        "100Pass が応答しません（システムのダイアログ（キーチェーンの許可など）があなたの操作を待っている可能性があります）",
                    )
                );
                std::process::exit(1);
            }
        });
        let r = self.call_once(req);
        done.store(true, std::sync::atomic::Ordering::SeqCst);
        r
    }

    fn call_once(&mut self, mut req: Value) -> Result<Value, String> {
        req["origin"] = json!("cli");
        req["client"] = json!(self.client);
        let mut line = req.to_string();
        line.push('\n');
        let io_err = |e: io::Error| trf(
            "与 100Pass 通信失败：{e}",
            "Failed to communicate with 100Pass: {e}",
            "100Pass との通信に失敗しました：{e}",
            &[("e", &e.to_string())],
        );
        self.conn.get_mut().write_all(line.as_bytes()).map_err(io_err)?;
        let mut resp = String::new();
        if self.conn.read_line(&mut resp).map_err(io_err)? == 0 {
            return Err(tr("100Pass 断开了连接", "100Pass closed the connection", "100Pass との接続が切断されました").into());
        }
        serde_json::from_str(&resp).map_err(|e| {
            trf(
                "100Pass 回复无法解析：{e}",
                "Could not parse the reply from 100Pass: {e}",
                "100Pass からの応答を解析できません：{e}",
                &[("e", &e.to_string())],
            )
        })
    }

    /// Send a request; if the vault is locked, bring the app forward and wait for the user to unlock.
    fn call(&mut self, req: Value) -> Result<Value, String> {
        let mut waited = false;
        loop {
            let resp = self.call_raw(req.clone())?;
            if resp["ok"].as_bool() == Some(true) {
                return Ok(resp);
            }
            let err = resp["error"].as_str().unwrap_or(tr("未知错误", "Unknown error", "不明なエラー")).to_string();
            match err.as_str() {
                "locked" if !waited => {
                    waited = true;
                    eprintln!(
                        "{}",
                        tr(
                            "100Pass 已锁定，请在 App 里解锁（最多等 2 分钟）…",
                            "100Pass is locked. Please unlock it in the app (waiting up to 2 minutes)…",
                            "100Pass はロックされています。アプリでロックを解除してください（最大 2 分間待機します）…",
                        )
                    );
                    let _ = self.call_raw(json!({"cmd": "show"}));
                    let start = Instant::now();
                    loop {
                        std::thread::sleep(Duration::from_millis(800));
                        let st = self.call_raw(json!({"cmd": "status"}))?;
                        if st["unlocked"].as_bool() == Some(true) {
                            break;
                        }
                        if start.elapsed() > Duration::from_secs(120) {
                            return Err(tr("等待解锁超时", "Timed out waiting for unlock", "ロック解除の待機がタイムアウトしました").into());
                        }
                    }
                }
                "locked" => return Err(tr("100Pass 已锁定", "100Pass is locked", "100Pass はロックされています").into()),
                "denied" => {
                    return Err(tr(
                        "你在 100Pass 里拒绝了命令行访问",
                        "You denied command-line access in 100Pass",
                        "100Pass でコマンドラインアクセスを拒否しました",
                    )
                    .into());
                }
                "not_initialized" => {
                    return Err(tr("100Pass 还没有创建账户", "No account has been created in 100Pass yet", "100Pass でアカウントがまだ作成されていません").into());
                }
                _ => return Err(err),
            }
        }
    }

    fn get_item(&mut self, item: &str) -> Result<Value, String> {
        Ok(self.call(json!({"cmd": "get", "item": item}))?["item"].take())
    }
}

// ---------- fields ----------

/// Standard card and identity fields: (name, 中文, English, 日本語).
const STD_FIELDS: [(&str, &str, &str, &str); 10] = [
    ("cardholder", "持卡人", "Cardholder", "名義人"),
    ("number", "卡号", "Card number", "カード番号"),
    ("expiry", "有效期", "Expiry", "有効期限"),
    ("cvv", "安全码", "CVV", "セキュリティコード"),
    ("pin", "密码", "PIN", "PIN"),
    ("full_name", "姓名", "Full name", "氏名"),
    ("id_number", "证件号", "ID number", "証明書番号"),
    ("phone", "电话", "Phone", "電話番号"),
    ("email", "邮箱", "Email", "メールアドレス"),
    ("address", "地址", "Address", "住所"),
];

/// Chinese label of a standard field. Used to match field names typed as input (any language).
fn label(name: &str) -> Option<&'static str> {
    STD_FIELDS.iter().find(|f| f.0 == name).map(|f| f.1)
}

/// Label of a standard field in the current language, for display.
fn field_label(name: &str) -> Option<&'static str> {
    STD_FIELDS.iter().find(|f| f.0 == name).map(|f| tr(f.1, f.2, f.3))
}

/// The value of `field` in an item from `get`; `None` if the item has no such field.
fn field_value(item: &Value, field: &str) -> Option<String> {
    let f = field.trim().to_lowercase();
    let s = |k: &str| item[k].as_str().map(str::to_string);
    let v = match f.as_str() {
        "username" | "user" | "用户名" => s("username"),
        "password" | "pass" | "密码" => s("password"),
        "totp" | "otp" | "code" | "一次性密码" | "验证码" => s("totp"),
        "notes" | "note" | "备注" => s("notes"),
        "title" | "name" | "标题" => s("title"),
        "id" => s("id"),
        "url" | "website" | "网址" => item["urls"].as_array().and_then(|a| a.first()).and_then(|u| u.as_str()).map(str::to_string),
        "urls" => item["urls"].as_array().map(|a| a.iter().filter_map(|u| u.as_str()).collect::<Vec<_>>().join("\n")),
        _ => None,
    };
    if v.is_some() {
        return v.filter(|x| !x.is_empty());
    }
    item["fields"].as_array()?.iter().find_map(|x| {
        let name = x["name"].as_str()?;
        (name.to_lowercase() == f || label(name).is_some_and(|l| l == field.trim())).then(|| x["value"].as_str().unwrap_or("").to_string())
    })
}

/// Split `100pass://<item>/<field>`; the item may itself contain `/` (a URL), the field may not.
fn parse_ref(r: &str) -> Result<(String, String), String> {
    let usage = || trf(
        "引用格式是 {scheme}<条目>/<字段>：{r}",
        "Reference format is {scheme}<item>/<field>: {r}",
        "参照の形式は {scheme}<アイテム>/<フィールド> です：{r}",
        &[("scheme", SCHEME), ("r", r)],
    );
    let rest = r.strip_prefix(SCHEME).ok_or_else(|| {
        trf(
            "引用要以 {scheme} 开头：{r}",
            "A reference must start with {scheme}: {r}",
            "参照は {scheme} で始まる必要があります：{r}",
            &[("scheme", SCHEME), ("r", r)],
        )
    })?;
    let (item, field) = rest.rsplit_once('/').ok_or_else(usage)?;
    if item.is_empty() || field.is_empty() {
        return Err(usage());
    }
    Ok((item.to_string(), field.to_string()))
}

// ---------- commands ----------

struct Opts {
    positional: Vec<String>,
    flags: HashMap<String, String>,
    rest: Vec<String>,
}

fn parse_opts(args: &[String], with_value: &[&str]) -> Result<Opts, String> {
    let mut o = Opts { positional: vec![], flags: HashMap::new(), rest: vec![] };
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            o.rest = args[i + 1..].to_vec();
            break;
        }
        if let Some(name) = a.strip_prefix("--") {
            let (name, inline) = match name.split_once('=') {
                Some((n, v)) => (n.to_string(), Some(v.to_string())),
                None => (name.to_string(), None),
            };
            if with_value.contains(&name.as_str()) {
                let v = match inline {
                    Some(v) => v,
                    None => {
                        i += 1;
                        args.get(i).cloned().ok_or_else(|| {
                            trf(
                                "--{name} 需要一个值",
                                "--{name} needs a value",
                                "--{name} には値が必要です",
                                &[("name", name.as_str())],
                            )
                        })?
                    }
                };
                o.flags.insert(name, v);
            } else {
                o.flags.insert(name, "true".into());
            }
        } else if a == "-q" || a == "-l" || a == "-f" {
            let name = match a.as_str() { "-q" => "query", "-l" => "length", _ => "field" };
            i += 1;
            o.flags.insert(
                name.into(),
                args.get(i).cloned().ok_or_else(|| {
                    trf("{flag} 需要一个值", "{flag} needs a value", "{flag} には値が必要です", &[("flag", a.as_str())])
                })?,
            );
        } else {
            o.positional.push(a.clone());
        }
        i += 1;
    }
    Ok(o)
}

fn print_json(v: &Value) {
    println!("{}", serde_json::to_string_pretty(v).unwrap());
}

fn run(args: Vec<String>) -> Result<ExitCode, String> {
    let Some(cmd) = args.first().cloned() else {
        print!("{}", help_text());
        return Ok(ExitCode::SUCCESS);
    };
    let rest = &args[1..];
    match cmd.as_str() {
        "help" | "-h" | "--help" => {
            print!("{}", help_text());
            Ok(ExitCode::SUCCESS)
        }
        "version" | "-V" | "--version" => {
            println!("100pass {}", env!("CARGO_PKG_VERSION"));
            Ok(ExitCode::SUCCESS)
        }
        "status" => {
            let o = parse_opts(rest, &[])?;
            let st = match App::connect(false) {
                Ok(mut app) => app.call_raw(json!({"cmd": "status"}))?,
                Err(_) => json!({"ok": true, "running": false}),
            };
            let running = st.get("running").and_then(Value::as_bool).unwrap_or(true);
            if o.flags.contains_key("json") {
                print_json(&json!({
                    "running": running,
                    "initialized": st["initialized"].as_bool().unwrap_or(false),
                    "unlocked": st["unlocked"].as_bool().unwrap_or(false),
                    "authorized": st["authorized"].as_bool().unwrap_or(false),
                }));
            } else if !running {
                println!("{}", tr("100Pass 桌面 App 没有运行", "The 100Pass desktop app is not running", "100Pass デスクトップアプリが起動していません"));
            } else {
                let yes = |k: &str| {
                    if st[k].as_bool() == Some(true) {
                        tr("是", "Yes", "はい")
                    } else {
                        tr("否", "No", "いいえ")
                    }
                };
                println!(
                    "{}",
                    trf(
                        "运行中: 是\n已解锁: {unlocked}\n已允许命令行访问: {authorized}",
                        "Running: Yes\nUnlocked: {unlocked}\nCommand-line access allowed: {authorized}",
                        "実行中：はい\nロック解除：{unlocked}\nコマンドラインアクセスの許可：{authorized}",
                        &[("unlocked", yes("unlocked")), ("authorized", yes("authorized"))],
                    )
                );
            }
            Ok(ExitCode::SUCCESS)
        }
        "generate" => {
            let o = parse_opts(rest, &["length"])?;
            let length = o
                .flags
                .get("length")
                .map(|l| l.parse::<usize>().map_err(|_| tr("--length 要是数字", "--length must be a number", "--length は数値で指定してください")))
                .transpose()?;
            let mut app = App::connect(true)?;
            let r = app.call(json!({"cmd": "generate", "length": length}))?;
            println!("{}", r["password"].as_str().unwrap_or(""));
            Ok(ExitCode::SUCCESS)
        }
        "list" | "ls" | "search" => {
            let o = parse_opts(rest, &["kind", "tag", "query"])?;
            let mut query = o.flags.get("query").cloned().unwrap_or_default();
            if cmd == "search" {
                if o.positional.is_empty() {
                    return Err(tr("用法: 100pass search <关键词>", "Usage: 100pass search <keyword>", "使い方：100pass search <キーワード>").into());
                }
                query = o.positional.join(" ");
            }
            let kind = o.flags.get("kind").cloned();
            if let Some(k) = &kind
                && !["login", "note", "card", "identity"].contains(&k.as_str())
            {
                return Err(trf(
                    "不认识的类型 {kind}，可选 login note card identity",
                    "Unknown type {kind}. Choose from: login note card identity",
                    "不明な種類 {kind} です。指定できるのは login note card identity です",
                    &[("kind", k.as_str())],
                ));
            }
            let mut app = App::connect(true)?;
            let r = app.call(json!({"cmd": "list", "query": query, "kind": kind, "tag": o.flags.get("tag")}))?;
            let items = r["items"].as_array().cloned().unwrap_or_default();
            if o.flags.contains_key("json") {
                print_json(&Value::Array(items));
            } else {
                for i in &items {
                    let sub = i["subtitle"].as_str().filter(|s| !s.is_empty()).or(i["url"].as_str()).unwrap_or("");
                    println!("{}  {:<8}  {}  {}", i["id"].as_str().unwrap_or(""), i["kind"].as_str().unwrap_or(""), i["title"].as_str().unwrap_or(""), sub);
                }
                if items.is_empty() {
                    eprintln!("{}", tr("没有条目", "No items", "アイテムはありません"));
                }
            }
            Ok(ExitCode::SUCCESS)
        }
        "get" | "item" => {
            let o = parse_opts(rest, &["field"])?;
            let name = o.positional.join(" ");
            if name.trim().is_empty() {
                return Err(tr(
                    "用法: 100pass get <条目> [--field 字段]",
                    "Usage: 100pass get <item> [--field FIELD]",
                    "使い方：100pass get <アイテム> [--field フィールド]",
                )
                .into());
            }
            let mut app = App::connect(true)?;
            let item = app.get_item(&name)?;
            if let Some(field) = o.flags.get("field") {
                let v = field_value(&item, field).ok_or_else(|| no_field(&item, field))?;
                println!("{v}");
                return Ok(ExitCode::SUCCESS);
            }
            let reveal = o.flags.contains_key("reveal");
            show_item(item, reveal, o.flags.contains_key("json"));
            Ok(ExitCode::SUCCESS)
        }
        "read" => {
            let o = parse_opts(rest, &[])?;
            let r = o.positional.first().ok_or(tr(
                "用法: 100pass read 100pass://<条目>/<字段>",
                "Usage: 100pass read 100pass://<item>/<field>",
                "使い方：100pass read 100pass://<アイテム>/<フィールド>",
            ))?;
            let (item, field) = parse_ref(r)?;
            let mut app = App::connect(true)?;
            let it = app.get_item(&item)?;
            let v = field_value(&it, &field).ok_or_else(|| no_field(&it, &field))?;
            if io::stdout().is_terminal() { println!("{v}") } else { print!("{v}") }
            Ok(ExitCode::SUCCESS)
        }
        "totp" | "otp" => {
            let o = parse_opts(rest, &[])?;
            let name = o.positional.join(" ");
            if name.trim().is_empty() {
                return Err(tr("用法: 100pass totp <条目>", "Usage: 100pass totp <item>", "使い方：100pass totp <アイテム>").into());
            }
            let mut app = App::connect(true)?;
            let it = app.get_item(&name)?;
            let code = it["totp"].as_str().ok_or_else(|| {
                trf(
                    "条目「{title}」没有设置一次性密码",
                    "Item \"{title}\" has no one-time code set",
                    "アイテム「{title}」にワンタイムパスワードが設定されていません",
                    &[("title", it["title"].as_str().unwrap_or(""))],
                )
            })?;
            println!("{code}");
            Ok(ExitCode::SUCCESS)
        }
        "run" => run_command(rest),
        other => Err(trf(
            "不认识的命令 {cmd}，运行 100pass help 查看用法",
            "Unknown command {cmd}. Run 100pass help for usage",
            "不明なコマンド {cmd} です。100pass help で使い方を確認してください",
            &[("cmd", other)],
        )),
    }
}

/// Error for an item that has no field `field`.
fn no_field(item: &Value, field: &str) -> String {
    trf(
        "条目「{title}」没有字段 {field}",
        "Item \"{title}\" has no field {field}",
        "アイテム「{title}」にフィールド {field} がありません",
        &[("title", item["title"].as_str().unwrap_or("")), ("field", field)],
    )
}

fn show_item(mut item: Value, reveal: bool, as_json: bool) {
    const HIDDEN: &str = "********";
    if !reveal {
        if item["password"].as_str().is_some_and(|p| !p.is_empty()) {
            item["password"] = json!(HIDDEN);
        }
        if let Some(fields) = item["fields"].as_array_mut() {
            for f in fields {
                if f["secret"].as_bool() == Some(true) && f["value"].as_str().is_some_and(|v| !v.is_empty()) {
                    f["value"] = json!(HIDDEN);
                }
            }
        }
    }
    if as_json {
        print_json(&item);
        return;
    }
    let s = |k: &str| item[k].as_str().unwrap_or("").to_string();
    // Label column width: CJK labels are short; English and Japanese labels need more room.
    let w = if lang() == Lang::Zh { 8 } else { 14 };
    let line = |label: &str, v: &str| {
        if !v.is_empty() {
            println!("{label:<w$}{v}");
        }
    };
    line(tr("标题", "Title", "タイトル"), &s("title"));
    line("ID", &s("id"));
    line(tr("类型", "Type", "種類"), &s("kind"));
    line(tr("用户名", "Username", "ユーザー名"), &s("username"));
    line(tr("密码", "Password", "パスワード"), &s("password"));
    if let Some(urls) = item["urls"].as_array() {
        for u in urls.iter().filter_map(Value::as_str) {
            line("URL", u);
        }
    }
    line(tr("验证码", "One-time code", "ワンタイムパスワード"), &s("totp"));
    if let Some(fields) = item["fields"].as_array() {
        for f in fields {
            let name = f["name"].as_str().unwrap_or("");
            line(field_label(name).unwrap_or(name), f["value"].as_str().unwrap_or(""));
        }
    }
    if let Some(tags) = item["tags"].as_array().filter(|t| !t.is_empty()) {
        line(tr("标签", "Tags", "タグ"), &tags.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "));
    }
    let notes = s("notes");
    if !notes.is_empty() {
        println!("{}\n{notes}", tr("备注", "Notes", "メモ"));
    }
    if !reveal && item["password"].as_str() == Some(HIDDEN) {
        eprintln!(
            "\n{}",
            tr(
                "（密码已隐藏：加 --reveal 显示，或用 --field password 只输出密码）",
                "(Password hidden: add --reveal to show it, or use --field password to print only the password)",
                "（パスワードは非表示です：--reveal を付けると表示、--field password でパスワードだけを出力できます）",
            )
        );
    }
}

/// `100pass run -- cmd args`: resolve `100pass://` references in the environment, then run.
fn run_command(args: &[String]) -> Result<ExitCode, String> {
    let o = parse_opts(args, &[])?;
    let mut cmdline = o.rest.clone();
    if cmdline.is_empty() {
        cmdline = o.positional.clone();
    }
    let Some((program, cmd_args)) = cmdline.split_first() else {
        return Err(tr(
            "用法: 100pass run -- <命令> [参数...]",
            "Usage: 100pass run -- <command> [args...]",
            "使い方：100pass run -- <コマンド> [引数...]",
        )
        .into());
    };
    let refs: Vec<(String, String)> =
        std::env::vars().filter(|(_, v)| v.starts_with(SCHEME)).collect();
    let mut secrets: Vec<String> = vec![];
    let mut env: Vec<(String, String)> = vec![];
    if !refs.is_empty() {
        let mut app = App::connect(true)?;
        let mut cache: HashMap<String, Value> = HashMap::new();
        for (key, r) in refs {
            let env_err = |e: String| trf("环境变量 {key}：{e}", "Environment variable {key}: {e}", "環境変数 {key}：{e}", &[("key", key.as_str()), ("e", e.as_str())]);
            let (item, field) = parse_ref(&r).map_err(env_err)?;
            if !cache.contains_key(&item) {
                let it = app.get_item(&item).map_err(env_err)?;
                cache.insert(item.clone(), it);
            }
            let v = field_value(&cache[&item], &field).ok_or_else(|| {
                trf(
                    "环境变量 {key}：条目「{item}」没有字段 {field}",
                    "Environment variable {key}: item \"{item}\" has no field {field}",
                    "環境変数 {key}：アイテム「{item}」にフィールド {field} がありません",
                    &[("key", key.as_str()), ("item", item.as_str()), ("field", field.as_str())],
                )
            })?;
            if v.len() >= 3 {
                secrets.push(v.clone());
            }
            env.push((key, v));
        }
    }
    let cannot_run = |e: io::Error| trf("无法运行 {program}：{e}", "Cannot run {program}: {e}", "{program} を実行できません：{e}", &[("program", program.as_str()), ("e", &e.to_string())]);
    let mut command = std::process::Command::new(program);
    command.args(cmd_args).envs(env);
    if o.flags.contains_key("no-mask") || secrets.is_empty() {
        let status = command.status().map_err(cannot_run)?;
        return Ok(exit_code(status));
    }
    // Mask secrets that the command prints, so they don't end up in logs or an AI's context.
    command.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(cannot_run)?;
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let s1 = secrets.clone();
    let t1 = std::thread::spawn(move || pump(out, io::stdout(), &s1));
    let t2 = std::thread::spawn(move || pump(err, io::stderr(), &secrets));
    let status = child.wait().map_err(|e| e.to_string())?;
    let _ = t1.join();
    let _ = t2.join();
    Ok(exit_code(status))
}

/// Copy lines from the child to our output, replacing secrets.
fn pump(from: impl io::Read, mut to: impl Write, secrets: &[String]) {
    let mut r = BufReader::new(from);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let mut line = String::from_utf8_lossy(&buf).into_owned();
                for s in secrets {
                    line = line.replace(s.as_str(), "<concealed by 100Pass>");
                }
                let _ = to.write_all(line.as_bytes());
                let _ = to.flush();
            }
        }
    }
}

fn exit_code(status: std::process::ExitStatus) -> ExitCode {
    ExitCode::from(status.code().unwrap_or(1).clamp(0, 255) as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item() -> Value {
        json!({
            "id": "abc", "title": "招商银行", "username": "u", "password": "pw", "totp": null,
            "urls": ["https://a.com", "https://b.com"], "notes": "",
            "fields": [{"name": "number", "value": "6228", "secret": true}, {"name": "API Key", "value": "k1", "secret": true}]
        })
    }

    #[test]
    fn reads_fields_by_name_alias_and_label() {
        let it = item();
        assert_eq!(field_value(&it, "password").as_deref(), Some("pw"));
        assert_eq!(field_value(&it, "密码").as_deref(), Some("pw"));
        assert_eq!(field_value(&it, "url").as_deref(), Some("https://a.com"));
        assert_eq!(field_value(&it, "number").as_deref(), Some("6228"));
        assert_eq!(field_value(&it, "卡号").as_deref(), Some("6228"));
        assert_eq!(field_value(&it, "api key").as_deref(), Some("k1"));
        assert_eq!(field_value(&it, "totp"), None);
        assert_eq!(field_value(&it, "notes"), None);
        assert_eq!(field_value(&it, "nope"), None);
    }

    #[test]
    fn parses_references() {
        assert_eq!(parse_ref("100pass://GitHub/password").unwrap(), ("GitHub".into(), "password".into()));
        assert_eq!(
            parse_ref("100pass://https://dash.cloudflare.com/login/username").unwrap(),
            ("https://dash.cloudflare.com/login".into(), "username".into())
        );
        assert!(parse_ref("op://a/b").is_err());
        assert!(parse_ref("100pass://onlyitem").is_err());
        assert!(parse_ref("100pass:///password").is_err());
    }

    #[test]
    fn parses_options() {
        let a: Vec<String> = ["github", "--field", "password", "--json", "-q", "x", "--", "env", "-i"].iter().map(|s| s.to_string()).collect();
        let o = parse_opts(&a, &["field", "query"]).unwrap();
        assert_eq!(o.positional, vec!["github"]);
        assert_eq!(o.flags["field"], "password");
        assert_eq!(o.flags["json"], "true");
        assert_eq!(o.flags["query"], "x");
        assert_eq!(o.rest, vec!["env", "-i"]);
        assert!(parse_opts(&["--field".to_string()], &["field"]).is_err());
    }

    #[test]
    fn help_texts_list_the_same_commands() {
        let cmds = |h: &str| h.lines().filter(|l| l.starts_with("  100pass ")).count();
        assert_eq!(cmds(HELP_ZH), 8);
        assert_eq!(cmds(HELP_EN), cmds(HELP_ZH));
        assert_eq!(cmds(HELP_JA), cmds(HELP_ZH));
    }

    #[test]
    fn standard_field_labels_are_known() {
        for (name, zh, _, _) in STD_FIELDS {
            assert_eq!(label(name), Some(zh));
        }
        assert_eq!(label("nope"), None);
    }
}
