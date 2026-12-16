//! Accounts written as labelled text, the way people keep them in Word, PDF or plain-text notes:
//!
//! ```text
//! CSDN
//! 账号：zhangsan
//! 密码：abc123
//!
//! 2、知乎 账号：zh_user，密码：zh_pw
//! ```
//!
//! Each line is split at known labels (账号, 密码, 网址 ...). An entry ends at a blank line, at a heading
//! line after an entry that already has a login, or when a label it already has comes again.

use crate::i18n::tr;
use crate::model::{Field, ItemData, ItemKind};
use crate::url::host_of;

/// One line of a document. `gap`: a blank line (or a paragraph break, or extra spacing in a PDF) came before it.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub text: String,
    pub gap: bool,
}

impl Line {
    pub fn new(text: impl Into<String>, gap: bool) -> Line {
        Line { text: text.into(), gap }
    }
}

/// The lines of plain text; blank lines become gaps.
pub fn lines_of(text: &str) -> Vec<Line> {
    let mut out = vec![];
    let mut gap = false;
    for raw in text.lines() {
        let t = raw.trim();
        if t.is_empty() {
            gap = true;
            continue;
        }
        out.push(Line::new(t, gap && !out.is_empty()));
        gap = false;
    }
    out
}

/// The accounts found in the lines. Entries without a username, password or 2FA key are left out.
pub fn items(lines: &[Line]) -> Vec<ItemData> {
    // A document with a blank line after almost every line (double spacing) says nothing with them.
    let gaps = lines.iter().filter(|l| l.gap).count();
    let use_gaps = gaps * 10 < lines.len() * 6;
    let mut p = Parser::default();
    for line in lines {
        let gap = line.gap && use_gaps;
        p.line(&line.text, gap);
    }
    p.finish();
    p.out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Title,
    User,
    /// 邮箱 / 手机: the login when there is no account name, otherwise kept as a field.
    AltUser,
    Pass,
    Url,
    Notes,
    Totp,
}

/// Known labels (ASCII ones are matched in lower case). Longer ones are tried first, so 登录密码 wins over 密码.
const LABELS: &[(&str, Kind)] = &[
    ("名称", Kind::Title),
    ("标题", Kind::Title),
    ("平台", Kind::Title),
    ("平台名称", Kind::Title),
    ("网站名称", Kind::Title),
    ("网站名", Kind::Title),
    ("系统", Kind::Title),
    ("系统名称", Kind::Title),
    ("应用", Kind::Title),
    ("应用名称", Kind::Title),
    ("站点", Kind::Title),
    ("站点名称", Kind::Title),
    ("サイト名", Kind::Title),
    ("name", Kind::Title),
    ("title", Kind::Title),
    ("site", Kind::Title),
    ("账号", Kind::User),
    ("帐号", Kind::User),
    ("账户", Kind::User),
    ("帐户", Kind::User),
    ("账号名", Kind::User),
    ("用户名", Kind::User),
    ("用户", Kind::User),
    ("用户账号", Kind::User),
    ("登录名", Kind::User),
    ("登录账号", Kind::User),
    ("登录帐号", Kind::User),
    ("登录用户名", Kind::User),
    ("ユーザー名", Kind::User),
    ("ログインid", Kind::User),
    ("username", Kind::User),
    ("user name", Kind::User),
    ("user", Kind::User),
    ("login", Kind::User),
    ("account", Kind::User),
    ("邮箱", Kind::AltUser),
    ("电子邮箱", Kind::AltUser),
    ("邮件", Kind::AltUser),
    ("手机", Kind::AltUser),
    ("手机号", Kind::AltUser),
    ("手机号码", Kind::AltUser),
    ("电话", Kind::AltUser),
    ("メール", Kind::AltUser),
    ("メールアドレス", Kind::AltUser),
    ("email", Kind::AltUser),
    ("e-mail", Kind::AltUser),
    ("mail", Kind::AltUser),
    ("phone", Kind::AltUser),
    ("mobile", Kind::AltUser),
    ("密码", Kind::Pass),
    ("登录密码", Kind::Pass),
    ("口令", Kind::Pass),
    ("パスワード", Kind::Pass),
    ("password", Kind::Pass),
    ("passwd", Kind::Pass),
    ("pass", Kind::Pass),
    ("pwd", Kind::Pass),
    ("网址", Kind::Url),
    ("网站", Kind::Url),
    ("链接", Kind::Url),
    ("地址", Kind::Url),
    ("登录地址", Kind::Url),
    ("登录网址", Kind::Url),
    ("网站地址", Kind::Url),
    ("网页", Kind::Url),
    ("域名", Kind::Url),
    ("url", Kind::Url),
    ("website", Kind::Url),
    ("link", Kind::Url),
    ("web", Kind::Url),
    ("备注", Kind::Notes),
    ("说明", Kind::Notes),
    ("描述", Kind::Notes),
    ("备忘", Kind::Notes),
    ("メモ", Kind::Notes),
    ("備考", Kind::Notes),
    ("note", Kind::Notes),
    ("notes", Kind::Notes),
    ("remark", Kind::Notes),
    ("remarks", Kind::Notes),
    ("comment", Kind::Notes),
    ("totp", Kind::Totp),
    ("otp", Kind::Totp),
    ("otpauth", Kind::Totp),
    ("2fa", Kind::Totp),
    ("两步验证", Kind::Totp),
    ("两步验证密钥", Kind::Totp),
    ("验证器密钥", Kind::Totp),
];

/// Whether a table cell is just a label ("账号", "密码：", "Password"), so the cell after it is its value.
pub fn is_label(cell: &str) -> bool {
    let c = cell.trim().trim_end_matches(is_colon).trim();
    let low = c.to_lowercase();
    LABELS.iter().any(|(l, _)| *l == low)
}

/// Whether a line has a known label with a colon ("账号：zs", "知乎密码：x", "Password: x").
pub fn has_label(text: &str) -> bool {
    !hits(text, list_marker_len(text)).is_empty()
}

/// Labels whose value may be a site's name instead of its address (网站：百度).
const SITE_LABELS: &[&str] = &["网站", "网址", "website", "site"];

/// Characters that end a word before a label, or a value before the next label.
fn is_separator(c: char) -> bool {
    c.is_whitespace() || matches!(c, ',' | '，' | ';' | '；' | '|' | '、' | '(' | '（' | ')' | '）' | '[' | '【' | ']' | '】')
}

fn is_colon(c: char) -> bool {
    c == ':' || c == '：'
}

/// Names of fields that should be hidden (支付密码, PIN ...).
fn is_secret_name(name: &str) -> bool {
    let n = name.to_lowercase();
    ["密码", "口令", "密钥", "password", "passwd", "pwd", "pin", "secret", "cvv", "安全码"].iter().any(|k| n.contains(k))
}

/// "https://a.com", "a.com", "192.168.1.1:8080" are addresses; "百度" is a site name.
fn looks_like_url(s: &str) -> bool {
    !s.contains(char::is_whitespace) && (s.contains("://") || s.contains('.') || s.contains(':'))
}

/// Byte length of a list marker at the start: "1. ", "2、", "(3)", "③", "一、", "- ", "• ".
fn list_marker_len(s: &str) -> usize {
    let mut chars = s.char_indices().peekable();
    let Some(&(_, first)) = chars.peek() else { return 0 };
    let end = if first.is_ascii_digit() {
        let mut end = 0;
        while let Some(&(i, c)) = chars.peek() {
            if !c.is_ascii_digit() {
                end = i;
                break;
            }
            chars.next();
        }
        let rest = &s[end..];
        match rest.chars().next() {
            // "1.5G" is not a numbered line.
            Some(c @ ('.' | '．' | '、' | ')' | '）'))
                if !rest[c.len_utf8()..].starts_with(|n: char| n.is_ascii_digit()) =>
            {
                end + c.len_utf8()
            }
            _ => return 0,
        }
    } else if matches!(first, '(' | '（') {
        let inner = &s[first.len_utf8()..];
        let digits = inner.chars().take_while(char::is_ascii_digit).count();
        match inner[digits..].chars().next() {
            Some(c @ (')' | '）')) if digits > 0 => first.len_utf8() + digits + c.len_utf8(),
            _ => return 0,
        }
    } else if ('\u{2460}'..='\u{24ff}').contains(&first) || ('\u{2776}'..='\u{2793}').contains(&first) {
        first.len_utf8()
    } else if "一二三四五六七八九十".contains(first) {
        let n = s.chars().take_while(|c| "一二三四五六七八九十".contains(*c)).map(char::len_utf8).sum::<usize>();
        if s[n..].starts_with('、') { n + '、'.len_utf8() } else { return 0 }
    } else if matches!(first, '-' | '*' | '•' | '·' | '●' | '○' | '■' | '□' | '◆' | '▪' | '►' | '–' | '—') {
        let after = first.len_utf8();
        if s[after..].starts_with(char::is_whitespace) { after } else { return 0 }
    } else {
        return 0;
    };
    end + (s[end..].len() - s[end..].trim_start().len())
}

/// A heading line's text without its list number and trailing colon.
fn clean_title(s: &str) -> String {
    let s = s.trim();
    s[list_marker_len(s)..].trim().trim_end_matches(is_colon).trim().to_string()
}

/// A known label found in a line.
struct Hit {
    /// Where the attached name starts (知乎 in 知乎账号), or the label itself.
    prefix_start: usize,
    start: usize,
    end: usize,
    value_start: usize,
    kind: Kind,
}

/// The known labels in a line, in order. A label must be followed by a colon; an ASCII one must also start a
/// word, and cannot be the first thing in another label's value ("password: pass:word" is one password).
/// After a note, the rest of the line is the note.
fn hits(line: &str, from: usize) -> Vec<Hit> {
    let low = line.to_ascii_lowercase();
    let mut labels: Vec<&(&str, Kind)> = LABELS.iter().collect();
    labels.sort_by_key(|(l, _)| std::cmp::Reverse(l.len()));
    let mut found: Vec<Hit> = vec![];
    for &&(label, kind) in &labels {
        let mut at = from;
        while let Some(pos) = low[at..].find(label) {
            let start = at + pos;
            let end = start + label.len();
            at = end;
            if found.iter().any(|h| start < h.end && end > h.start) {
                continue;
            }
            let rest = &line[end..];
            let gap = rest.len() - rest.trim_start_matches([' ', '\t', '\u{3000}']).len();
            let Some(colon) = rest[gap..].chars().next().filter(|c| is_colon(*c)) else { continue };
            let value_start = end + gap + colon.len_utf8();
            if line[value_start..].starts_with("//") {
                continue;
            }
            if label.is_ascii() && line[from..start].chars().next_back().is_some_and(|b| !is_separator(b)) {
                continue;
            }
            found.push(Hit { prefix_start: start, start, end, value_start, kind });
        }
    }
    found.sort_by_key(|h| h.start);
    let mut kept: Vec<Hit> = vec![];
    for mut h in found {
        let floor = kept.last().map_or(from, |p| p.value_start);
        if h.start < floor {
            continue;
        }
        if kept.last().is_some_and(|p| p.kind == Kind::Notes) {
            break;
        }
        let between = &line[floor..h.start];
        if !kept.is_empty() && line[h.start..h.end].is_ascii() && between.trim().is_empty() {
            continue;
        }
        // A name written right before a Chinese label (知乎账号, 支付密码) belongs to it; a whole value does not
        // ("账号：zh_user密码：…").
        if !line[h.start..h.end].is_ascii() {
            let word = between
                .char_indices()
                .rev()
                .find(|(_, c)| is_separator(*c) || is_colon(*c))
                .map_or(0, |(i, c)| i + c.len_utf8());
            let whole_value = !kept.is_empty() && word == 0;
            if word < between.len() && !whole_value {
                h.prefix_start = floor + word;
            }
        }
        kept.push(h);
    }
    kept
}

/// What one line says.
enum Said {
    /// No label: a heading, or text.
    Plain(String),
    /// "密保问题：小学名字": a label we don't know.
    Field(String, String),
    /// Known labels, with the text before the first one.
    Labeled { head: String, pieces: Vec<Piece> },
}

struct Piece {
    kind: Kind,
    /// The label as written (Email, 账号).
    label: String,
    /// A name written onto the label: 知乎 in 知乎账号.
    prefix: Option<String>,
    value: String,
}

fn read_line(text: &str) -> Said {
    let start = list_marker_len(text);
    let hs = hits(text, start);
    if hs.is_empty() {
        // "label: value" with a short label (not "https://", not a time like 10:30).
        if let Some((i, c)) = text.char_indices().find(|(_, c)| is_colon(*c)) {
            let label = text[start..i].trim();
            let value = text[i + c.len_utf8()..].trim();
            let words = label.split_whitespace().count();
            if (1..=16).contains(&label.chars().count())
                && words <= 3
                && label.chars().any(char::is_alphabetic)
                && !value.is_empty()
                && !value.starts_with("//")
            {
                return Said::Field(label.to_string(), value.to_string());
            }
        }
        return Said::Plain(clean_title(text));
    }
    let head = text[start..hs[0].prefix_start].trim().to_string();
    let pieces = hs
        .iter()
        .enumerate()
        .map(|(n, h)| {
            let next = hs.get(n + 1);
            let raw = &text[h.value_start..next.map_or(text.len(), |x| x.prefix_start)];
            // Between two labels, separators belong to neither ("账号：x，密码：y").
            let value = if next.is_some() { raw.trim().trim_end_matches(is_separator) } else { raw.trim() };
            let prefix = text[h.prefix_start..h.start].trim();
            Piece {
                kind: h.kind,
                label: text[h.start..h.end].to_string(),
                prefix: (!prefix.is_empty()).then(|| prefix.to_string()),
                value: value.to_string(),
            }
        })
        .collect();
    Said::Labeled { head, pieces }
}

#[derive(Default)]
struct Entry {
    title: String,
    title_from_label: bool,
    /// Kept from before a blank line, when nothing followed it yet: the next heading replaces it.
    title_stale: bool,
    username: String,
    user_set: bool,
    /// The username came from this 邮箱 / 手机 label; an account name coming later takes its place.
    user_alt: Option<String>,
    password: String,
    pass_set: bool,
    urls: Vec<String>,
    url_set: bool,
    totp: String,
    notes: Vec<String>,
    fields: Vec<Field>,
}

impl Entry {
    fn has_login(&self) -> bool {
        !self.username.is_empty() || !self.password.is_empty() || !self.totp.is_empty()
    }

    /// The entry already has this; the label coming again means the next entry.
    fn has(&self, kind: Kind) -> bool {
        match kind {
            Kind::Title => self.title_from_label || self.has_login(),
            Kind::User => self.user_set && self.user_alt.is_none(),
            Kind::AltUser => self.user_alt.is_some(),
            Kind::Pass => self.pass_set,
            Kind::Url => self.url_set,
            Kind::Totp => !self.totp.is_empty(),
            Kind::Notes => false,
        }
    }

    fn into_item(self) -> ItemData {
        let title = if !self.title.is_empty() {
            self.title
        } else if let Some(h) = self.urls.first().and_then(|u| host_of(u)) {
            h
        } else if !self.username.is_empty() {
            self.username.clone()
        } else {
            tr("未命名", "Untitled", "無題").into()
        };
        ItemData {
            kind: ItemKind::Login,
            title,
            username: self.username,
            password: self.password,
            urls: self.urls,
            totp: self.totp,
            notes: self.notes.join("\n"),
            fields: self.fields,
            ..Default::default()
        }
    }
}

#[derive(Default)]
struct Parser {
    cur: Entry,
    out: Vec<ItemData>,
}

impl Parser {
    fn finish(&mut self) {
        let e = std::mem::take(&mut self.cur);
        if e.has_login() {
            self.out.push(e.into_item());
        }
    }

    fn line(&mut self, text: &str, gap: bool) {
        if gap {
            if self.cur.has_login() {
                self.finish();
            } else {
                // Text without a login before the blank line is dropped; its heading may still name what follows.
                let title = std::mem::take(&mut self.cur.title);
                self.cur = Entry { title_stale: !title.is_empty(), title, ..Default::default() };
            }
        }
        match read_line(text) {
            Said::Plain(text) => self.heading(&text),
            Said::Field(name, value) => {
                let secret = is_secret_name(&name);
                self.cur.fields.push(Field { name, value, secret });
            }
            Said::Labeled { head, pieces } => {
                let head = clean_title(&head);
                if !head.is_empty() {
                    self.heading(&head);
                }
                for (n, p) in pieces.into_iter().enumerate() {
                    self.piece(p, n == 0);
                }
            }
        }
    }

    /// A line (or the start of one) without a label: the name of the next entry, or text under a heading.
    fn heading(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.cur.has_login() {
            self.finish();
        }
        let (urls, words): (Vec<&str>, Vec<&str>) =
            text.split_whitespace().partition(|w| w.contains("://") || w.starts_with("www."));
        if !urls.is_empty() {
            self.cur.urls.extend(urls.iter().map(|u| u.to_string()));
            self.cur.url_set = true;
        }
        let name = words.join(" ");
        if name.is_empty() {
            return;
        }
        if self.cur.title_from_label {
            self.cur.notes.push(name);
        } else {
            // The line next to the fields names them; an earlier heading (the document's title, a section) is
            // kept as a note. One left from before a blank line is simply replaced.
            let earlier = std::mem::replace(&mut self.cur.title, name);
            if !earlier.is_empty() && !self.cur.title_stale {
                self.cur.notes.push(earlier);
            }
            self.cur.title_stale = false;
        }
    }

    fn field(&mut self, name: String, value: String) {
        let secret = is_secret_name(&name);
        self.cur.fields.push(Field { name, value, secret });
    }

    fn piece(&mut self, p: Piece, first_on_line: bool) {
        let Piece { kind, label, prefix, value } = p;
        if let Some(pre) = prefix {
            if first_on_line && matches!(kind, Kind::Title | Kind::User | Kind::AltUser) && self.cur.has(kind) {
                // 微信账号 after another account: the next entry, named 微信.
                self.finish();
                self.cur.title = pre;
            } else if self.cur.title.is_empty() && !self.cur.has_login() {
                self.cur.title = pre;
            } else if kind == Kind::Url && looks_like_url(&value) {
                // 备用网址: another address.
                self.cur.urls.push(value);
                self.cur.url_set = true;
                return;
            } else if self.cur.has(kind) || matches!(kind, Kind::Title | Kind::Url) {
                // 支付密码 next to the password: a field of its own.
                self.field(format!("{pre}{label}"), value);
                return;
            }
        }
        self.cur.title_stale = false;
        match kind {
            Kind::Title => {
                if self.cur.has(Kind::Title) {
                    self.finish();
                }
                self.cur.title = value;
                self.cur.title_from_label = true;
            }
            Kind::User => {
                if self.cur.has(Kind::User) {
                    self.finish();
                } else if let Some(alt) = self.cur.user_alt.take() {
                    let previous = std::mem::take(&mut self.cur.username);
                    self.field(alt, previous);
                }
                self.cur.username = value;
                self.cur.user_set = true;
            }
            Kind::AltUser => {
                if self.cur.has(Kind::AltUser) {
                    self.finish();
                }
                if self.cur.user_set {
                    self.field(label, value);
                } else {
                    self.cur.username = value;
                    self.cur.user_set = true;
                    self.cur.user_alt = Some(label);
                }
            }
            Kind::Pass => {
                if self.cur.has(Kind::Pass) {
                    self.finish();
                }
                self.cur.password = value;
                self.cur.pass_set = true;
            }
            Kind::Url => {
                if looks_like_url(&value) {
                    if self.cur.has(Kind::Url) {
                        self.finish();
                    }
                    self.cur.urls.push(value);
                    self.cur.url_set = true;
                } else if !value.is_empty() {
                    let site = SITE_LABELS.contains(&label.to_lowercase().as_str());
                    if site && self.cur.title.is_empty() {
                        self.cur.title = value;
                    } else {
                        self.field(label, value);
                    }
                }
            }
            Kind::Notes => {
                if !value.is_empty() {
                    self.cur.notes.push(value);
                }
            }
            Kind::Totp => {
                if self.cur.has(Kind::Totp) {
                    self.finish();
                }
                self.cur.totp = value;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Field, ItemKind};

    fn parse(text: &str) -> Vec<ItemData> {
        items(&lines_of(text))
    }

    /// (title, username, password) of each item.
    fn logins(items: &[ItemData]) -> Vec<(&str, &str, &str)> {
        items.iter().map(|i| (i.title.as_str(), i.username.as_str(), i.password.as_str())).collect()
    }

    #[test]
    fn blocks_under_headings() {
        let v = parse(
            "CSDN\n账号：zhangsan\n密码：abc:123\n网址：https://www.csdn.net\n\n\
             B站\n用户名: 13800000000\n密码: p@ss word\n备注：公司号\n",
        );
        assert_eq!(logins(&v), vec![("CSDN", "zhangsan", "abc:123"), ("B站", "13800000000", "p@ss word")]);
        assert_eq!(v[0].urls, vec!["https://www.csdn.net"]);
        assert_eq!(v[1].notes, "公司号");
        assert!(v.iter().all(|i| i.kind == ItemKind::Login));
    }

    #[test]
    fn several_labels_on_one_line_after_a_list_number() {
        let v = parse(
            "1. 百度网盘 账号：bd_user 密码：bd_pw\n\
             2、知乎账号：zh_user，密码：zh_pw\n\
             ③ GitHub  user: octo  password: pass:word\n",
        );
        assert_eq!(
            logins(&v),
            vec![("百度网盘", "bd_user", "bd_pw"), ("知乎", "zh_user", "zh_pw"), ("GitHub", "octo", "pass:word")]
        );
    }

    #[test]
    fn a_label_coming_again_starts_the_next_entry() {
        let v = parse("平台：抖音\n账号：dy\n密码：dy_pw\n平台：快手\n账号：ks\n密码：ks_pw\n");
        assert_eq!(logins(&v), vec![("抖音", "dy", "dy_pw"), ("快手", "ks", "ks_pw")]);
        // No titles and no blank lines: the username names the entry.
        let v = parse("账号：a1\n密码：p1\n账号：a2\n密码：p2\n");
        assert_eq!(logins(&v), vec![("a1", "a1", "p1"), ("a2", "a2", "p2")]);
    }

    #[test]
    fn blank_lines_separate_entries() {
        let v = parse("账号：a\n密码：b\n\n账号：c\n密码：d\n");
        assert_eq!(logins(&v), vec![("a", "a", "b"), ("c", "c", "d")]);
    }

    #[test]
    fn other_labels_are_kept_as_fields_and_secret_ones_hidden() {
        let v = parse("QQ邮箱\n账号：12345@qq.com\n密码：qq_pw\n密保问题：小学名字\n支付密码：666888\n");
        assert_eq!(logins(&v), vec![("QQ邮箱", "12345@qq.com", "qq_pw")]);
        assert_eq!(
            v[0].fields,
            vec![
                Field { name: "密保问题".into(), value: "小学名字".into(), secret: false },
                Field { name: "支付密码".into(), value: "666888".into(), secret: true },
            ]
        );
    }

    #[test]
    fn notes_keep_their_colons_and_text_without_a_login_is_not_an_account() {
        let v = parse("腾讯云\n账号：tc_user\n密码：tc_pw\n备注：忘记密码：找客服\n");
        assert_eq!(logins(&v), vec![("腾讯云", "tc_user", "tc_pw")]);
        assert_eq!(v[0].notes, "忘记密码：找客服");
        assert!(parse("这是一份会议纪要\n时间：明天上午\n地点：三楼\n").is_empty());
        assert!(parse("备注：忘记密码：找客服\n").is_empty());
    }

    #[test]
    fn phone_or_email_is_the_login_unless_there_is_an_account_name() {
        let v = parse("微博\n手机：13900000000\n密码：wb_pw\n");
        assert_eq!(logins(&v), vec![("微博", "13900000000", "wb_pw")]);
        let v = parse("Gmail\n邮箱：a@gmail.com\n账号：a\n密码：pw\n");
        assert_eq!(logins(&v), vec![("Gmail", "a", "pw")]);
        assert_eq!(v[0].fields, vec![Field { name: "邮箱".into(), value: "a@gmail.com".into(), secret: false }]);
    }

    #[test]
    fn addresses_in_headings_and_site_names_in_the_website_label() {
        let v = parse("CSDN https://www.csdn.net\n账号：x\n密码：y\n\n网站：百度\n账号：bd\n密码：z\n");
        assert_eq!(logins(&v), vec![("CSDN", "x", "y"), ("百度", "bd", "z")]);
        assert_eq!(v[0].urls, vec!["https://www.csdn.net"]);
        assert!(v[1].urls.is_empty());
    }

    #[test]
    fn the_site_name_written_onto_each_label() {
        let v = parse("知乎账号：a\n知乎密码：b\n微信账号：c\n微信密码：d\n");
        assert_eq!(logins(&v), vec![("知乎", "a", "b"), ("微信", "c", "d")]);
        // Two accounts on the same site: both keep the name.
        let v = parse("知乎账号：a\n知乎密码：b\n知乎账号：c\n知乎密码：d\n");
        assert_eq!(logins(&v), vec![("知乎", "a", "b"), ("知乎", "c", "d")]);
        // A value running straight into the next label is still the value, not a name.
        let v = parse("账号：zh_user密码：zh_pw\n");
        assert_eq!(logins(&v), vec![("zh_user", "zh_user", "zh_pw")]);
    }

    #[test]
    fn the_heading_right_above_the_fields_names_the_entry() {
        // The document's title comes first; the account's name is the line next to its fields.
        let v = parse("公司账号汇总\nCSDN\n账号：zs\n密码：pw\n");
        assert_eq!(logins(&v), vec![("CSDN", "zs", "pw")]);
        assert_eq!(v[0].notes, "公司账号汇总", "nothing is dropped");
    }

    #[test]
    fn double_spaced_documents_keep_each_entry_together() {
        let v = parse("CSDN\n\n账号：x\n\n密码：y\n\nB站\n\n账号：b\n\n密码：c\n");
        assert_eq!(logins(&v), vec![("CSDN", "x", "y"), ("B站", "b", "c")]);
    }

    #[test]
    fn empty_value_before_the_next_chinese_label() {
        let v = parse("知乎 账号： 密码：only_pw\n");
        assert_eq!(logins(&v), vec![("知乎", "", "only_pw")]);
    }
}
