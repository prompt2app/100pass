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
            ItemKind::Identity => {
                let a = address_fill(d);
                let line: Vec<&str> = [a.name.as_str(), a.city.as_str()].into_iter().filter(|x| !x.is_empty()).collect();
                if line.is_empty() { d.notes.lines().next().unwrap_or("").chars().take(40).collect() } else { line.join(" · ") }
            }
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
// 1Password's Chinese export calls the CVV 验证码; imports keep the label as the field name.
const CVV_NAMES: &[&str] = &[
    "cvv", "cvc", "csc", "cvv2", "cvn", "cid", "security code", "verification number", "verificationnumber", "verification code",
    "card verification", "安全码", "校验码", "验证码", "卡验证码", "信用卡验证码", "cvv2码", "安全代码", "セキュリティコード", "セキュリティーコード",
];
const PIN_NAMES: &[&str] = &["pin", "pin码", "pin 码", "pin code", "密码", "取款密码", "交易密码", "暗証番号"];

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

/// A hidden field of exactly 3 digits (4 on Amex) under a label we don't know, that isn't the PIN.
fn unnamed_cvv(d: &ItemData) -> Option<&str> {
    let len = if card_brand_of(d) == Some("amex") { 4 } else { 3 };
    d.fields
        .iter()
        .find(|f| {
            let v = f.value.trim();
            f.secret && v.len() == len && v.chars().all(|c| c.is_ascii_digit()) && !PIN_NAMES.contains(&f.name.trim().to_lowercase().as_str())
        })
        // Bank PINs are 4–6 digits: a 3-digit "PIN" on a card without a CVV is the CVV typed into the wrong box.
        .or_else(|| {
            (len == 3)
                .then(|| d.fields.iter().find(|f| PIN_NAMES.contains(&f.name.trim().to_lowercase().as_str())))
                .flatten()
                .filter(|f| f.value.trim().len() == 3 && f.value.trim().chars().all(|c| c.is_ascii_digit()))
        })
        .map(|f| f.value.trim())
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
        cvv: field_named(d, CVV_NAMES).or_else(|| unnamed_cvv(d)).unwrap_or("").to_string(),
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


// ---------- addresses (identity items) ----------

const NAME_NAMES: &[&str] = &["full_name", "full name", "name", "姓名", "收货人", "收件人", "氏名", "名前"];
const GIVEN_NAMES: &[&str] = &["first_name", "first name", "given name", "firstname", "名"];
const FAMILY_NAMES: &[&str] = &["last_name", "last name", "family name", "surname", "lastname", "姓"];
const PHONE_NAMES: &[&str] = &["phone", "mobile", "tel", "telephone", "手机号", "手机", "电话", "联系电话", "電話番号", "電話"];
const EMAIL_NAMES: &[&str] = &["email", "e-mail", "邮箱", "电子邮箱", "メール", "メールアドレス"];
const COUNTRY_NAMES: &[&str] = &["country", "国家", "国家/地区", "国家或地区", "国", "国・地域"];
const PROVINCE_NAMES: &[&str] = &["province", "state", "region", "省", "省份", "都道府県"];
const CITY_NAMES: &[&str] = &["city", "town", "市", "城市", "市区町村"];
const DISTRICT_NAMES: &[&str] = &["district", "county", "区", "区县", "县", "区/县"];
const STREET_NAMES: &[&str] = &["address", "street", "address line 1", "address1", "地址", "详细地址", "街道", "街道地址", "收货地址", "住所", "番地"];
const LINE2_NAMES: &[&str] = &["address line 2", "address2", "apartment", "地址2", "建物名"];
const POSTAL_NAMES: &[&str] = &["postal_code", "postal code", "postcode", "zip", "zip code", "邮编", "邮政编码", "郵便番号"];

/// What the browser extension fills into an address form (any part may be empty).
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct AddressFill {
    pub name: String,
    pub given: String,
    pub family: String,
    pub phone: String,
    pub email: String,
    pub country: String,
    pub province: String,
    pub city: String,
    pub district: String,
    pub street: String,
    pub line2: String,
    pub postal_code: String,
}

/// The address of an identity item. Structured fields win; a 1Password import keeps the address as
/// JSON ({"street","city","state","zip","country"}), which is taken apart here.
pub fn address_fill(d: &ItemData) -> AddressFill {
    let get = |names: &[&str]| field_named(d, names).unwrap_or("").to_string();
    let mut a = AddressFill {
        name: get(NAME_NAMES),
        given: get(GIVEN_NAMES),
        family: get(FAMILY_NAMES),
        phone: get(PHONE_NAMES),
        email: get(EMAIL_NAMES),
        country: get(COUNTRY_NAMES),
        province: get(PROVINCE_NAMES),
        city: get(CITY_NAMES),
        district: get(DISTRICT_NAMES),
        street: get(STREET_NAMES),
        line2: get(LINE2_NAMES),
        postal_code: get(POSTAL_NAMES),
    };
    if a.street.trim_start().starts_with('{') {
        if let Ok(serde_json::Value::Object(m)) = serde_json::from_str::<serde_json::Value>(&a.street) {
            let s = |k: &str| m.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let fill = |slot: &mut String, v: String| {
                if slot.is_empty() {
                    *slot = v;
                }
            };
            a.street = s("street");
            fill(&mut a.city, s("city"));
            fill(&mut a.province, s("state"));
            fill(&mut a.postal_code, s("zip"));
            fill(&mut a.country, s("country"));
        }
    }
    if a.name.is_empty() && !(a.given.is_empty() && a.family.is_empty()) {
        let cjk = a.family.chars().any(|c| c > '\u{2e80}');
        a.name = if cjk { format!("{}{}", a.family, a.given) } else { format!("{} {}", a.given, a.family).trim().to_string() };
    }
    if a.given.is_empty() && a.family.is_empty() {
        if let Some((g, f)) = a.name.trim().rsplit_once(' ') {
            a.given = g.trim().to_string();
            a.family = f.trim().to_string();
        }
    }
    a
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
        // 1Password (Chinese) labels the CVV 验证码.
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("号码", "6228480012346511"), f("验证码", "321")], ..Default::default() };
        assert_eq!(card_fill(&d).cvv, "321");
        // Unknown label: a hidden 3-digit field is the CVV, a field named PIN is not.
        let hidden = |name: &str, value: &str| Field { name: name.into(), value: value.into(), secret: true };
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("number", "4111111111111111"), hidden("PIN", "123"), hidden("Prüfnummer", "456")], ..Default::default() };
        assert_eq!(card_fill(&d).cvv, "456");
        // No CVV, but a 3-digit "PIN 码" (1Password import): that is the CVV. A real 6-digit PIN is not.
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("号码", "6228480012346511"), hidden("PIN 码", "789")], ..Default::default() };
        assert_eq!(card_fill(&d).cvv, "789");
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("号码", "6228480012346511"), hidden("PIN 码", "123456")], ..Default::default() };
        assert_eq!(card_fill(&d).cvv, "");
        let d = ItemData { kind: ItemKind::Card, fields: vec![f("number", "4111111111111111"), f("exp_month", "3"), f("exp_year", "31"), f("verification number", "999")], ..Default::default() };
        let c = card_fill(&d);
        assert_eq!((c.exp_month.as_str(), c.exp_year.as_str(), c.cvv.as_str()), ("03", "2031", "999"));
    }

    #[test]
    fn address_values() {
        let f = |name: &str, value: &str| Field { name: name.into(), value: value.into(), secret: false };
        // Our identity template.
        let d = ItemData {
            kind: ItemKind::Identity,
            fields: vec![f("full_name", "张三"), f("phone", "13800000000"), f("province", "北京市"), f("city", "北京市"), f("district", "海淀区"), f("address", "中关村大街 1 号"), f("postal_code", "100080")],
            ..Default::default()
        };
        let a = address_fill(&d);
        assert_eq!((a.name.as_str(), a.district.as_str(), a.street.as_str(), a.postal_code.as_str()), ("张三", "海淀区", "中关村大街 1 号", "100080"));
        assert_eq!(Item { id: "x".into(), created_at: 0, updated_at: 0, trashed_at: None, password_changed_at: None, data: d }.summary().subtitle, "张三 · 北京市");
        // 1Password import: the address is JSON, the name is split.
        let d = ItemData {
            kind: ItemKind::Identity,
            fields: vec![f("first name", "Scott"), f("last name", "Lee"), f("address", r#"{"city":"Austin","country":"us","state":"TX","street":"1 Main St","zip":"73301"}"#)],
            ..Default::default()
        };
        let a = address_fill(&d);
        assert_eq!(a.name, "Scott Lee");
        assert_eq!((a.street.as_str(), a.city.as_str(), a.province.as_str(), a.postal_code.as_str(), a.country.as_str()), ("1 Main St", "Austin", "TX", "73301", "us"));
    }
}
