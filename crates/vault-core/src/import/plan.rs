//! Decide what an import does against the existing vault: create, update the password of
//! an existing login, or skip exact duplicates. Pure logic, so it is unit-tested without a database.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::model::{Item, ItemData, ItemKind};
use crate::url::{host_of, site_of};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictMode {
    /// Same site and username but a different password: import as a new item (nothing lost).
    #[default]
    KeepBoth,
    /// Same site and username but a different password: replace the existing password.
    /// The old password is kept in the item's history.
    UpdatePassword,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ImportOptions {
    pub conflict: ConflictMode,
    /// Tag added to every newly created item.
    pub tag: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ImportOp {
    Create(ItemData),
    UpdatePassword { id: String, password: String },
}

#[derive(Debug, Default)]
pub struct Plan {
    pub ops: Vec<ImportOp>,
    pub to_create: usize,
    pub to_update: usize,
    pub skipped_duplicates: usize,
}

/// Identity key for logins: registrable site + lower-cased username.
fn login_key(d: &ItemData) -> Option<(String, String)> {
    if d.kind != ItemKind::Login {
        return None;
    }
    let user = d.username.trim().to_lowercase();
    let site = d
        .urls
        .iter()
        .find_map(|u| host_of(u))
        .map(|h| site_of(&h))
        .unwrap_or_else(|| format!("title:{}", d.title.trim().to_lowercase()));
    Some((site, user))
}

/// Fingerprint for non-login items: exact match on kind, title, notes and fields.
fn fingerprint(d: &ItemData) -> String {
    let fields: Vec<String> = d
        .fields
        .iter()
        .map(|f| format!("{}={}", f.name, f.value))
        .collect();
    format!(
        "{:?}\u{1f}{}\u{1f}{}\u{1f}{}",
        d.kind,
        d.title.trim(),
        d.notes.trim(),
        fields.join("\u{1f}")
    )
}

fn with_tag(mut d: ItemData, tag: Option<&str>) -> ItemData {
    if let Some(t) = tag.map(str::trim).filter(|t| !t.is_empty()) {
        d.tags.push(t.to_string());
    }
    d
}

pub fn plan(existing: &[&Item], incoming: Vec<ItemData>, opts: &ImportOptions) -> Plan {
    // Known passwords per login key (existing and already planned).
    let mut known: HashMap<(String, String), Vec<String>> = HashMap::new();
    // Existing item id per login key, used by UpdatePassword; each id is updated at most once.
    let mut existing_id: HashMap<(String, String), String> = HashMap::new();
    let mut fingerprints: HashSet<String> = HashSet::new();
    for it in existing {
        if let Some(k) = login_key(&it.data) {
            known
                .entry(k.clone())
                .or_default()
                .push(it.data.password.clone());
            existing_id.entry(k).or_insert_with(|| it.id.clone());
        } else {
            fingerprints.insert(fingerprint(&it.data));
        }
    }
    let mut updated: HashSet<String> = HashSet::new();
    let mut plan = Plan::default();
    for d in incoming {
        let tag = opts.tag.as_deref();
        match login_key(&d) {
            Some(key) => {
                let passwords = known.entry(key.clone()).or_default();
                if passwords.contains(&d.password) {
                    plan.skipped_duplicates += 1;
                    continue;
                }
                let had_same_login = !passwords.is_empty();
                passwords.push(d.password.clone());
                let target = existing_id
                    .get(&key)
                    .filter(|id| !updated.contains(*id))
                    .cloned();
                match (opts.conflict, had_same_login, target) {
                    (ConflictMode::UpdatePassword, true, Some(id)) => {
                        updated.insert(id.clone());
                        plan.ops.push(ImportOp::UpdatePassword {
                            id,
                            password: d.password.clone(),
                        });
                        plan.to_update += 1;
                    }
                    _ => {
                        plan.ops.push(ImportOp::Create(with_tag(d, tag)));
                        plan.to_create += 1;
                    }
                }
            }
            None => {
                if !fingerprints.insert(fingerprint(&d)) {
                    plan.skipped_duplicates += 1;
                    continue;
                }
                plan.ops.push(ImportOp::Create(with_tag(d, tag)));
                plan.to_create += 1;
            }
        }
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Item;

    fn login(title: &str, user: &str, pw: &str, url: &str) -> ItemData {
        ItemData {
            kind: ItemKind::Login,
            title: title.into(),
            username: user.into(),
            password: pw.into(),
            urls: vec![url.into()],
            ..Default::default()
        }
    }

    fn existing(id: &str, d: ItemData) -> Item {
        Item {
            id: id.into(),
            created_at: 0,
            updated_at: 0,
            trashed_at: None,
            password_changed_at: None,
            data: d,
        }
    }

    #[test]
    fn exact_duplicates_are_skipped_including_within_the_file() {
        let ex = existing("e1", login("GitHub", "scott", "pw", "https://github.com"));
        let incoming = vec![
            login("GitHub", "Scott", "pw", "https://www.github.com/login"),
            login("GitHub again", "scott", "pw", "github.com"),
            login("Other", "x", "y", "example.com"),
        ];
        let p = plan(&[&ex], incoming, &ImportOptions::default());
        assert_eq!(p.skipped_duplicates, 2);
        assert_eq!(p.to_create, 1);
    }

    #[test]
    fn different_password_keeps_both_by_default() {
        let ex = existing("e1", login("GitHub", "scott", "old", "github.com"));
        let p = plan(
            &[&ex],
            vec![login("GitHub", "scott", "new", "github.com")],
            &ImportOptions::default(),
        );
        assert_eq!(p.to_create, 1);
        assert_eq!(p.to_update, 0);
    }

    #[test]
    fn update_mode_replaces_password_once_and_tags_new_items() {
        let ex = existing("e1", login("GitHub", "scott", "old", "github.com"));
        let opts = ImportOptions {
            conflict: ConflictMode::UpdatePassword,
            tag: Some("导入自 1Password".into()),
        };
        let incoming = vec![
            login("GitHub", "scott", "new", "github.com"),
            login("GitHub", "scott", "newer", "github.com"),
            login("Fresh", "a", "b", "fresh.com"),
        ];
        let p = plan(&[&ex], incoming, &opts);
        assert_eq!(p.to_update, 1);
        assert_eq!(p.to_create, 2);
        match &p.ops[0] {
            ImportOp::UpdatePassword { id, password } => {
                assert_eq!(id, "e1");
                assert_eq!(password, "new");
            }
            other => panic!("unexpected {other:?}"),
        }
        match &p.ops[2] {
            ImportOp::Create(d) => assert!(d.tags.contains(&"导入自 1Password".to_string())),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn notes_and_cards_are_deduplicated_by_content() {
        let note = ItemData {
            kind: ItemKind::Note,
            title: "Wifi".into(),
            notes: "x".into(),
            ..Default::default()
        };
        let p = plan(&[], vec![note.clone(), note], &ImportOptions::default());
        assert_eq!((p.to_create, p.skipped_duplicates), (1, 1));
    }
}
