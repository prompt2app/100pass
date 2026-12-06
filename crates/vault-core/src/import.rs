//! Import from other password managers, plus the encrypted 100pass backup format.
//!
//! Every parser returns plain `ItemData` plus human-readable warnings. Rows that
//! cannot be read are counted in `failed_rows` instead of aborting the whole file.

mod csv_formats;
mod json_formats;
mod keepass_xml;
mod onepux;
pub mod plan;
mod text;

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

const KDBX_SIGNATURE: [u8; 4] = [0x03, 0xD9, 0xA2, 0x9A];
const ZIP_SIGNATURE: [u8; 4] = [0x50, 0x4B, 0x03, 0x04];

/// Parse the raw bytes of an export file. `hint` is the source the user picked;
/// it only matters when the content does not identify itself.
pub fn parse_file(bytes: &[u8], hint: Option<Source>) -> Result<ParsedImport> {
    if bytes.starts_with(&ZIP_SIGNATURE) {
        return onepux::parse(bytes);
    }
    if bytes.starts_with(&KDBX_SIGNATURE) {
        return Err(Error::Import(tr(
            "这是加密的 KeePass 数据库（.kdbx）。请在 KeePass 里改用「导出」→ XML 或 CSV（不加密）后再导入",
            "This is an encrypted KeePass database (.kdbx). In KeePass, export it as XML or CSV without encryption, then import that file",
            "暗号化された KeePass データベース（.kdbx）です。KeePass で「エクスポート」→ XML または CSV（暗号化なし）を選んでから、インポートしてください",
        ).into()));
    }
    parse_text(&text::decode(bytes)?, hint)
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
