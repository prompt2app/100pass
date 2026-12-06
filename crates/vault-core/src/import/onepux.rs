//! 1Password `.1pux` export: a ZIP archive whose `export.data` entry is JSON.

use std::io::{Cursor, Read};

use serde_json::Value;

use super::{ParsedImport, Source};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};
use crate::model::{Field, ItemData, ItemKind};

/// Upper bound for the decompressed JSON, guarding against zip bombs.
const MAX_DATA_BYTES: u64 = 256 * 1024 * 1024;

pub fn parse(bytes: &[u8]) -> Result<ParsedImport> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| {
            Error::Import(tr(
                "1PUX 文件已损坏（不是有效的压缩包）",
                "The 1PUX file is damaged (it is not a valid archive)",
                "1PUX ファイルが破損しています（有効な圧縮ファイルではありません）",
            ).into())
        })?;
    let mut entry = match archive.by_name("export.data") {
        Ok(e) => e,
        Err(zip::result::ZipError::FileNotFound) => {
            return Err(Error::Import(tr(
                "压缩包里没有 export.data，不是 1Password 的 .1pux 导出文件",
                "The archive has no export.data file, so it is not a 1Password .1pux export",
                "アーカイブに export.data がありません。1Password の .1pux エクスポートファイルではありません",
            ).into()));
        }
        Err(_) => {
            return Err(Error::Import(tr(
                "无法读取 1PUX 里的数据（可能设置了压缩包密码，暂不支持）。请在 1Password 里导出不加密的 1PUX",
                "Could not read the data in the 1PUX file (it may be password-protected, which is not supported). In 1Password, export an unencrypted 1PUX",
                "1PUX のデータを読み取れません（アーカイブにパスワードが設定されている可能性があり、未対応です）。1Password で暗号化されていない 1PUX をエクスポートしてください",
            ).into()));
        }
    };
    let mut buf = Vec::new();
    entry
        .by_ref()
        .take(MAX_DATA_BYTES)
        .read_to_end(&mut buf)
        .map_err(|_| {
            Error::Import(tr(
                "1PUX 数据读取失败，文件可能已损坏",
                "Failed to read the 1PUX data; the file may be damaged",
                "1PUX のデータを読み取れませんでした。ファイルが破損している可能性があります",
            ).into())
        })?;
    let v: Value = serde_json::from_slice(&buf)
        .map_err(|_| {
            Error::Import(tr(
                "1PUX 里的 export.data 不是有效的 JSON",
                "export.data in the 1PUX file is not valid JSON",
                "1PUX の export.data は有効な JSON ではありません",
            ).into())
        })?;
    parse_data(&v)
}

fn str_of(x: &Value) -> String {
    x.as_str().unwrap_or("").to_string()
}

/// Section field values are objects such as {"string": ".."}, {"concealed": {"value": ..}},
/// {"totp": ".."}, {"email": {"email_address": ..}}. Flatten to text without dropping anything.
fn value_text(x: &Value) -> String {
    match x {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Object(m) if m.len() == 1 => {
            let inner = m.values().next().unwrap_or(&Value::Null);
            value_text(inner)
        }
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn parse_data(v: &Value) -> Result<ParsedImport> {
    let accounts = v["accounts"]
        .as_array()
        .ok_or_else(|| {
            Error::Import(tr(
                "1PUX 的数据结构不对（缺少 accounts）",
                "The 1PUX data structure is wrong (accounts is missing)",
                "1PUX のデータ構造が正しくありません（accounts がありません）",
            ).into())
        })?;
    let mut out = ParsedImport {
        source: Some(Source::OnePassword),
        ..Default::default()
    };
    for account in accounts {
        for vault in account["vaults"].as_array().into_iter().flatten() {
            let vault_name = str_of(&vault["attrs"]["name"]);
            for it in vault["items"].as_array().into_iter().flatten() {
                out.items
                    .push(convert_item(it, &vault_name, &mut out.warnings));
            }
        }
    }
    Ok(out)
}

fn convert_item(it: &Value, vault_name: &str, warnings: &mut Vec<String>) -> ItemData {
    let is_card = str_of(&it["categoryUuid"]) == "002";
    let ov = &it["overview"];
    let det = &it["details"];
    let mut d = ItemData {
        title: str_of(&ov["title"]),
        notes: str_of(&det["notesPlain"]),
        favorite: it["favIndex"].as_i64().unwrap_or(0) > 0,
        ..Default::default()
    };
    for u in ov["urls"].as_array().into_iter().flatten() {
        let url = str_of(&u["url"]);
        if !url.is_empty() && !d.urls.contains(&url) {
            d.urls.push(url);
        }
    }
    let main_url = str_of(&ov["url"]);
    if !main_url.is_empty() && !d.urls.contains(&main_url) {
        d.urls.insert(0, main_url);
    }
    for t in it["tags"].as_array().into_iter().flatten() {
        if let Some(t) = t.as_str() {
            d.tags.push(t.to_string());
        }
    }
    if !vault_name.is_empty() {
        d.tags.push(vault_name.to_string());
    }
    if it["trashed"].as_bool() == Some(true) {
        d.tags.push(tr("回收站", "Trash", "ゴミ箱").into());
    }
    if it["state"].as_str() == Some("archived") {
        d.tags.push(tr("已归档", "Archived", "アーカイブ済み").into());
    }

    for f in det["loginFields"].as_array().into_iter().flatten() {
        let value = str_of(&f["value"]);
        match str_of(&f["designation"]).as_str() {
            "username" => d.username = value,
            "password" => d.password = value,
            _ if !value.is_empty() => {
                let name = str_of(&f["name"]);
                d.fields.push(Field {
                    name: if name.is_empty() {
                        tr("字段", "Field", "フィールド").into()
                    } else {
                        name
                    },
                    value,
                    secret: false,
                });
            }
            _ => {}
        }
    }
    if d.password.is_empty() {
        d.password = str_of(&det["password"]);
    }

    for sec in det["sections"].as_array().into_iter().flatten() {
        let sec_title = str_of(&sec["title"]);
        for f in sec["fields"].as_array().into_iter().flatten() {
            let label = str_of(&f["title"]);
            let (kind, value) = match f["value"].as_object().and_then(|m| m.iter().next()) {
                Some((k, val)) => (k.as_str(), value_text(val)),
                None => ("", String::new()),
            };
            if value.is_empty() {
                continue;
            }
            if kind == "totp" {
                if d.totp.is_empty() {
                    d.totp = value;
                } else {
                    d.fields.push(Field {
                        name: label_or(&label, &sec_title, tr("一次性密码", "One-time password", "ワンタイムパスワード")),
                        value,
                        secret: false,
                    });
                }
                continue;
            }
            let secret = kind == "concealed" || kind == "creditCardNumber";
            // Card numbers and types get our own field names, whatever language the export used.
            let name = match (kind, str_of(&f["id"]).as_str()) {
                ("creditCardNumber", _) => "number".to_string(),
                ("creditCardType", _) => "brand".to_string(),
                // Card fields by 1Password's own ids: the titles are in the export's language (验证码, 有效期 ...).
                (_, "cvv") if is_card => "cvv".to_string(),
                (_, "expiry") if is_card => "expiry".to_string(),
                (_, "cardholder") if is_card => "cardholder".to_string(),
                (_, "pin") if is_card => "pin".to_string(),
                _ => label_or(&label, &sec_title, kind),
            };
            d.fields.push(Field {
                name,
                value,
                secret,
            });
        }
    }

    let category = str_of(&it["categoryUuid"]);
    d.kind = match category.as_str() {
        "001" | "005" => ItemKind::Login,
        "002" => ItemKind::Card,
        "003" => ItemKind::Note,
        "004" => ItemKind::Identity,
        _ => ItemKind::Note,
    };
    if category == "006" {
        warnings.push(trf(
            "「{name}」是文档类条目，文件内容未导入（其它信息已保留）",
            "“{name}” is a document item, so its file content was not imported (other details were kept)",
            "「{name}」はドキュメント項目のため、ファイルの内容は読み込まれていません（その他の情報は保持されています）",
            &[("name", &d.title)],
        ));
    }
    if d.title.is_empty() {
        d.title = d
            .urls
            .first()
            .and_then(|u| crate::url::host_of(u))
            .unwrap_or_else(|| tr("未命名", "Untitled", "無題").into());
    }
    d
}

fn label_or(label: &str, section: &str, fallback: &str) -> String {
    [label, section, fallback]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or(tr("字段", "Field", "フィールド"))
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_1pux(json: &str, name: &str) -> Vec<u8> {
        let mut zw = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zw.start_file(name, opts).unwrap();
        zw.write_all(json.as_bytes()).unwrap();
        zw.finish().unwrap().into_inner()
    }

    const SAMPLE: &str = r#"{"accounts":[{"vaults":[{"attrs":{"name":"Personal"},"items":[
      {"categoryUuid":"001","favIndex":1,"tags":["work"],
       "overview":{"title":"GitHub","url":"https://github.com","urls":[{"label":"website","url":"https://github.com"},{"label":"login","url":"https://gist.github.com"}]},
       "details":{"notesPlain":"recovery: 1-2","loginFields":[{"designation":"username","value":"scott","name":"username"},{"designation":"password","value":"pw1","name":"password"}],
         "sections":[{"title":"Security","fields":[{"title":"one-time password","value":{"totp":"otpauth://totp/GitHub?secret=ABC"}},{"title":"PIN","value":{"concealed":{"value":"4321"}}}]}]}},
      {"categoryUuid":"003","overview":{"title":"Wifi"},"details":{"notesPlain":"router pass","sections":[]}},
      {"categoryUuid":"002","overview":{"title":"Visa"},"details":{"sections":[{"title":"Card","fields":[{"title":"number","value":{"creditCardNumber":"4111111111111111"}},{"id":"cvv","title":"验证码","value":{"concealed":{"value":"123"}}}]}]}},
      {"categoryUuid":"004","overview":{"title":"Me"},"details":{"sections":[{"title":"Name","fields":[{"title":"first","value":{"string":"Scott"}}]}]}},
      {"categoryUuid":"001","trashed":true,"overview":{"title":"Old"},"details":{"loginFields":[{"designation":"username","value":"x"}]}},
      {"categoryUuid":"006","state":"archived","overview":{"title":"Passport scan"},"details":{}}
    ]}]}]}"#;

    #[test]
    fn maps_categories_logins_totp_and_tags() {
        let p = parse(&make_1pux(SAMPLE, "export.data")).unwrap();
        assert_eq!(p.source, Some(Source::OnePassword));
        assert_eq!(p.items.len(), 6);
        let gh = &p.items[0];
        assert_eq!(gh.kind, ItemKind::Login);
        assert_eq!(gh.username, "scott");
        assert_eq!(gh.password, "pw1");
        assert_eq!(
            gh.urls,
            vec!["https://github.com", "https://gist.github.com"]
        );
        assert_eq!(gh.totp, "otpauth://totp/GitHub?secret=ABC");
        assert!(gh.favorite);
        assert!(gh.tags.contains(&"Personal".to_string()) && gh.tags.contains(&"work".to_string()));
        assert!(
            gh.fields
                .iter()
                .any(|f| f.name == "PIN" && f.value == "4321" && f.secret)
        );
        assert_eq!(p.items[1].kind, ItemKind::Note);
        assert_eq!(p.items[1].notes, "router pass");
        assert_eq!(p.items[2].kind, ItemKind::Card);
        // The CVV is titled in the export's language (验证码); it gets our own name from its 1Password id.
        assert!(p.items[2].fields.iter().any(|f| f.name == "cvv" && f.value == "123" && f.secret));
        assert!(
            p.items[2]
                .fields
                .iter()
                .any(|f| f.value == "4111111111111111" && f.secret)
        );
        assert_eq!(p.items[3].kind, ItemKind::Identity);
        assert!(p.items[4].tags.contains(&"回收站".to_string()));
        assert!(p.items[5].tags.contains(&"已归档".to_string()));
        assert!(p.warnings.iter().any(|w| w.contains("Passport")));
    }

    #[test]
    fn rejects_zip_without_export_data_and_non_zip_content() {
        let other = make_1pux("{}", "readme.txt");
        assert!(
            parse(&other)
                .unwrap_err()
                .to_string()
                .contains("export.data")
        );
        assert!(parse(&[0x50, 0x4B, 0x03, 0x04, 0x00]).is_err());
    }

    #[test]
    fn invalid_json_inside_archive_is_an_error_not_a_panic() {
        assert!(parse(&make_1pux("{oops", "export.data")).is_err());
        assert!(
            parse(&make_1pux("{}", "export.data")).is_err(),
            "missing accounts"
        );
    }
}
