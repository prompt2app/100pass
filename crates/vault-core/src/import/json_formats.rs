//! JSON exports: Bitwarden, Proton Pass and Enpass. Detected by structure, not file name.

use std::collections::HashMap;

use serde_json::Value;

use super::{ParsedImport, Source};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};
use crate::model::{Field, ItemData, ItemKind};

pub fn parse(text: &str) -> Result<ParsedImport> {
    let v: Value = serde_json::from_str(text).map_err(|_| {
        Error::Import(
            tr(
                "JSON 文件无法解析（可能不完整，或不是密码管理器的导出文件）",
                "The JSON file could not be read (it may be incomplete, or not a password manager export)",
                "JSON ファイルを読み取れません（不完全か、パスワードマネージャーのエクスポートファイルではない可能性があります）",
            )
            .into(),
        )
    })?;
    if v.get("encrypted").and_then(Value::as_bool) == Some(true) {
        return Err(Error::Import(tr(
            "这是加密的 Bitwarden 导出，暂不支持。请在 Bitwarden 网页版「导出」时选择「未加密的 .json」",
            "This is an encrypted Bitwarden export, which is not supported yet. In the Bitwarden web app, choose \"Export\" and select \"Unencrypted .json\"",
            "暗号化された Bitwarden のエクスポートは未対応です。Bitwarden の Web 版で「エクスポート」の際に「暗号化されていない .json」を選んでください",
        ).into()));
    }
    if v.get("vaults").is_some() {
        return proton(&v);
    }
    let items = v["items"]
        .as_array()
        .ok_or_else(|| {
            Error::Import(tr(
                "JSON 里没有 items，不是已知的密码管理器导出文件",
                "The JSON has no items, so it is not a known password manager export",
                "JSON に items がありません。対応しているパスワードマネージャーのエクスポートファイルではありません",
            ).into())
        })?;
    if items.iter().any(|i| i["category"].is_string()) {
        enpass(&v)
    } else {
        bitwarden(&v)
    }
}

fn str_of(x: &Value) -> String {
    x.as_str().unwrap_or("").to_string()
}

/// Non-string JSON values are kept as their compact JSON text rather than dropped.
fn value_text(x: &Value) -> String {
    match x {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn truthy(x: &Value) -> bool {
    match x {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_i64().unwrap_or(0) != 0,
        Value::String(s) => matches!(s.as_str(), "1" | "true"),
        _ => false,
    }
}

fn bitwarden(v: &Value) -> Result<ParsedImport> {
    let mut out = ParsedImport {
        source: Some(Source::Bitwarden),
        ..Default::default()
    };
    let folders: HashMap<String, String> = v["folders"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|f| {
                    Some((
                        f["id"].as_str()?.to_string(),
                        f["name"].as_str()?.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    for it in v["items"].as_array().into_iter().flatten() {
        let mut d = ItemData {
            title: str_of(&it["name"]),
            notes: str_of(&it["notes"]),
            favorite: it["favorite"].as_bool().unwrap_or(false),
            ..Default::default()
        };
        if let Some(f) = it["folderId"].as_str().and_then(|id| folders.get(id)) {
            d.tags.push(f.clone());
        }
        if !it["deletedDate"].is_null() {
            d.tags.push(tr("回收站", "Trash", "ゴミ箱").into());
        }
        let mut custom = vec![];
        for f in it["fields"].as_array().into_iter().flatten() {
            custom.push(Field {
                name: str_of(&f["name"]),
                value: str_of(&f["value"]),
                secret: f["type"].as_i64() == Some(1),
            });
        }
        match it["type"].as_i64() {
            Some(1) => {
                let l = &it["login"];
                d.kind = ItemKind::Login;
                d.username = str_of(&l["username"]);
                d.password = str_of(&l["password"]);
                d.totp = str_of(&l["totp"]);
                d.urls = l["uris"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|u| str_of(&u["uri"]))
                    .filter(|u| !u.is_empty())
                    .collect();
                if l["fido2Credentials"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
                {
                    out.warnings.push(trf(
                        "「{name}」含通行密钥（passkey），无法导入，请在原软件里保留",
                        "“{name}” contains a passkey, which cannot be imported. Keep it in the original app",
                        "「{name}」にはパスキー（passkey）が含まれているため、インポートできません。元のアプリに残してください",
                        &[("name", &d.title)],
                    ));
                }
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
                    let val = str_of(&c[k]);
                    if !val.is_empty() {
                        d.fields.push(Field {
                            name: name.into(),
                            value: val,
                            secret,
                        });
                    }
                }
            }
            Some(4) => {
                d.kind = ItemKind::Identity;
                for (k, val) in it["identity"].as_object().into_iter().flatten() {
                    if let Some(val) = val.as_str().filter(|x| !x.is_empty()) {
                        d.fields.push(Field {
                            name: k.clone(),
                            value: val.into(),
                            secret: false,
                        });
                    }
                }
            }
            Some(2) => d.kind = ItemKind::Note,
            other => {
                d.kind = ItemKind::Note;
                out.warnings.push(trf(
                    "「{name}」的类型 {kind} 不认识，已作为备注导入",
                    "“{name}” has an unknown type {kind}, so it was imported as a note",
                    "「{name}」の種類 {kind} は不明のため、メモとして読み込みました",
                    &[("name", &d.title), ("kind", &format!("{other:?}"))],
                ));
            }
        }
        d.fields.extend(custom);
        out.items.push(d);
    }
    Ok(out)
}

fn proton(v: &Value) -> Result<ParsedImport> {
    let mut out = ParsedImport {
        source: Some(Source::ProtonPass),
        ..Default::default()
    };
    let vaults: Vec<&Value> = match &v["vaults"] {
        Value::Object(m) => m.values().collect(),
        Value::Array(a) => a.iter().collect(),
        _ => vec![],
    };
    for vault in vaults {
        let vault_name = str_of(&vault["name"]);
        for item in vault["items"].as_array().into_iter().flatten() {
            let data = &item["data"];
            let meta = &data["metadata"];
            let c = &data["content"];
            let mut d = ItemData {
                title: str_of(&meta["name"]),
                notes: str_of(&meta["note"]),
                ..Default::default()
            };
            if !vault_name.is_empty() {
                d.tags.push(vault_name.clone());
            }
            if matches!(value_text(&item["state"]).as_str(), "2") {
                d.tags.push(tr("回收站", "Trash", "ゴミ箱").into());
            }
            match data["type"].as_str().unwrap_or("") {
                "login" => {
                    d.kind = ItemKind::Login;
                    d.username = str_of(&c["itemUsername"]);
                    if d.username.is_empty() {
                        d.username = str_of(&c["itemEmail"]);
                    }
                    d.password = str_of(&c["password"]);
                    d.totp = str_of(&c["totpUri"]);
                    d.urls = c["urls"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(str_of)
                        .filter(|u| !u.is_empty())
                        .collect();
                }
                "creditCard" | "creditcard" => {
                    d.kind = ItemKind::Card;
                    for (k, name, secret) in [
                        ("cardholderName", "cardholder", false),
                        ("number", "number", true),
                        ("verificationNumber", "cvv", true),
                        ("expirationDate", "expiry", false),
                        ("pin", "pin", true),
                    ] {
                        let val = str_of(&c[k]);
                        if !val.is_empty() {
                            d.fields.push(Field {
                                name: name.into(),
                                value: val,
                                secret,
                            });
                        }
                    }
                }
                "identity" => {
                    d.kind = ItemKind::Identity;
                    for (k, val) in c.as_object().into_iter().flatten() {
                        let s = value_text(val);
                        if !s.is_empty() {
                            d.fields.push(Field {
                                name: k.clone(),
                                value: s,
                                secret: false,
                            });
                        }
                    }
                }
                other => {
                    // "note", "alias" and unknown types: keep every string field.
                    d.kind = if other == "alias" {
                        ItemKind::Login
                    } else {
                        ItemKind::Note
                    };
                    if other == "alias" {
                        d.username = str_of(&c["itemEmail"]);
                    }
                    for (k, val) in c.as_object().into_iter().flatten() {
                        let s = value_text(val);
                        if !s.is_empty() && k != "itemEmail" {
                            d.fields.push(Field {
                                name: k.clone(),
                                value: s,
                                secret: false,
                            });
                        }
                    }
                }
            }
            for ef in item["data"]["extraFields"].as_array().into_iter().flatten() {
                let name = str_of(&ef["fieldName"]);
                let value = ef["data"]["content"]
                    .as_str()
                    .or_else(|| ef["data"]["totpUri"].as_str())
                    .unwrap_or("")
                    .to_string();
                if value.is_empty() {
                    continue;
                }
                if str_of(&ef["type"]) == "totp" && d.totp.is_empty() {
                    d.totp = value;
                } else {
                    let secret = str_of(&ef["type"]) == "hidden";
                    d.fields.push(Field {
                        name: if name.is_empty() {
                            tr("字段", "Field", "フィールド").into()
                        } else {
                            name
                        },
                        value,
                        secret,
                    });
                }
            }
            if d.title.is_empty() {
                d.title = d
                    .urls
                    .first()
                    .and_then(|u| crate::url::host_of(u))
                    .unwrap_or_else(|| tr("未命名", "Untitled", "無題").into());
            }
            out.items.push(d);
        }
    }
    Ok(out)
}

fn enpass(v: &Value) -> Result<ParsedImport> {
    let mut out = ParsedImport {
        source: Some(Source::Enpass),
        ..Default::default()
    };
    let folders: HashMap<String, String> = v["folders"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|f| {
                    Some((
                        f["uuid"].as_str()?.to_string(),
                        f["title"].as_str()?.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    for it in v["items"].as_array().into_iter().flatten() {
        let mut d = ItemData {
            title: str_of(&it["title"]),
            notes: str_of(&it["note"]),
            favorite: truthy(&it["favorite"]),
            ..Default::default()
        };
        d.kind = match str_of(&it["category"]).to_lowercase().as_str() {
            "login" | "password" => ItemKind::Login,
            "note" => ItemKind::Note,
            "creditcard" | "credit_card" | "card" | "bank_card" | "bankcard" => ItemKind::Card,
            "identity" => ItemKind::Identity,
            _ => ItemKind::Note,
        };
        for fid in it["folders"].as_array().into_iter().flatten() {
            if let Some(name) = fid.as_str().and_then(|id| folders.get(id)) {
                d.tags.push(name.clone());
            }
        }
        if truthy(&it["trashed"]) {
            d.tags.push(tr("回收站", "Trash", "ゴミ箱").into());
        }
        if truthy(&it["archived"]) {
            d.tags.push(tr("已归档", "Archived", "アーカイブ済み").into());
        }
        for f in it["fields"].as_array().into_iter().flatten() {
            let value = value_text(&f["value"]);
            if value.is_empty() {
                continue;
            }
            let ftype = str_of(&f["type"]).to_lowercase();
            let label = str_of(&f["label"]);
            match ftype.as_str() {
                "username" if d.username.is_empty() => d.username = value,
                "password" if d.password.is_empty() => d.password = value,
                "url" | "website" => d.urls.push(value),
                "totp" if d.totp.is_empty() => d.totp = value,
                _ => {
                    let name = if label.is_empty() {
                        ftype.clone()
                    } else {
                        label
                    };
                    let secret = truthy(&f["sensitive"]) || ftype == "password";
                    d.fields.push(Field {
                        name,
                        value,
                        secret,
                    });
                }
            }
        }
        out.items.push(d);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitwarden_json_types_folders_and_trash() {
        let json = r#"{"encrypted":false,"folders":[{"id":"f1","name":"Bank"}],"items":[
            {"type":1,"name":"A","folderId":"f1","favorite":true,"login":{"username":"u","password":"p","uris":[{"uri":"https://a.com"}]}},
            {"type":3,"name":"Visa","card":{"number":"4111111111111111","code":"123"},"deletedDate":"2026-01-01T00:00:00Z"},
            {"type":4,"name":"Me","identity":{"firstName":"S","email":"s@x.y"}},
            {"type":2,"name":"Note","notes":"hello","fields":[{"name":"k","value":"v","type":1}]},
            {"type":1,"name":"Key","login":{"username":"u","password":"p","fido2Credentials":[{}]}}
        ]}"#;
        let p = parse(json).unwrap();
        assert_eq!(p.source, Some(Source::Bitwarden));
        assert_eq!(p.items[0].urls, vec!["https://a.com"]);
        assert_eq!(p.items[0].tags, vec!["Bank"]);
        assert!(p.items[0].favorite);
        assert_eq!(p.items[1].kind, ItemKind::Card);
        assert!(
            p.items[1]
                .fields
                .iter()
                .any(|f| f.name == "cvv" && f.secret)
        );
        assert!(p.items[1].tags.contains(&"回收站".to_string()));
        assert_eq!(p.items[2].kind, ItemKind::Identity);
        assert_eq!(p.items[3].fields[0].name, "k");
        assert!(
            p.warnings
                .iter()
                .any(|w| w.contains("Key") && w.contains("passkey"))
        );
    }

    #[test]
    fn proton_json_login_card_and_extra_fields() {
        let json = r#"{"version":"1","vaults":{"v1":{"name":"Personal","items":[
            {"state":1,"data":{"type":"login","metadata":{"name":"Shop","note":"n"},
              "content":{"itemUsername":"me","itemEmail":"me@x.y","password":"pw","urls":["https://shop.example"],"totpUri":"otpauth://totp/x?secret=AAA"},
              "extraFields":[{"fieldName":"PIN","type":"hidden","data":{"content":"1234"}}]}},
            {"state":1,"data":{"type":"creditCard","metadata":{"name":"Card"},"content":{"cardholderName":"S","number":"4111","verificationNumber":"999"}}},
            {"state":2,"data":{"type":"note","metadata":{"name":"Old"},"content":{}}}
        ]}}}"#;
        let p = parse(json).unwrap();
        assert_eq!(p.source, Some(Source::ProtonPass));
        assert_eq!(p.items.len(), 3);
        assert_eq!(p.items[0].username, "me");
        assert_eq!(p.items[0].urls, vec!["https://shop.example"]);
        assert!(p.items[0].totp.starts_with("otpauth://"));
        assert!(
            p.items[0]
                .fields
                .iter()
                .any(|f| f.name == "PIN" && f.secret)
        );
        assert_eq!(p.items[1].kind, ItemKind::Card);
        assert!(
            p.items[1]
                .fields
                .iter()
                .any(|f| f.name == "cvv" && f.secret)
        );
        assert!(p.items[2].tags.contains(&"回收站".to_string()));
    }

    #[test]
    fn enpass_json_fields_folders_and_categories() {
        let json = r#"{"folders":[{"uuid":"u1","title":"Work"}],"items":[
            {"title":"VPN","category":"login","favorite":1,"note":"keep","folders":["u1"],"trashed":0,
             "fields":[{"label":"Username","type":"username","value":"vpnuser","sensitive":0},
                       {"label":"Password","type":"password","value":"pw","sensitive":1},
                       {"label":"Website","type":"url","value":"https://vpn.example"},
                       {"label":"TOTP","type":"totp","value":"JBSWY3DPEHPK3PXP","sensitive":0},
                       {"label":"Account No","type":"text","value":"12345","sensitive":0}]},
            {"title":"Card","category":"creditcard","trashed":1,"fields":[{"label":"Number","type":"ccnumber","value":"4111","sensitive":1}]}
        ]}"#;
        let p = parse(json).unwrap();
        assert_eq!(p.source, Some(Source::Enpass));
        let v = &p.items[0];
        assert_eq!(v.kind, ItemKind::Login);
        assert_eq!(v.username, "vpnuser");
        assert_eq!(v.password, "pw");
        assert_eq!(v.urls, vec!["https://vpn.example"]);
        assert_eq!(v.totp, "JBSWY3DPEHPK3PXP");
        assert_eq!(v.tags, vec!["Work"]);
        assert!(v.favorite);
        assert!(v.fields.iter().any(|f| f.name == "Account No"));
        assert_eq!(p.items[1].kind, ItemKind::Card);
        assert!(p.items[1].tags.contains(&"回收站".to_string()));
        assert!(p.items[1].fields.iter().any(|f| f.secret));
    }

    #[test]
    fn broken_json_is_a_clear_error() {
        assert!(parse("{not json").is_err());
        assert!(
            parse(r#"{"encrypted":true,"data":"x"}"#)
                .unwrap_err()
                .to_string()
                .contains("加密")
        );
    }
}
