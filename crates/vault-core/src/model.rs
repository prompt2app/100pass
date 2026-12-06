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
    /// Card network judged from the number (`visa`, `mastercard`, `unionpay`, ...); cards only.
    pub card_brand: Option<&'static str>,
}

impl Item {
    pub fn summary(&self) -> ItemSummary {
        let d = &self.data;
        let subtitle = match d.kind {
            ItemKind::Login => d.username.clone(),
            ItemKind::Card => card_number(d).map(mask_card).unwrap_or_default(),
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
            card_brand: if d.kind == ItemKind::Card { card_brand_of(d) } else { None },
        }
    }
}

const NUMBER_NAMES: &[&str] = &["number", "卡号", "号码", "card number", "cardnumber", "ccnum", "银行卡号", "信用卡号", "カード番号"];
const BRAND_NAMES: &[&str] = &["brand", "type", "类型", "卡组织", "卡类型", "card type", "ブランド", "カード種別"];

/// The card number of a card item: a field named like a card number (ours, or labels
/// from 1Password and other imports), else any field that is 12–19 digits.
pub fn card_number(d: &ItemData) -> Option<&str> {
    let named = d
        .fields
        .iter()
        .find(|f| NUMBER_NAMES.contains(&f.name.trim().to_lowercase().as_str()) && !f.value.trim().is_empty());
    let digits_only = || {
        d.fields.iter().find(|f| {
            let v = f.value.trim();
            let n = v.chars().filter(|c| c.is_ascii_digit()).count();
            (12..=19).contains(&n) && v.chars().all(|c| c.is_ascii_digit() || c == ' ' || c == '-')
        })
    };
    named.or_else(digits_only).map(|f| f.value.as_str())
}

const HOLDER_NAMES: &[&str] = &["cardholder", "cardholder name", "cardholdername", "holder", "name on card", "持卡人", "持卡人姓名", "户名", "カード名義人", "名義人"];
const EXPIRY_NAMES: &[&str] = &["expiry", "expiry date", "expiration", "expiration date", "exp", "expires", "有效期", "有效期至", "有効期限"];
const EXP_MONTH_NAMES: &[&str] = &["exp_month", "expmonth", "expiry month", "有效期月", "有効期限（月）"];
const EXP_YEAR_NAMES: &[&str] = &["exp_year", "expyear", "expiry year", "有效期年", "有効期限（年）"];
const CVV_NAMES: &[&str] = &["cvv", "cvc", "csc", "cvv2", "cvn", "security code", "verification number", "verificationnumber", "安全码", "校验码", "セキュリティコード"];

/// What the browser extension fills into a payment form. Expiry is split into a two-digit month and a
/// four-digit year so the page can get any format (MM/YY, MM/YYYY, separate selects).
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct CardFill {
    pub number: String,
    pub holder: String,
    pub exp_month: String,
    pub exp_year: String,
    pub cvv: String,
}

fn field_named<'a>(d: &'a ItemData, names: &[&str]) -> Option<&'a str> {
    d.fields
        .iter()
        .find(|f| names.contains(&f.name.trim().to_lowercase().as_str()) && !f.value.trim().is_empty())
        .map(|f| f.value.trim())
}

/// "12/30", "12/2030", "2030-12", "203012", "1230", "12 30" → ("12", "2030").
pub fn parse_expiry(s: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = s.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).collect();
    let (m, y) = match parts.as_slice() {
        [a, b] if a.len() == 4 => (*b, *a),
        [a, b] => (*a, *b),
        [one] => match one.len() {
            6 if one.starts_with("20") => (&one[4..], &one[..4]),
            6 => (&one[..2], &one[2..]),
            4 => (&one[..2], &one[2..]),
            _ => return None,
        },
        _ => return None,
    };
    let month: u32 = m.parse().ok()?;
    if !(1..=12).contains(&month) {
        return None;
    }
    let year = match y.len() {
        2 => format!("20{y}"),
        4 => y.to_string(),
        _ => return None,
    };
    Some((format!("{month:02}"), year))
}

/// The values to fill for a card item (any of them may be empty).
pub fn card_fill(d: &ItemData) -> CardFill {
    let number: String = card_number(d).unwrap_or("").chars().filter(|c| c.is_ascii_digit()).collect();
    let (mut exp_month, mut exp_year) = field_named(d, EXPIRY_NAMES).and_then(parse_expiry).unwrap_or_default();
    if let Some(m) = field_named(d, EXP_MONTH_NAMES).and_then(|m| m.parse::<u32>().ok()).filter(|m| (1..=12).contains(m)) {
        exp_month = format!("{m:02}");
    }
    if let Some(y) = field_named(d, EXP_YEAR_NAMES).filter(|y| y.chars().all(|c| c.is_ascii_digit())) {
        exp_year = if y.len() == 2 { format!("20{y}") } else { y.to_string() };
    }
    CardFill {
        number,
        holder: field_named(d, HOLDER_NAMES).unwrap_or("").to_string(),
        exp_month,
        exp_year,
        cvv: field_named(d, CVV_NAMES).unwrap_or("").to_string(),
    }
}

/// Card network: from a "type" field if it names one (1Password stores e.g. `unionpay`),
/// otherwise judged from the number.
pub fn card_brand_of(d: &ItemData) -> Option<&'static str> {
    let stated = d.fields.iter().find(|f| BRAND_NAMES.contains(&f.name.trim().to_lowercase().as_str())).and_then(|f| {
        let v = f.value.trim().to_lowercase().replace([' ', '_', '-'], "");
        Some(match v.as_str() {
            "visa" => "visa",
            "mastercard" | "mc" | "万事达" => "mastercard",
            "unionpay" | "银联" | "chinaunionpay" => "unionpay",
            "amex" | "americanexpress" | "运通" => "amex",
            "jcb" => "jcb",
            "discover" => "discover",
            "diners" | "dinersclub" => "diners",
            _ => return None,
        })
    });
    stated.or_else(|| card_number(d).and_then(card_brand))
}

/// `6228 **** 6511`: first and last four digits, like a printed receipt.
fn mask_card(n: &str) -> String {
    let digits: String = n.chars().filter(|c| c.is_ascii_digit()).collect();
    match digits.len() {
        12.. => format!("{} **** {}", &digits[..4], &digits[digits.len() - 4..]),
        4.. => format!("**** {}", &digits[digits.len() - 4..]),
        _ => String::new(),
    }
}

/// Card network from the number's leading digits (IIN ranges).
pub fn card_brand(n: &str) -> Option<&'static str> {
    let digits: String = n.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 6 {
        return None;
    }
    let p2: u32 = digits[..2].parse().ok()?;
    let p4: u32 = digits[..4].parse().ok()?;
    Some(match () {
        _ if digits.starts_with('4') => "visa",
        _ if (51..=55).contains(&p2) || (2221..=2720).contains(&p4) => "mastercard",
        _ if p2 == 34 || p2 == 37 => "amex",
        _ if (3528..=3589).contains(&p4) => "jcb",
        _ if p2 == 62 || p2 == 81 => "unionpay",
        _ if p4 == 6011 || p2 == 65 || (644..=649).contains(&(p4 / 10)) => "discover",
        _ if p2 == 36 || p2 == 38 || p2 == 39 || (300..=305).contains(&(p4 / 10)) => "diners",
        _ => return None,
    })
}

#[cfg(test)]
mod card_tests {
    use super::*;

    #[test]
    fn masks_and_brands_card_numbers() {
        assert_eq!(mask_card("6228 4800 1234 6511"), "6228 **** 6511");
        assert_eq!(mask_card("4514-1234-5678-0757"), "4514 **** 0757");
        assert_eq!(mask_card("0757"), "**** 0757");
        assert_eq!(mask_card(""), "");
        assert_eq!(card_brand("4514 1234 5678 0757"), Some("visa"));
        assert_eq!(card_brand("5500 0000 0000 0004"), Some("mastercard"));
        assert_eq!(card_brand("2223 0000 4841 0010"), Some("mastercard"));
        assert_eq!(card_brand("3782 822463 10005"), Some("amex"));
        assert_eq!(card_brand("3530 1113 3330 0000"), Some("jcb"));
        assert_eq!(card_brand("6228 4800 1234 6511"), Some("unionpay"));
        assert_eq!(card_brand("6011 1111 1111 1117"), Some("discover"));
        assert_eq!(card_brand("9999 1111 2222 3333"), None);
        assert_eq!(card_brand("4514"), None);
    }

    #[test]
    fn finds_numbers_and_brands_in_imported_cards() {
        let f = |name: &str, value: &str| Field { name: name.into(), value: value.into(), secret: false };
        // As imported from a Chinese 1Password export.
        let d = ItemData {
            kind: ItemKind::Card,
            fields: vec![f("持卡人姓名", "scott"), f("类型", "unionpay"), f("号码", "6228480012346511"), f("有效期", "202806")],
            ..Default::default()
        };
        assert_eq!(card_number(&d), Some("6228480012346511"));
        assert_eq!(card_brand_of(&d), Some("unionpay"));
        // Unknown labels: the 16-digit value is still the number; the brand comes from it.
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("有效期", "202806"), f("Kartennummer", "4514 1234 5678 0757")], ..Default::default() };
        assert_eq!(card_number(&d), Some("4514 1234 5678 0757"));
        assert_eq!(card_brand_of(&d), Some("visa"));
        assert_eq!(card_number(&ItemData::default()), None);
    }
    #[test]
    fn card_fill_values() {
        for (s, m, y) in [("12/30", "12", "2030"), ("1/2031", "01", "2031"), ("2030-12", "12", "2030"), ("203012", "12", "2030"), ("1230", "12", "2030"), ("12 / 30", "12", "2030"), ("122030", "12", "2030")] {
            assert_eq!(parse_expiry(s), Some((m.to_string(), y.to_string())), "{s}");
        }
        assert_eq!(parse_expiry("13/30"), None);
        assert_eq!(parse_expiry(""), None);
        let f = |name: &str, value: &str| Field { name: name.into(), value: value.into(), secret: false };
        let d = ItemData {
            kind: ItemKind::Card,
            fields: vec![f("cardholder", "SCOTT LEE"), f("number", "4514 1234 5678 0757"), f("expiry", "08/29"), f("cvv", "123")],
            ..Default::default()
        };
        assert_eq!(
            card_fill(&d),
            CardFill { number: "4514123456780757".into(), holder: "SCOTT LEE".into(), exp_month: "08".into(), exp_year: "2029".into(), cvv: "123".into() }
        );
        // Imported: 1Password Chinese labels, YYYYMM expiry; Bitwarden-style separate month / year.
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("持卡人姓名", "张三"), f("号码", "6228480012346511"), f("有效期", "202806")], ..Default::default() };
        let c = card_fill(&d);
        assert_eq!((c.holder.as_str(), c.exp_month.as_str(), c.exp_year.as_str()), ("张三", "06", "2028"));
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("number", "4111111111111111"), f("exp_month", "3"), f("exp_year", "31"), f("verification number", "999")], ..Default::default() };
        let c = card_fill(&d);
        assert_eq!((c.exp_month.as_str(), c.exp_year.as_str(), c.cvv.as_str()), ("03", "2031", "999"));
    }
}
