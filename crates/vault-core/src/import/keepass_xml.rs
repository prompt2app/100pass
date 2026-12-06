//! KeePass 2 / KeePassXC unencrypted XML export.
//!
//! The file is read into a small DOM first so that group paths, `History` entries (old
//! versions, which must not be imported as live items) and attachments are easy to tell apart.

use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use super::{ParsedImport, Source};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};
use crate::model::{Field, ItemData, ItemKind};

#[derive(Default)]
struct Node {
    name: String,
    attrs: Vec<(String, String)>,
    text: String,
    children: Vec<Node>,
}

impl Node {
    fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|c| c.name == name)
    }

    fn child_text(&self, name: &str) -> String {
        self.child(name).map(|c| c.text.clone()).unwrap_or_default()
    }

    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

fn xml_err(e: impl std::fmt::Display) -> Error {
    Error::Import(trf(
        "XML 格式错误：{e}",
        "XML format error: {e}",
        "XML の形式エラー：{e}",
        &[("e", &e.to_string())],
    ))
}

fn node_from(e: &BytesStart) -> Result<Node> {
    let mut attrs = vec![];
    for a in e.attributes().flatten() {
        let key: &str = a.key.as_ref();
        let key = key.to_owned();
        let value = a
            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
            .map_err(xml_err)?
            .into_owned();
        attrs.push((key, value));
    }
    let name = e.name();
    let name: &str = name.as_ref();
    Ok(Node {
        name: name.to_owned(),
        attrs,
        ..Default::default()
    })
}

fn build(text: &str) -> Result<Node> {
    let mut reader = Reader::from_str(text);
    // Index 0 is a virtual document node.
    let mut stack: Vec<Node> = vec![Node::default()];
    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => stack.push(node_from(&e)?),
            Event::Empty(e) => {
                let n = node_from(&e)?;
                if let Some(top) = stack.last_mut() {
                    top.children.push(n);
                }
            }
            Event::End(_) => {
                if stack.len() > 1 {
                    let n = stack.pop().unwrap_or_default();
                    if let Some(top) = stack.last_mut() {
                        top.children.push(n);
                    }
                }
            }
            Event::Text(t) => {
                let s = quick_xml::escape::unescape(&t).map_err(xml_err)?;
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&s);
                }
            }
            Event::GeneralRef(r) => {
                let ch = match r.resolve_char_ref().map_err(xml_err)? {
                    Some(c) => c,
                    None => match &*r {
                        "amp" => '&',
                        "lt" => '<',
                        "gt" => '>',
                        "quot" => '"',
                        "apos" => '\'',
                        other => {
                            return Err(Error::Import(trf(
                                "XML 里有不认识的实体 &{other};",
                                "The XML contains an unknown entity &{other};",
                                "XML に未知のエンティティ &{other}; があります",
                                &[("other", other)],
                            )));
                        }
                    },
                };
                if let Some(top) = stack.last_mut() {
                    top.text.push(ch);
                }
            }
            Event::CData(c) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&c);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    // Close anything left open by a truncated file, then return the document node.
    while stack.len() > 1 {
        let n = stack.pop().unwrap_or_default();
        if let Some(top) = stack.last_mut() {
            top.children.push(n);
        }
    }
    stack.pop().ok_or_else(|| Error::Import(tr("XML 为空", "The XML is empty", "XML が空です").into()))
}

pub fn parse(text: &str) -> Result<ParsedImport> {
    let doc = build(text)?;
    let kp = doc.child("KeePassFile").ok_or_else(|| {
        Error::Import(tr(
            "这个 XML 不是 KeePass 的导出文件（缺少 KeePassFile）",
            "This XML is not a KeePass export (KeePassFile is missing)",
            "この XML は KeePass のエクスポートファイルではありません（KeePassFile がありません）",
        ).into())
    })?;
    let top = kp
        .child("Root")
        .and_then(|r| r.child("Group"))
        .ok_or_else(|| {
            Error::Import(tr(
                "KeePass XML 里没有根分组",
                "The KeePass XML has no root group",
                "KeePass XML にルートグループがありません",
            ).into())
        })?;
    let mut out = ParsedImport {
        source: Some(Source::KeePass),
        ..Default::default()
    };
    walk(top, &mut vec![], false, true, &mut out);
    Ok(out)
}

fn walk(group: &Node, path: &mut Vec<String>, trashed: bool, top: bool, out: &mut ParsedImport) {
    let mut trashed_here = trashed;
    let mut pushed = false;
    if !top {
        let name = group.child_text("Name");
        if name == "Recycle Bin" || name == "回收站" || name == "ごみ箱" {
            trashed_here = true;
        } else if !name.is_empty() {
            path.push(name);
            pushed = true;
        }
    }
    for child in &group.children {
        match child.name.as_str() {
            "Entry" => entry(child, path, trashed_here, out),
            "Group" => walk(child, path, trashed_here, false, out),
            _ => {}
        }
    }
    if pushed {
        path.pop();
    }
}

fn entry(e: &Node, path: &[String], trashed: bool, out: &mut ParsedImport) {
    let mut d = ItemData {
        tags: path.to_vec(),
        ..Default::default()
    };
    let mut seed = None;
    for s in e.children.iter().filter(|c| c.name == "String") {
        let key = s.child_text("Key");
        let value_node = s.child("Value");
        let value = value_node.map(|v| v.text.clone()).unwrap_or_default();
        let protected = value_node.and_then(|v| v.attr("Protected")) == Some("True");
        match key.as_str() {
            "" => {}
            "Title" => d.title = value,
            "UserName" => d.username = value,
            "Password" => d.password = value,
            "URL" if !value.is_empty() => d.urls.push(value),
            "Notes" => d.notes = value,
            // KeePass stores the otpauth URI here; KeePassXC uses "TOTP Seed" (base32) + "TOTP Settings".
            "otp" => {
                if d.totp.is_empty() {
                    d.totp = value;
                }
            }
            "TOTP Seed" => seed = Some(value),
            _ if !value.is_empty() => d.fields.push(Field {
                name: key,
                value,
                secret: protected,
            }),
            _ => {}
        }
    }
    if d.totp.is_empty() {
        d.totp = seed.unwrap_or_default();
    }
    if let Some(tags) = e.child("Tags") {
        d.tags.extend(
            tags.text
                .split([';', ','])
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_owned),
        );
    }
    if trashed {
        d.tags.push(tr("回收站", "Trash", "ゴミ箱").into());
    }
    let attachments = e.children.iter().filter(|c| c.name == "Binary").count();
    if attachments > 0 {
        out.warnings.push(trf(
            "「{name}」有 {n} 个附件，附件文件未导入",
            "“{name}” has {n} attachment(s); the attachment files were not imported",
            "「{name}」には {n} 件の添付ファイルがありますが、添付ファイルは読み込まれていません",
            &[("name", &d.title), ("n", &attachments.to_string())],
        ));
    }
    d.kind = if d.password.is_empty()
        && d.username.is_empty()
        && d.urls.is_empty()
        && !d.notes.is_empty()
    {
        ItemKind::Note
    } else {
        ItemKind::Login
    };
    if d.title.is_empty()
        && d.username.is_empty()
        && d.password.is_empty()
        && d.urls.is_empty()
        && d.notes.is_empty()
    {
        return;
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

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<KeePassFile>
 <Meta><Generator>test</Generator></Meta>
 <Root>
  <Group>
   <Name>Passwords</Name>
   <Entry>
    <UUID>a</UUID>
    <String><Key>Title</Key><Value>GitHub</Value></String>
    <String><Key>UserName</Key><Value>scott</Value></String>
    <String><Key>Password</Key><Value Protected="True">p&amp;w </Value></String>
    <String><Key>URL</Key><Value>https://github.com</Value></String>
    <String><Key>Notes</Key><Value>line1&#10;line2 &lt;x&gt;</Value></String>
    <String><Key>otp</Key><Value Protected="True">otpauth://totp/GitHub:scott?secret=JBSWY3DPEHPK3PXP</Value></String>
    <String><Key>PIN</Key><Value Protected="True">1234</Value></String>
    <Tags>dev;work</Tags>
    <Binary><Key>key.pem</Key><Value Ref="0"/></Binary>
    <History>
      <Entry><String><Key>Title</Key><Value>OLD</Value></String><String><Key>Password</Key><Value>oldpw</Value></String></Entry>
    </History>
   </Entry>
   <Group>
    <Name>Email</Name>
    <Entry>
     <String><Key>Title</Key><Value>Mail</Value></String>
     <String><Key>Password</Key><Value>m1</Value></String>
     <String><Key>TOTP Seed</Key><Value>JBSWY3DPEHPK3PXP</Value></String>
     <String><Key>TOTP Settings</Key><Value>60;8</Value></String>
    </Entry>
   </Group>
   <Group>
     <Name>Recycle Bin</Name>
     <Entry><String><Key>Title</Key><Value>Trashed</Value></String><String><Key>Password</Key><Value>t</Value></String></Entry>
   </Group>
  </Group>
 </Root>
</KeePassFile>"#;

    #[test]
    fn entries_groups_entities_and_history() {
        let p = parse(SAMPLE).unwrap();
        assert_eq!(p.source, Some(Source::KeePass));
        assert_eq!(p.items.len(), 3, "history entries must not be imported");
        assert!(p.items.iter().all(|i| i.title != "OLD"));

        let gh = &p.items[0];
        assert_eq!(gh.password, "p&w ", "entities decoded, spaces kept");
        assert_eq!(gh.notes, "line1\nline2 <x>");
        assert_eq!(
            gh.totp,
            "otpauth://totp/GitHub:scott?secret=JBSWY3DPEHPK3PXP"
        );
        assert_eq!(gh.tags, vec!["dev", "work"]);
        assert!(gh.fields.iter().any(|f| f.name == "PIN" && f.secret));
        assert!(
            p.warnings
                .iter()
                .any(|w| w.contains("key.pem") || w.contains("GitHub") && w.contains("附件"))
        );

        let mail = &p.items[1];
        assert_eq!(mail.tags, vec!["Email"]);
        assert_eq!(mail.totp, "JBSWY3DPEHPK3PXP");
        assert!(
            mail.fields
                .iter()
                .any(|f| f.name == "TOTP Settings" && f.value == "60;8")
        );

        assert!(p.items[2].tags.contains(&"回收站".to_string()));
    }

    #[test]
    fn rejects_non_keepass_xml_and_truncated_input_does_not_panic() {
        assert!(parse("<html><body>x</body></html>").is_err());
        let _ = parse("<KeePassFile><Root><Group><Entry><String>");
    }
}
