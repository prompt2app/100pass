//! Plaintext item model. Serialized to JSON and encrypted before it touches disk.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    #[default]
    Login,
    Note,
    Card,
    Identity,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Field {
    pub name: String,
    pub value: String,
    /// Hidden by default in the UI (e.g. CVV, PIN).
    pub secret: bool,
}

/// User-editable content of an item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ItemData {
    pub kind: ItemKind,
    pub title: String,
    pub username: String,
    pub password: String,
    pub urls: Vec<String>,
    /// otpauth:// URI or bare base32 secret.
    pub totp: String,
    pub notes: String,
    pub fields: Vec<Field>,
    pub tags: Vec<String>,
    pub favorite: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// Set when the item is in the trash.
    #[serde(default)]
    pub trashed_at: Option<i64>,
    /// Last time the password changed (for the password-age check).
    #[serde(default)]
    pub password_changed_at: Option<i64>,
    pub data: ItemData,
}

/// What lists and search results show; never contains the password.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ItemSummary {
    pub id: String,
    pub kind: ItemKind,
    pub title: String,
    pub subtitle: String,
    pub url: Option<String>,
    pub favorite: bool,
    pub tags: Vec<String>,
    pub has_totp: bool,
    pub updated_at: i64,
    pub trashed_at: Option<i64>,
}

impl Item {
    pub fn summary(&self) -> ItemSummary {
        let d = &self.data;
        let subtitle = match d.kind {
            ItemKind::Login => d.username.clone(),
            ItemKind::Card => d
                .fields
                .iter()
                .find(|f| f.name == "number")
                .map(|f| mask_card(&f.value))
                .unwrap_or_default(),
            _ => d.notes.lines().next().unwrap_or("").chars().take(40).collect(),
        };
        ItemSummary {
            id: self.id.clone(),
            kind: d.kind,
            title: d.title.clone(),
            subtitle,
            url: d.urls.first().cloned(),
            favorite: d.favorite,
            tags: d.tags.clone(),
            has_totp: !d.totp.trim().is_empty(),
            updated_at: self.updated_at,
            trashed_at: self.trashed_at,
        }
    }
}

fn mask_card(n: &str) -> String {
    let digits: String = n.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() >= 4 {
        format!("•••• {}", &digits[digits.len() - 4..])
    } else {
        String::new()
    }
}
