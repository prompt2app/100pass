//! CSV exports. Columns are matched by header name (aliases in priority order). The source
//! is identified from header signatures; unknown formats fall back to the generic mapping.
//! Columns that are not mapped are kept as custom fields, so nothing is silently dropped.

use std::collections::HashSet;

use csv::StringRecord;

use super::{ParsedImport, Source};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};
use crate::model::{Field, ItemData, ItemKind};
use crate::url::host_of;

// Chinese names are what people type as headers in their own spreadsheets (Excel, WPS, Word tables).
const TITLE: &[&str] = &[
    "name", "title", "account", "item_name", "名称", "网站名称", "标题", "平台", "平台名称", "网站名", "系统", "系统名称",
    "应用", "应用名称", "站点", "站点名称",
];
/// In priority order: when several are filled, the first is the username and the others are kept as fields.
const USER: &[&str] = &[
    "username",
    "login_username",
    "login_name",
    "login",
    "user",
    "user_name",
    "用户名",
    "账号",
    "帐号",
    "账户",
    "帐户",
    "登录名",
    "登录账号",
    "登录帐号",
    "登录用户名",
    "用户",
    "用户账号",
    "email",
    "邮箱",
    "电子邮箱",
    "手机号",
    "手机号码",
    "手机",
];
const PASS: &[&str] = &["password", "login_password", "pass", "pwd", "passwd", "密码", "登录密码", "口令"];
const URL: &[&str] = &[
    "url",
    "login_uri",
    "login_url",
    "website",
    "web_site",
    "uri",
    "urls",
    "matchurl",
    "网址",
    "网站",
    "链接",
    "登录地址",
    "登录网址",
    "网站地址",
    "网页",
    "地址",
    "域名",
];
const TOTP: &[&str] = &["totp", "login_totp", "otpauth", "otp", "one_time_password"];
const NOTES: &[&str] = &["note", "notes", "extra", "comments", "comment", "备注", "说明", "描述", "备注信息", "备忘"];
const FAV: &[&str] = &["favorite", "fav"];
const TAGS: &[&str] = &["tags", "folder", "group", "grouping", "category", "vault", "分类", "分组", "类别", "标签", "文件夹"];
const KIND: &[&str] = &["type"];
const ARCHIVED: &[&str] = &["archived"];
const TRASHED: &[&str] = &["trashed", "deleted"];
const FIELDS: &[&str] = &["fields"];
/// Columns that carry no user data worth keeping.
const IGNORED: &[&str] = &[
    "reprompt",
    "icon",
    "favicon",
    "guid",
    "created",
    "last_modified",
    "last_used",
    "creation_date",
    "timecreated",
    "timelastused",
    "timepasswordchanged",
    // Row numbers in people's own tables.
    "序号",
    "编号",
    "no.",
    "#",
];
const SECRET_HINTS: &[&str] = &[
    "cvv",
    "cvc",
    "cvn",
    "pin",
    "secret",
    "cardnumber",
    "card_number",
    "verification",
];

fn norm(h: &str) -> String {
    let h = h.trim().trim_start_matches('\u{feff}').trim_end_matches([':', '：', '*']).trim();
    // "名  称" / "账 号": Chinese headers padded with spaces to line up.
    if h.chars().any(|c| c > '\u{2e80}') {
        return h.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
    }
    h.to_lowercase().replace([' ', '-'], "_")
}

/// A row naming at least two known columns, one of them a username or password column: the header of a table
/// in a document (Word, Excel, PDF), where the table may start below a caption.
pub(super) fn is_table_header(cells: &[String]) -> bool {
    let n: Vec<String> = cells.iter().map(|c| norm(c)).collect();
    let has = |aliases: &[&str]| n.iter().any(|x| aliases.contains(&x.as_str()));
    let kinds = [TITLE, USER, PASS, URL, NOTES, TOTP].iter().filter(|a| has(a)).count();
    kinds >= 2 && (has(USER) || has(PASS))
}

/// A username or password column: a line of a table filling one of these is a row of its own.
pub(super) fn is_login_column(cell: &str) -> bool {
    let n = norm(cell);
    USER.contains(&n.as_str()) || PASS.contains(&n.as_str())
}

/// The items in the rows under a table header, read like a CSV file with that header. A row repeating the
/// header (a table going on over a page break) is skipped.
pub(super) fn table_items(header: &[String], rows: &[Vec<String>], source: Source) -> Vec<ItemData> {
    let map = Map::new(header.to_vec());
    let same_as_header = |r: &Vec<String>| r.len() == header.len() && r.iter().zip(header).all(|(a, b)| norm(a) == norm(b));
    rows.iter()
        .filter(|r| !same_as_header(r))
        .filter_map(|r| row_item(&map, &StringRecord::from(r.clone()), source))
        .collect()
}

/// Detect the source from header signatures. Order matters: more specific signatures first.
fn detect(h: &[String]) -> Option<Source> {
    let has = |n: &str| h.iter().any(|x| x == n);
    let any = |ns: &[&str]| ns.iter().any(|n| has(n));
    if has("website") && has("title") {
        Some(Source::OnePassword)
    } else if has("grouping") || (has("extra") && has("fav")) {
        Some(Source::LastPass)
    } else if any(&["httprealm", "formactionorigin", "timecreated"]) {
        Some(Source::Firefox)
    } else if any(&["login_uri", "reprompt", "login_username"]) {
        Some(Source::Bitwarden)
    } else if any(&["cardholdername", "full_name", "cardnumber"]) {
        Some(Source::NordPass)
    } else if any(&["otpsecret", "username2", "username3"]) {
        Some(Source::Dashlane)
    } else if (has("group") && has("title")) || (has("account") && has("login_name")) {
        Some(Source::KeePass)
    } else if has("vault") && has("email") && has("type") {
        Some(Source::ProtonPass)
    } else if has("title") && has("otpauth") {
        Some(Source::Apple)
    } else if any(&["matchurl", "pwd"]) {
        Some(Source::RoboForm)
    } else if has("name") && has("url") && has("password") {
        Some(Source::Chrome)
    } else {
        None
    }
}

fn is_header(h: &[String]) -> bool {
    [TITLE, USER, PASS, URL]
        .iter()
        .any(|aliases| aliases.iter().any(|a| h.iter().any(|x| x == a)))
}

/// Column positions resolved once per file.
struct Map {
    raw: Vec<String>,
    norm: Vec<String>,
    title: Option<usize>,
    users: Vec<usize>,
    pass: Option<usize>,
    urls: Vec<usize>,
    totp: Option<usize>,
    notes: Option<usize>,
    fav: Option<usize>,
    tags: Option<usize>,
    kind: Option<usize>,
    archived: Option<usize>,
    trashed: Option<usize>,
    fields: Option<usize>,
    /// Unmapped, non-ignored columns, stored as custom fields.
    field_cols: Vec<usize>,
}

impl Map {
    fn new(raw: Vec<String>) -> Self {
        let norm: Vec<String> = raw.iter().map(|h| norm(h)).collect();
        let all = |aliases: &[&str]| -> Vec<usize> {
            let mut out = vec![];
            for a in aliases {
                for (i, n) in norm.iter().enumerate() {
                    if n == a && !out.contains(&i) {
                        out.push(i);
                    }
                }
            }
            out
        };
        let first = |aliases: &[&str]| all(aliases).first().copied();
        let title = first(TITLE);
        let users = all(USER);
        let pass = first(PASS);
        let urls = all(URL);
        let totp = first(TOTP);
        let notes = first(NOTES);
        let fav = first(FAV);
        let tags = first(TAGS);
        let kind = first(KIND);
        let archived = first(ARCHIVED);
        let trashed = first(TRASHED);
        let fields = first(FIELDS);
        let mut mapped: HashSet<usize> = [
            title, pass, totp, notes, fav, tags, kind, archived, trashed, fields,
        ]
        .into_iter()
        .flatten()
        .collect();
        mapped.extend(users.iter().copied());
        mapped.extend(urls.iter().copied());
        let field_cols = (0..norm.len())
            .filter(|i| {
                !mapped.contains(i) && !IGNORED.contains(&norm[*i].as_str()) && !norm[*i].is_empty()
            })
            .collect();
        Map {
            raw,
            norm,
            title,
            users,
            pass,
            urls,
            totp,
            notes,
            fav,
            tags,
            kind,
            archived,
            trashed,
            fields,
            field_cols,
        }
    }
}

fn cell(rec: &StringRecord, idx: Option<usize>) -> &str {
    idx.and_then(|i| rec.get(i)).unwrap_or("").trim()
}

fn is_true(s: &str) -> bool {
    matches!(
        s.trim().to_lowercase().as_str(),
        "1" | "true" | "yes" | "y" | "on"
    )
}

/// "https://a.com", "a.com", "192.168.1.1:8080" are addresses; "百度网盘" or "CSDN" in a 网站 column is a site name.
fn looks_like_url(s: &str) -> bool {
    s.contains("://") || s.contains('.') || s.contains(':')
}

fn split_urls(s: &str) -> impl Iterator<Item = String> + '_ {
    s.split(['\n', ',', ' ', '\t'])
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
}

fn split_tags(s: &str) -> Vec<String> {
    s.split([',', '/', '\\'])
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty() && t != "Root" && t != "根")
        .collect()
}

/// Bitwarden stores custom fields as "Name: value" lines inside one cell.
fn parse_bitwarden_fields(s: &str, fields: &mut Vec<Field>, notes: &mut String) {
    for line in s.lines().filter(|l| !l.trim().is_empty()) {
        match line.split_once(": ") {
            Some((name, value)) if !name.trim().is_empty() => fields.push(Field {
                name: name.trim().into(),
                value: value.into(),
                secret: false,
            }),
            _ => {
                if !notes.is_empty() {
                    notes.push('\n');
                }
                notes.push_str(line);
            }
        }
    }
}

fn row_item(m: &Map, rec: &StringRecord, source: Source) -> Option<ItemData> {
    let mut title = cell(rec, m.title).to_string();
    let mut fields = vec![];
    let username = m
        .users
        .iter()
        .map(|&i| cell(rec, Some(i)))
        .find(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    // Other login columns (an e-mail next to the account name ...) are kept, not dropped.
    for &i in &m.users {
        let v = cell(rec, Some(i));
        if !v.is_empty() && v != username && !fields.iter().any(|f: &Field| f.value == v) {
            fields.push(Field { name: m.raw[i].trim().to_string(), value: v.into(), secret: false });
        }
    }
    // Passwords are taken verbatim: leading or trailing spaces can be real.
    let password = m.pass.and_then(|i| rec.get(i)).unwrap_or("").to_string();
    let mut urls: Vec<String> = vec![];
    for &i in &m.urls {
        let all: Vec<String> = split_urls(rec.get(i).unwrap_or("")).collect();
        if !all.is_empty() && !all.iter().any(|u| looks_like_url(u)) {
            // A site name typed into the 网站 column: the title, or kept as a field next to a real title.
            let name = cell(rec, Some(i));
            if title.is_empty() {
                title = name.to_string();
            } else {
                fields.push(Field { name: m.raw[i].trim().to_string(), value: name.into(), secret: false });
            }
            continue;
        }
        for u in all {
            if !urls.contains(&u) {
                urls.push(u);
            }
        }
    }
    let mut notes = cell(rec, m.notes).to_string();
    let totp = cell(rec, m.totp).to_string();
    let mut tags = m
        .tags
        .map(|i| split_tags(rec.get(i).unwrap_or("")))
        .unwrap_or_default();
    if is_true(cell(rec, m.archived)) {
        tags.push(tr("已归档", "Archived", "アーカイブ済み").into());
    }
    if is_true(cell(rec, m.trashed)) {
        tags.push(tr("回收站", "Trash", "ゴミ箱").into());
    }
    for &i in &m.field_cols {
        let v = rec.get(i).unwrap_or("").trim();
        if !v.is_empty() {
            let name = m.raw[i].trim();
            let name = if name.is_empty() {
                trf("字段{n}", "Field {n}", "フィールド{n}", &[("n", &(i + 1).to_string())])
            } else {
                name.to_string()
            };
            let secret = SECRET_HINTS.iter().any(|h| m.norm[i].contains(h));
            fields.push(Field {
                name,
                value: v.into(),
                secret,
            });
        }
    }
    if let Some(i) = m.fields {
        parse_bitwarden_fields(rec.get(i).unwrap_or(""), &mut fields, &mut notes);
    }
    let type_raw = cell(rec, m.kind)
        .to_lowercase()
        .replace([' ', '_', '-'], "");
    let lastpass_note = source == Source::LastPass && urls.len() == 1 && urls[0] == "http://sn";
    if lastpass_note {
        urls.clear();
    }
    let kind = match type_raw.as_str() {
        "login" | "password" => ItemKind::Login,
        "note" | "securenote" | "sn" => ItemKind::Note,
        "card" | "creditcard" | "bankcard" => ItemKind::Card,
        "identity" | "address" => ItemKind::Identity,
        _ if lastpass_note => ItemKind::Note,
        _ if password.is_empty() && username.is_empty() && urls.is_empty() && !notes.is_empty() => {
            ItemKind::Note
        }
        _ => ItemKind::Login,
    };
    if title.is_empty()
        && username.is_empty()
        && password.is_empty()
        && urls.is_empty()
        && notes.is_empty()
        && fields.is_empty()
    {
        return None;
    }
    let title = if title.is_empty() {
        urls.first()
            .and_then(|u| host_of(u))
            .unwrap_or_else(|| tr("未命名", "Untitled", "無題").into())
    } else {
        title
    };
    Some(ItemData {
        kind,
        title,
        username,
        password,
        urls,
        totp,
        notes,
        fields,
        tags,
        favorite: m.fav.is_some_and(|i| is_true(rec.get(i).unwrap_or(""))),
    })
}

/// Keeper's CSV export has no header: title, login, password, url, notes, then "name: value" custom fields.
fn keeper_row(rec: &StringRecord) -> Option<ItemData> {
    let get = |i: usize| rec.get(i).unwrap_or("");
    let mut notes = get(4).trim().to_string();
    let mut fields = vec![];
    for i in 5..rec.len() {
        let v = get(i).trim();
        if v.is_empty() {
            continue;
        }
        match v.split_once(':') {
            Some((name, value)) if !name.trim().is_empty() => fields.push(Field {
                name: name.trim().into(),
                value: value.trim().into(),
                secret: false,
            }),
            _ => {
                if !notes.is_empty() {
                    notes.push('\n');
                }
                notes.push_str(v);
            }
        }
    }
    let (title, login, password, url) = (get(0).trim(), get(1).trim(), get(2), get(3).trim());
    if title.is_empty()
        && login.is_empty()
        && password.is_empty()
        && url.is_empty()
        && notes.is_empty()
        && fields.is_empty()
    {
        return None;
    }
    let kind = if login.is_empty() && password.is_empty() && url.is_empty() {
        ItemKind::Note
    } else {
        ItemKind::Login
    };
    let urls: Vec<String> = split_urls(url).collect();
    let title = if title.is_empty() {
        urls.first()
            .and_then(|u| host_of(u))
            .unwrap_or_else(|| tr("未命名", "Untitled", "無題").into())
    } else {
        title.into()
    };
    Some(ItemData {
        kind,
        title,
        username: login.into(),
        password: password.into(),
        urls,
        notes,
        fields,
        ..Default::default()
    })
}

pub fn parse(text: &str, hint: Option<Source>) -> Result<ParsedImport> {
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes());
    let mut out = ParsedImport::default();
    let mut rows: Vec<StringRecord> = vec![];
    for rec in rdr.records() {
        match rec {
            Ok(r) if r.iter().any(|c| !c.trim().is_empty()) => rows.push(r),
            Ok(_) => {}
            Err(e) => {
                out.failed_rows += 1;
                let line = e.position().map_or(0, |p| p.line());
                out.warnings.push(trf(
                    "第 {line} 行：CSV 格式错误，已跳过",
                    "Line {line}: CSV format error, skipped",
                    "{line} 行目：CSV の形式エラーのため、スキップしました",
                    &[("line", &line.to_string())],
                ));
            }
        }
    }
    let Some(first) = rows.first() else {
        out.warnings.push(tr("文件里没有条目", "The file has no items", "ファイルに項目がありません").into());
        return Ok(out);
    };
    let headers: Vec<String> = first.iter().map(norm).collect();

    if hint == Some(Source::Keeper) && !is_header(&headers) {
        out.source = Some(Source::Keeper);
        out.warnings.push(tr(
            "Keeper 导出没有表头，已按「标题、登录名、密码、网址、备注」的列顺序解析，请在预览里抽查",
            "The Keeper export has no header row, so the columns were read in this order: title, login, password, URL, notes. Check a few rows in the preview",
            "Keeper のエクスポートにはヘッダー行がないため、「タイトル、ログイン、パスワード、URL、メモ」の順で読み取りました。プレビューで数件確認してください",
        ).into());
        out.items = rows.iter().filter_map(keeper_row).collect();
        return Ok(out);
    }
    if !is_header(&headers) {
        return Err(Error::Import(tr(
            "没有识别出 CSV 的列名（找不到标题、用户名、密码或网址列）。请确认导出的是密码 CSV；Keeper 导出请在来源里选 Keeper",
            "Could not find the CSV column names (no title, username, password or URL column). Make sure the file is a password CSV export; for a Keeper export, choose Keeper as the source",
            "CSV の列名を認識できません（タイトル、ユーザー名、パスワード、URL の列が見つかりません）。パスワードの CSV エクスポートか確認してください。Keeper の場合は、ソースで Keeper を選んでください",
        ).into()));
    }

    let detected = detect(&headers);
    let source = match (detected, hint) {
        (Some(Source::Chrome), Some(Source::Edge)) => Source::Edge,
        (Some(d), Some(h)) if d != h && h != Source::Other => {
            out.warnings.push(trf(
                "文件内容看起来是 {d} 格式，已按它解析（你选的是 {h}）",
                "The file looks like {d} format, so it was parsed as that (you chose {h})",
                "ファイルの内容は {d} 形式のようなので、その形式で読み込みました（選択は {h}）",
                &[("d", d.label()), ("h", h.label())],
            ));
            d
        }
        (Some(d), _) => d,
        (None, Some(h)) if h != Source::Other => {
            out.warnings.push(trf(
                "没有认出 {h} 的特征列，已按通用列名解析，请在预览里核对",
                "Could not recognise the {h} columns, so generic column names were used. Check the preview",
                "{h} の特徴的な列を認識できなかったため、一般的な列名で読み込みました。プレビューで確認してください",
                &[("h", h.label())],
            ));
            Source::Other
        }
        (None, _) => Source::Other,
    };
    out.source = Some(source);

    let map = Map::new(first.iter().map(str::to_owned).collect());
    for rec in rows.iter().skip(1) {
        if let Some(item) = row_item(&map, rec, source) {
            out.items.push(item);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_ok(text: &str, hint: Option<Source>) -> ParsedImport {
        parse(text, hint).unwrap()
    }

    #[test]
    fn chrome_and_edge_style_csv() {
        let csv = "name,url,username,password,note\r\nGitHub,https://github.com/login,scott,pw,\r\n,https://a.com,u,p,hi\r\n";
        let p = parse_ok(csv, None);
        assert_eq!(p.source, Some(Source::Chrome));
        assert_eq!(p.items.len(), 2);
        assert_eq!(p.items[0].title, "GitHub");
        assert_eq!(p.items[1].title, "a.com");
        assert_eq!(p.items[1].notes, "hi");
        let e = parse_ok(
            "name,url,username,password\nA,a.com,u,p\n",
            Some(Source::Edge),
        );
        assert_eq!(e.source, Some(Source::Edge));
    }

    #[test]
    fn bitwarden_csv_with_fields_and_folders() {
        let csv = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
                   Work,1,login,Jira,,\"PIN: 1234\nRecovery: abc\",0,https://jira.x.com,me,secret,JBSWY3DPEHPK3PXP\n\
                   ,,note,Memo,\"line1\nline2\",,0,,,,\n";
        let p = parse_ok(csv, None);
        assert_eq!(p.source, Some(Source::Bitwarden));
        let a = &p.items[0];
        assert_eq!(a.tags, vec!["Work"]);
        assert!(a.favorite);
        assert_eq!(a.totp, "JBSWY3DPEHPK3PXP");
        assert_eq!(a.fields[0].name, "PIN");
        assert_eq!(a.fields[0].value, "1234");
        assert_eq!(a.fields[1].value, "abc");
        assert_eq!(p.items[1].kind, ItemKind::Note);
        assert_eq!(p.items[1].notes, "line1\nline2");
    }

    #[test]
    fn onepassword_csv_and_apple_csv() {
        let op = "Title,Website,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes\n\
                  Bank,https://bank.example,me,pw,otpauth://totp/x?secret=ABC,true,false,\"finance, personal\",\"multi\nline\"\n";
        let p = parse_ok(op, None);
        assert_eq!(p.source, Some(Source::OnePassword));
        assert!(p.items[0].favorite);
        assert_eq!(p.items[0].tags, vec!["finance", "personal"]);
        assert_eq!(p.items[0].notes, "multi\nline");
        assert!(p.items[0].totp.starts_with("otpauth://"));

        let apple = "Title,URL,Username,Password,Notes,OTPAuth\nMail,mail.example.com,a@b.c,pw,,\n";
        let a = parse_ok(apple, None);
        assert_eq!(a.source, Some(Source::Apple));
        assert_eq!(a.items[0].urls, vec!["mail.example.com"]);
    }

    #[test]
    fn lastpass_including_secure_notes() {
        let lp = "url,username,password,totp,extra,name,grouping,fav\n\
                  https://github.com,me,pw,,,GitHub,Dev,1\n\
                  http://sn,,,,\"recovery code 1\nrecovery code 2\",Codes,Dev,0\n";
        let p = parse_ok(lp, None);
        assert_eq!(p.source, Some(Source::LastPass));
        assert!(p.items[0].favorite);
        assert_eq!(p.items[0].tags, vec!["Dev"]);
        assert_eq!(p.items[1].kind, ItemKind::Note);
        assert!(p.items[1].urls.is_empty());
        assert_eq!(p.items[1].notes, "recovery code 1\nrecovery code 2");
    }

    #[test]
    fn keepass_xc_and_classic_firefox_and_dashlane() {
        let kpxc = "\"Group\",\"Title\",\"Username\",\"Password\",\"URL\",\"Notes\",\"TOTP\"\n\"Root/Email\",\"Mail\",\"u\",\"p\",\"https://m.example\",\"n\",\"\"\n";
        let p = parse_ok(kpxc, None);
        assert_eq!(p.source, Some(Source::KeePass));
        assert_eq!(p.items[0].tags, vec!["Email"]);

        let ff = "url,username,password,httpRealm,formActionOrigin,guid,timeCreated\nhttps://x.example,u,p,,https://x.example,{1},1600000000000\n";
        let f = parse_ok(ff, None);
        assert_eq!(f.source, Some(Source::Firefox));
        assert_eq!(f.items[0].title, "x.example");
        assert!(
            f.items[0]
                .fields
                .iter()
                .all(|x| x.name == "formActionOrigin"),
            "timestamps and guids are ignored"
        );

        let dl = "title,url,username,username2,password,otpSecret,category\nBank,bank.example,a,b,pw,,Finance\n";
        let d = parse_ok(dl, None);
        assert_eq!(d.source, Some(Source::Dashlane));
        assert_eq!(d.items[0].fields[0].name, "username2");
        assert_eq!(d.items[0].tags, vec!["Finance"]);
    }

    #[test]
    fn nordpass_and_proton_csv() {
        let nord = "name,url,username,password,note,cardholdername,cardnumber,cvc,expirydate,folder,type\n\
                    Visa,,,,,Scott,4111111111111111,123,12/30,Money,credit_card\n";
        let n = parse_ok(nord, None);
        assert_eq!(n.source, Some(Source::NordPass));
        assert_eq!(n.items[0].kind, ItemKind::Card);
        assert!(
            n.items[0]
                .fields
                .iter()
                .any(|f| f.name == "cvc" && f.secret)
        );

        let proton = "type,name,url,email,username,password,note,totp,vault\nlogin,Shop,shop.example,me@x.y,,pw,,,Personal\n";
        let p = parse_ok(proton, None);
        assert_eq!(p.source, Some(Source::ProtonPass));
        assert_eq!(p.items[0].username, "me@x.y");
        assert_eq!(p.items[0].tags, vec!["Personal"]);
    }

    #[test]
    fn keeper_headerless_needs_hint() {
        let rows =
            "Mail,me@x.y,pw1,mail.example,note text,Phone: 555\nPlain note,,,,just a note,\n";
        let p = parse_ok(rows, Some(Source::Keeper));
        assert_eq!(p.source, Some(Source::Keeper));
        assert_eq!(p.items.len(), 2);
        assert_eq!(p.items[0].username, "me@x.y");
        assert_eq!(p.items[0].fields[0].name, "Phone");
        assert_eq!(p.items[1].kind, ItemKind::Note);
        assert!(p.warnings.iter().any(|w| w.contains("Keeper")));
        // Without the hint the same file is not a recognised CSV.
        assert!(parse(rows, None).is_err());
    }

    #[test]
    fn roboform_aliases_and_missing_columns() {
        let rf = "Name,Login,Pwd,MatchUrl,Folder\nBank,me,pw,bank.example,Money\n";
        let p = parse_ok(rf, None);
        assert_eq!(p.source, Some(Source::RoboForm));
        assert_eq!(p.items[0].password, "pw");
        assert_eq!(p.items[0].urls, vec!["bank.example"]);

        // Missing password column: rows still import, password empty.
        let partial = "name,url,username\nA,a.example,u\n";
        let q = parse_ok(partial, None);
        assert_eq!(q.items[0].password, "");
    }

    #[test]
    fn chinese_spreadsheet_headers() {
        let p = parse_ok("平台,登录地址,帐号,登录密码,说明\nCSDN,https://passport.csdn.net,zhangsan,pw1,公司号\n", None);
        let i = &p.items[0];
        assert_eq!((i.title.as_str(), i.username.as_str(), i.password.as_str(), i.notes.as_str()), ("CSDN", "zhangsan", "pw1", "公司号"));
        assert_eq!(i.urls, vec!["https://passport.csdn.net"]);
        assert!(i.fields.is_empty(), "every column was understood");
        // A phone number is the login when there is no account column.
        let p = parse_ok("网站名称,手机号,密码\nB站,13800000000,pw\n", None);
        assert_eq!(p.items[0].username, "13800000000");
    }

    #[test]
    fn a_second_login_column_is_kept_as_a_field() {
        let p = parse_ok("name,url,username,email,password\nShop,shop.example,me,me@x.y,pw\n", None);
        assert_eq!(p.items[0].username, "me");
        assert_eq!(p.items[0].fields, vec![Field { name: "email".into(), value: "me@x.y".into(), secret: false }]);
        // The same value twice is not repeated.
        let p = parse_ok("name,username,email,password\nShop,me@x.y,me@x.y,pw\n", None);
        assert!(p.items[0].fields.is_empty());
    }

    #[test]
    fn a_site_name_in_the_website_column_is_the_title_not_a_url() {
        let p = parse_ok("网站,账号,密码\n百度网盘,user1,pw\n", None);
        assert_eq!(p.items[0].title, "百度网盘");
        assert!(p.items[0].urls.is_empty());
        // With a name column as well, the site name is kept as a field.
        let p = parse_ok("名称,网站,账号,密码\n网盘,百度,user1,pw\n", None);
        assert_eq!(p.items[0].title, "网盘");
        assert!(p.items[0].urls.is_empty());
        assert_eq!(p.items[0].fields, vec![Field { name: "网站".into(), value: "百度".into(), secret: false }]);
        // Real addresses stay addresses.
        let p = parse_ok("网站,账号,密码\npan.baidu.com,user1,pw\n192.168.1.1:8080,admin,pw\n", None);
        assert_eq!(p.items[0].urls, vec!["pan.baidu.com"]);
        assert_eq!(p.items[1].urls, vec!["192.168.1.1:8080"]);
    }

    #[test]
    fn bad_rows_are_counted_not_fatal() {
        let bad = "name,url,username,password\nGood,a.example,u,p\nBroken,\"a.example,u,p\nAlso good,b.example,u,p\n";
        let p = parse_ok(bad, None);
        assert!(p.items.iter().any(|i| i.title == "Good"));
        assert!(p.failed_rows + p.items.len() >= 2);
    }

    #[test]
    fn empty_and_unknown_inputs() {
        assert!(
            parse_ok("name,url,username,password\n", None)
                .items
                .is_empty()
        );
        assert!(parse("just some text\nwith no columns\n", None).is_err());
    }

    #[test]
    fn large_file_parses() {
        let mut s = String::from("name,url,username,password,note\n");
        for i in 0..5000 {
            s.push_str(&format!(
                "Site {i},https://s{i}.example,user{i},pw{i},n{i}\n"
            ));
        }
        let p = parse_ok(&s, None);
        assert_eq!(p.items.len(), 5000);
    }
}
