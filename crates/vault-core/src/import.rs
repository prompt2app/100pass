//! Import from other password managers, plus the encrypted 100pass backup format.
//!
//! Every parser returns plain `ItemData` plus human-readable warnings. Rows that
//! cannot be read are counted in `failed_rows` instead of aborting the whole file.

mod csv_formats;
mod document;
mod docx;
#[cfg(test)]
mod fixtures;
mod json_formats;
mod keepass_xml;
mod labeled;
mod onepux;
mod pdf;
pub mod plan;
mod text;
mod xlsx;

use serde::{Deserialize, Serialize};

use crate::crypto::{self, KdfParams, SecretKey, fill_random};
use crate::error::{Error, Result};
use crate::i18n::tr;
use crate::model::{Item, ItemData};

pub use plan::{ConflictMode, ImportOp, ImportOptions, Plan};

/// Password manager a file came from. Serialized ids are used by the desktop UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    OnePassword,
    Chrome,
    Edge,
    Apple,
    Firefox,
    Bitwarden,
    LastPass,
    Dashlane,
    KeePass,
    ProtonPass,
    NordPass,
    Enpass,
    Keeper,
    RoboForm,
    Other,
    /// Documents people keep their accounts in; recognised from the file, never picked in the UI.
    Pdf,
    Excel,
    Word,
    /// Plain text written as 账号：… / 密码：… lines.
    Text,
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::OnePassword => "1Password",
            Source::Chrome => "Google / Chrome / Brave",
            Source::Edge => "Microsoft Edge",
            Source::Apple => tr("Apple 密码 / Safari", "Apple Passwords / Safari", "Apple パスワード / Safari"),
            Source::Firefox => "Firefox",
            Source::Bitwarden => "Bitwarden",
            Source::LastPass => "LastPass",
            Source::Dashlane => "Dashlane",
            Source::KeePass => "KeePass / KeePassXC",
            Source::ProtonPass => "Proton Pass",
            Source::NordPass => "NordPass",
            Source::Enpass => "Enpass",
            Source::Keeper => "Keeper",
            Source::RoboForm => "RoboForm",
            Source::Other => tr("其他 CSV / JSON", "Other CSV / JSON", "その他の CSV / JSON"),
            Source::Pdf => "PDF",
            Source::Excel => "Excel",
            Source::Word => "Word",
            Source::Text => tr("文本文件", "text file", "テキストファイル"),
        }
    }
}

/// Result of parsing one file.
#[derive(Debug, Default)]
pub struct ParsedImport {
    pub source: Option<Source>,
    pub items: Vec<ItemData>,
    /// Human-readable notes (skipped rows, unsupported content). Never contains secrets.
    pub warnings: Vec<String>,
    /// Rows that could not be read at all.
    pub failed_rows: usize,
}

/// The file was read, but nothing in it looks like an account.
fn no_accounts() -> Error {
    Error::Import(tr(
        "没有在文件里找到账号密码。表格要有「名称、账号、密码、网址」这样的表头；文字要写成「账号：…」「密码：…」这样的格式",
        "No accounts were found in the file. A table needs a header row such as “Name, Username, Password, URL”; text needs lines such as “Username: …” and “Password: …”",
        "ファイルにアカウントが見つかりません。表には「名前、ユーザー名、パスワード、URL」のような見出し行が、文章には「ユーザー名：…」「パスワード：…」のような行が必要です",
    ).into())
}

const KDBX_SIGNATURE: [u8; 4] = [0x03, 0xD9, 0xA2, 0x9A];
const ZIP_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x03, 0x04];

/// Old binary Office files (.doc, .xls) and password-protected new ones are in this container.
const OLE_SIGNATURE: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

/// Parse the raw bytes of an export file. `hint` is the source the user picked;
/// it only matters when the content does not identify itself.
pub fn parse_file(bytes: &[u8], hint: Option<Source>) -> Result<ParsedImport> {
    text::check_size(bytes)?;
    if bytes.starts_with(&ZIP_SIGNATURE) {
        return archive(bytes);
    }
    if bytes.starts_with(&OLE_SIGNATURE) {
        return office_binary(bytes);
    }
    // The header may follow a few bytes of junk.
    if bytes[..bytes.len().min(1024)].windows(5).any(|w| w == b"%PDF-") {
        return pdf::parse(bytes);
    }
    if bytes.starts_with(&KDBX_SIGNATURE) {
        return Err(Error::Import(tr(
            "这是加密的 KeePass 数据库（.kdbx）。请在 KeePass 里改用「导出」→ XML 或 CSV（不加密）后再导入",
            "This is an encrypted KeePass database (.kdbx). In KeePass, export it as XML or CSV without encryption, then import that file",
            "暗号化された KeePass データベース（.kdbx）です。KeePass で「エクスポート」→ XML または CSV（暗号化なし）を選んでから、インポートしてください",
        ).into()));
    }
    let text = text::decode(bytes)?;
    match parse_text(&text, hint) {
        Ok(p) => Ok(p),
        // Not a CSV export: maybe notes written as 账号：… / 密码：… lines. If not, the CSV message stands.
        Err(e) => {
            let t = text.trim_start_matches('\u{feff}').trim_start();
            let items = if t.starts_with(['{', '<']) { vec![] } else { labeled::items(&labeled::lines_of(t)) };
            if items.is_empty() {
                return Err(e);
            }
            Ok(ParsedImport { source: Some(Source::Text), items, ..Default::default() })
        }
    }
}

/// A ZIP archive: a 1Password export, a Word document or a spreadsheet, told apart by the files in it.
fn archive(bytes: &[u8]) -> Result<ParsedImport> {
    use std::io::Read;
    let Ok(mut zip) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else {
        // A damaged archive: the 1PUX reader says so.
        return onepux::parse(bytes);
    };
    let has = |zip: &zip::ZipArchive<_>, name: &str| zip.index_for_name(name).is_some();
    if has(&zip, "export.data") {
        return onepux::parse(bytes);
    }
    if has(&zip, "word/document.xml") {
        return docx::parse(bytes);
    }
    if has(&zip, "xl/workbook.xml") || has(&zip, "xl/workbook.bin") {
        return xlsx::parse(bytes);
    }
    // OpenDocument files name their kind in a small "mimetype" entry.
    let mut mime = String::new();
    if let Ok(entry) = zip.by_name("mimetype") {
        let _ = entry.take(200).read_to_string(&mut mime);
    }
    if mime.contains("spreadsheet") {
        return xlsx::parse(bytes);
    }
    Err(Error::Import(tr(
        "不认识这个压缩文件。可以导入 1Password 的 .1pux、Word 的 .docx 和 Excel 的 .xlsx 文件",
        "This archive is not a format that can be imported. Supported: 1Password .1pux, Word .docx and Excel .xlsx files",
        "この圧縮ファイルの形式は読み取れません。インポートできるのは 1Password の .1pux、Word の .docx、Excel の .xlsx です",
    ).into()))
}

/// The old Office container: an .xls is read; an old .doc or a password-protected document gets advice.
fn office_binary(bytes: &[u8]) -> Result<ParsedImport> {
    // Stream names in the container are UTF-16.
    let has = |name: &str| {
        let pat: Vec<u8> = name.encode_utf16().flat_map(u16::to_le_bytes).collect();
        bytes.windows(pat.len()).any(|w| w == pat.as_slice())
    };
    if has("EncryptedPackage") {
        return Err(Error::Import(tr(
            "这个 Office 文件设置了打开密码，暂不支持。请在 Word、Excel 或 WPS 里去掉密码，另存一份后再导入",
            "This Office file needs a password to open, which is not supported. Remove the password in Word, Excel or WPS, save a copy, then import that",
            "この Office ファイルは開くときにパスワードが必要なため、読み取れません。Word、Excel、WPS でパスワードを解除してコピーを保存し、それをインポートしてください",
        ).into()));
    }
    if has("WordDocument") {
        return Err(Error::Import(tr(
            "这是旧版 Word 文件（.doc），暂不支持。请在 Word 或 WPS 里另存为 .docx 后再导入",
            "This is an old Word file (.doc), which is not supported. Save it as .docx in Word or WPS, then import that",
            "旧形式の Word ファイル（.doc）は読み取れません。Word や WPS で .docx として保存してから、インポートしてください",
        ).into()));
    }
    xlsx::parse(bytes)
}

/// Parse already-decoded text (UTF-8 without BOM is not required).
pub fn parse_text(text: &str, hint: Option<Source>) -> Result<ParsedImport> {
    let t = text.trim_start_matches('\u{feff}').trim_start();
    if t.starts_with("-----BEGIN PGP") {
        return Err(Error::Import(tr(
            "这是加密的导出文件（PGP），暂不支持。请在 Proton Pass 里改用未加密的 JSON 或 CSV 重新导出",
            "This is an encrypted export file (PGP), which is not supported yet. In Proton Pass, export again as unencrypted JSON or CSV",
            "暗号化されたエクスポートファイル（PGP）です。現在は未対応です。Proton Pass で暗号化されていない JSON または CSV として再エクスポートしてください",
        ).into()));
    }
    if t.starts_with("***5642bee8-a5ff-11dc-8314-0800200c9a66***") {
        return Err(Error::Import(tr(
            "这是 1Password 的 1PIF 旧格式，暂不支持。请在 1Password 里导出为 1PUX 或 CSV",
            "This is the old 1Password 1PIF format, which is not supported. In 1Password, export as 1PUX or CSV",
            "1Password の旧形式 1PIF は未対応です。1Password で 1PUX または CSV としてエクスポートしてください",
        ).into()));
    }
    if t.starts_with('{') {
        return json_formats::parse(t);
    }
    if t.starts_with('<') {
        return keepass_xml::parse(t);
    }
    csv_formats::parse(t, hint)
}

// ---------- encrypted backup ----------

const BACKUP_FORMAT: &str = "100pass-backup-v1";

#[derive(Serialize, Deserialize)]
struct Backup {
    format: String,
    kdf: KdfParams,
    salt: String,
    data: String,
}

fn backup_key(password: &str, salt: &[u8], kdf: KdfParams) -> Result<SecretKey> {
    // Reuse the 2SKD derivation with an all-zero account key, so only the backup password matters.
    let ak = crate::account_key::AccountKey::zero_for_backup();
    Ok(crypto::derive_keys(password, &ak, salt, kdf)?.unlock)
}

pub fn export_backup(items: &[&Item], password: &str, kdf: KdfParams) -> Result<String> {
    crate::vault::validate_master_password(password)?;
    let mut salt = [0u8; 16];
    fill_random(&mut salt);
    let key = backup_key(password, &salt, kdf)?;
    let json = zeroize::Zeroizing::new(serde_json::to_vec(items)?);
    let ct = crypto::seal(&key, &json, BACKUP_FORMAT.as_bytes())?;
    let b64 = data_encoding::BASE64;
    Ok(serde_json::to_string_pretty(&Backup {
        format: BACKUP_FORMAT.into(),
        kdf,
        salt: b64.encode(&salt),
        data: b64.encode(&ct),
    })?)
}

pub fn import_backup(text: &str, password: &str) -> Result<Vec<Item>> {
    let b: Backup = serde_json::from_str(text)?;
    if b.format != BACKUP_FORMAT {
        return Err(Error::Import(
            tr("not a 100pass backup", "Not a 100Pass backup file", "100Pass のバックアップファイルではありません").into(),
        ));
    }
    let b64 = data_encoding::BASE64;
    let salt = b64
        .decode(b.salt.as_bytes())
        .map_err(|e| Error::Import(e.to_string()))?;
    let ct = b64
        .decode(b.data.as_bytes())
        .map_err(|e| Error::Import(e.to_string()))?;
    let key = backup_key(password, &salt, b.kdf)?;
    let json = zeroize::Zeroizing::new(
        crypto::open(&key, &ct, BACKUP_FORMAT.as_bytes()).map_err(|_| Error::WrongPassword)?,
    );
    Ok(serde_json::from_slice(&json)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::fixtures;

    #[test]
    fn backup_roundtrip() {
        let item = Item {
            id: "1".into(),
            created_at: 0,
            updated_at: 0,
            trashed_at: None,
            password_changed_at: None,
            data: ItemData {
                title: "SuperSecretTitle".into(),
                password: "p".into(),
                ..Default::default()
            },
        };
        let s =
            export_backup(&[&item], "backup password", KdfParams::insecure_for_tests()).unwrap();
        assert!(!s.contains("SuperSecretTitle"));
        let back = import_backup(&s, "backup password").unwrap();
        assert_eq!(back[0].data.password, "p");
        assert!(import_backup(&s, "wrong password").is_err());
    }

    fn titles(p: &ParsedImport) -> Vec<&str> {
        p.items.iter().map(|i| i.title.as_str()).collect()
    }

    #[test]
    fn documents_are_recognised_from_their_content() {
        let xlsx = fixtures::xlsx(&[("S", vec![vec!["名称", "账号", "密码"], vec!["表格里的", "a", "b"]])]);
        let docx = fixtures::docx(&fixtures::para("文档里的 账号：a 密码：b"));
        let pdf = fixtures::pdf(&[vec![(50.0, 800.0, "PDF里的 账号：a 密码：b")]], None);
        for (bytes, source, title) in
            [(xlsx, Source::Excel, "表格里的"), (docx, Source::Word, "文档里的"), (pdf, Source::Pdf, "PDF里的")]
        {
            // Whatever source was picked in the list: the file says what it is.
            let p = parse_file(&bytes, Some(Source::Bitwarden)).unwrap();
            assert_eq!((p.source, titles(&p)), (Some(source), vec![title]));
        }
        let other = parse_file(&fixtures::zip(&[("notes.txt", "x".into())]), None).unwrap_err().to_string();
        assert!(other.contains(".docx") && other.contains(".xlsx"), "{other}");
    }

    #[test]
    fn old_and_password_protected_office_files_say_what_to_do() {
        let ole = |stream: &str| {
            let mut b = vec![0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
            b.extend(std::iter::repeat_n(0u8, 64));
            b.extend(stream.encode_utf16().flat_map(u16::to_le_bytes));
            b
        };
        let doc = parse_file(&ole("WordDocument"), None).unwrap_err().to_string();
        assert!(doc.contains(".docx"), "{doc}");
        let locked = parse_file(&ole("EncryptedPackage"), None).unwrap_err().to_string();
        assert!(locked.contains("密码"), "{locked}");
    }

    #[test]
    fn text_notes_with_labels_import_and_csv_still_comes_first() {
        let p = parse_file("CSDN\n账号：zs\n密码：pw\n".as_bytes(), None).unwrap();
        assert_eq!((p.source, titles(&p)), (Some(Source::Text), vec!["CSDN"]));
        let p = parse_file(b"name,url,username,password\nA,a.com,u,p\n", None).unwrap();
        assert_eq!(p.source, Some(Source::Chrome));
        // Neither a CSV nor accounts written as labels: the CSV message, which names the columns it looks for.
        assert!(parse_file(b"just some text\nwith no columns\n", None).unwrap_err().to_string().contains("CSV"));
    }

    #[test]
    fn kdbx_and_encrypted_inputs_get_clear_errors() {
        let kdbx = [0x03u8, 0xD9, 0xA2, 0x9A, 0x67, 0xFB, 0x4B, 0xB5];
        assert!(
            parse_file(&kdbx, None)
                .unwrap_err()
                .to_string()
                .contains(".kdbx")
        );
        assert!(parse_text("-----BEGIN PGP MESSAGE-----\n", None).is_err());
        let bw = r#"{"encrypted":true,"data":"2.abc"}"#;
        assert!(
            parse_text(bw, None)
                .unwrap_err()
                .to_string()
                .contains("加密")
        );
    }
}
