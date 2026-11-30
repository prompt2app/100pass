//! Import from other password managers and encrypted backup export/import.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::crypto::{self, KdfParams, SecretKey, fill_random};
use crate::error::{Error, Result};
use crate::model::{Field, Item, ItemData, ItemKind};

/// Import a CSV export. Columns are recognised by header name, which covers
/// Chrome / Edge, Firefox, Bitwarden, 1Password, KeePassXC and most other tools.
pub fn parse_csv(text: &str) -> Result<Vec<ItemData>> {
    let text = text.trim_start_matches('\u{feff}');
    let mut rdr = csv::ReaderBuilder::new().flexible(true).from_reader(text.as_bytes());
    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| Error::Import(e.to_string()))?
        .iter()
        .map(|h| h.trim().to_lowercase().replace([' ', '-'], "_"))
        .collect();
    let col = |names: &[&str]| headers.iter().position(|h| names.contains(&h.as_str()));
    let c_title = col(&["name", "title", "account", "login_name", "网站名称", "名称"]);
    let c_url = col(&["url", "login_uri", "website", "web_site", "uri", "urls", "网址"]);
    let c_user = col(&["username", "login_username", "user", "login", "email", "用户名"]);
    let c_pass = col(&["password", "login_password", "pass", "密码"]);
    let c_totp = col(&["totp", "login_totp", "otpauth", "otp", "one_time_password"]);
    let c_notes = col(&["note", "notes", "extra", "comments", "备注"]);
    let c_fav = col(&["favorite", "fav"]);
    let c_tags = col(&["tags", "folder", "group", "grouping"]);
    let c_type = col(&["type"]);
    if c_pass.is_none() && c_notes.is_none() {
        return Err(Error::Import("unrecognised CSV: no password or notes column".into()));
    }
    let mut out = vec![];
    for rec in rdr.records() {
        let rec = rec.map_err(|e| Error::Import(e.to_string()))?;
        let get = |c: Option<usize>| c.and_then(|i| rec.get(i)).unwrap_or("").trim().to_string();
        let url = get(c_url);
        let mut title = get(c_title);
        if title.is_empty() {
            title = crate::url::host_of(&url).unwrap_or_default();
        }
        let password = get(c_pass);
        let kind = match get(c_type).to_lowercase().as_str() {
            "note" | "securenote" | "secure_note" => ItemKind::Note,
            _ if password.is_empty() && url.is_empty() && !get(c_notes).is_empty() => ItemKind::Note,
            _ => ItemKind::Login,
        };
        let tags: Vec<String> = get(c_tags)
            .split([',', '/', '\\'])
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty() && t != "Root" && t != "根")
            .collect();
        let d = ItemData {
            kind,
            title,
            username: get(c_user),
            password,
            urls: url.split(',').map(|u| u.trim().to_string()).filter(|u| !u.is_empty()).collect(),
            totp: get(c_totp),
            notes: get(c_notes),
            tags,
            favorite: matches!(get(c_fav).to_lowercase().as_str(), "1" | "true" | "yes"),
            ..Default::default()
        };
        if d.title.is_empty() && d.username.is_empty() && d.password.is_empty() && d.notes.is_empty() {
            continue;
        }
        out.push(d);
    }
    Ok(out)
}

/// Import an unencrypted Bitwarden JSON export.
pub fn parse_bitwarden_json(text: &str) -> Result<Vec<ItemData>> {
    let v: Value = serde_json::from_str(text)?;
    if v.get("encrypted").and_then(Value::as_bool) == Some(true) {
        return Err(Error::Import("encrypted Bitwarden exports are not supported; export as unencrypted JSON".into()));
    }
    let folders: std::collections::HashMap<String, String> = v["folders"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|f| Some((f["id"].as_str()?.to_string(), f["name"].as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let s = |x: &Value| x.as_str().unwrap_or("").to_string();
    let mut out = vec![];
    for it in v["items"].as_array().ok_or_else(|| Error::Import("no items".into()))? {
        let mut d = ItemData {
            title: s(&it["name"]),
            notes: s(&it["notes"]),
            favorite: it["favorite"].as_bool().unwrap_or(false),
            ..Default::default()
        };
        if let Some(f) = it["folderId"].as_str().and_then(|id| folders.get(id)) {
            d.tags.push(f.clone());
        }
        for f in it["fields"].as_array().into_iter().flatten() {
            d.fields.push(Field { name: s(&f["name"]), value: s(&f["value"]), secret: f["type"].as_i64() == Some(1) });
        }
        match it["type"].as_i64() {
            Some(1) => {
                let l = &it["login"];
                d.kind = ItemKind::Login;
                d.username = s(&l["username"]);
                d.password = s(&l["password"]);
                d.totp = s(&l["totp"]);
                d.urls = l["uris"].as_array().into_iter().flatten().map(|u| s(&u["uri"])).filter(|u| !u.is_empty()).collect();
            }
            Some(3) => {
                let c = &it["card"];
                d.kind = ItemKind::Card;
                for (k, name, secret) in [
                    ("cardholderName", "cardholder", false),
                    ("number", "number", true),
                    ("expMonth", "exp_month", false),
                    ("expYear", "exp_year", false),
                    ("code", "cvv", true),
                    ("brand", "brand", false),
                ] {
                    let val = s(&c[k]);
                    if !val.is_empty() {
                        d.fields.insert(0, Field { name: name.into(), value: val, secret });
                    }
                }
            }
            Some(4) => {
                d.kind = ItemKind::Identity;
                if let Some(obj) = it["identity"].as_object() {
                    for (k, val) in obj {
                        if let Some(val) = val.as_str().filter(|x| !x.is_empty()) {
                            d.fields.push(Field { name: k.clone(), value: val.into(), secret: false });
                        }
                    }
                }
            }
            _ => d.kind = ItemKind::Note,
        }
        out.push(d);
    }
    Ok(out)
}

/// Detect the format from the content and parse it.
pub fn parse_any(text: &str) -> Result<Vec<ItemData>> {
    let t = text.trim_start_matches('\u{feff}').trim_start();
    if t.starts_with('{') {
        let v: Value = serde_json::from_str(t)?;
        if v.get("format").and_then(Value::as_str) == Some(BACKUP_FORMAT) {
            return Err(Error::Import("this is an encrypted 100pass backup; use restore backup".into()));
        }
        parse_bitwarden_json(t)
    } else {
        parse_csv(t)
    }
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
        return Err(Error::Import("not a 100pass backup".into()));
    }
    let b64 = data_encoding::BASE64;
    let salt = b64.decode(b.salt.as_bytes()).map_err(|e| Error::Import(e.to_string()))?;
    let ct = b64.decode(b.data.as_bytes()).map_err(|e| Error::Import(e.to_string()))?;
    let key = backup_key(password, &salt, b.kdf)?;
    let json = zeroize::Zeroizing::new(crypto::open(&key, &ct, BACKUP_FORMAT.as_bytes()).map_err(|_| Error::WrongPassword)?);
    Ok(serde_json::from_slice(&json)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_csv() {
        let csv = "name,url,username,password,note\nGitHub,https://github.com/login,scott,pw,\n,https://a.com,u,p,hi\n";
        let v = parse_csv(csv).unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].title, "GitHub");
        assert_eq!(v[1].title, "a.com");
        assert_eq!(v[1].notes, "hi");
    }

    #[test]
    fn bitwarden_csv_and_json() {
        let csv = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
                   Work,1,login,Jira,,,0,https://jira.x.com,me,secret,JBSWY3DPEHPK3PXP\n,,note,Memo,text,,0,,,,\n";
        let v = parse_csv(csv).unwrap();
        assert_eq!(v[0].tags, vec!["Work"]);
        assert!(v[0].favorite);
        assert_eq!(v[0].totp, "JBSWY3DPEHPK3PXP");
        assert_eq!(v[1].kind, ItemKind::Note);

        let json = r#"{"encrypted":false,"folders":[{"id":"f1","name":"Bank"}],"items":[
            {"type":1,"name":"A","folderId":"f1","favorite":false,"login":{"username":"u","password":"p","uris":[{"uri":"https://a.com"}]}},
            {"type":3,"name":"Visa","card":{"number":"4111111111111111","code":"123"}}]}"#;
        let v = parse_any(json).unwrap();
        assert_eq!(v[0].urls, vec!["https://a.com"]);
        assert_eq!(v[0].tags, vec!["Bank"]);
        assert_eq!(v[1].kind, ItemKind::Card);
        assert!(v[1].fields.iter().any(|f| f.name == "cvv" && f.secret));
    }

    #[test]
    fn backup_roundtrip() {
        let item = Item {
            id: "1".into(),
            created_at: 0,
            updated_at: 0,
            trashed_at: None,
            password_changed_at: None,
            data: ItemData { title: "SuperSecretTitle".into(), password: "p".into(), ..Default::default() },
        };
        let s = export_backup(&[&item], "backup password", KdfParams::insecure_for_tests()).unwrap();
        assert!(!s.contains("SuperSecretTitle"));
        let back = import_backup(&s, "backup password").unwrap();
        assert_eq!(back[0].data.password, "p");
        assert!(import_backup(&s, "wrong password").is_err());
    }
}
