//! Local password health checks (nothing leaves the device).

use std::collections::HashMap;

use serde::Serialize;

use crate::model::{Item, ItemKind};
use crate::url::host_of;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Issue {
    Weak,
    Reused,
    InsecureUrl,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuditEntry {
    pub id: String,
    pub title: String,
    pub issues: Vec<Issue>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct AuditReport {
    pub weak: usize,
    pub reused: usize,
    pub insecure_url: usize,
    pub entries: Vec<AuditEntry>,
}

/// Rough strength estimate in bits; "weak" below 50 bits or on obvious patterns.
pub fn strength_bits(pw: &str) -> f64 {
    let len = pw.chars().count() as f64;
    if len == 0.0 {
        return 0.0;
    }
    let mut pool = 0.0;
    if pw.chars().any(|c| c.is_ascii_lowercase()) {
        pool += 26.0;
    }
    if pw.chars().any(|c| c.is_ascii_uppercase()) {
        pool += 26.0;
    }
    if pw.chars().any(|c| c.is_ascii_digit()) {
        pool += 10.0;
    }
    if pw.chars().any(|c| c.is_ascii_punctuation() || c == ' ') {
        pool += 33.0;
    }
    if pw.chars().any(|c| !c.is_ascii()) {
        pool += 100.0;
    }
    let unique = pw.chars().collect::<std::collections::HashSet<_>>().len() as f64;
    // Penalise repetition: effective length is between unique count and full length.
    let eff_len = (len + unique) / 2.0;
    eff_len * (pool as f64).log2()
}

const COMMON: &[&str] = &[
    "123456", "password", "12345678", "qwerty", "111111", "123123", "abc123", "iloveyou", "admin", "welcome",
    "monkey", "dragon", "1qaz2wsx", "a123456", "woaini", "5201314", "qwe123", "admin123", "p@ssw0rd", "zxcvbnm",
];

pub fn is_weak(pw: &str) -> bool {
    let lower = pw.to_lowercase();
    pw.chars().count() < 8 || COMMON.iter().any(|c| lower.contains(c)) || strength_bits(pw) < 50.0
}

pub fn audit<'a>(items: impl IntoIterator<Item = &'a Item>) -> AuditReport {
    let logins: Vec<&Item> = items
        .into_iter()
        .filter(|i| i.trashed_at.is_none() && i.data.kind == ItemKind::Login && !i.data.password.is_empty())
        .collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for i in &logins {
        *counts.entry(i.data.password.as_str()).or_default() += 1;
    }
    let mut r = AuditReport::default();
    for i in logins {
        let mut issues = vec![];
        if is_weak(&i.data.password) {
            issues.push(Issue::Weak);
            r.weak += 1;
        }
        if counts[i.data.password.as_str()] > 1 {
            issues.push(Issue::Reused);
            r.reused += 1;
        }
        let insecure = i.data.urls.iter().any(|u| {
            u.trim().to_ascii_lowercase().starts_with("http://")
                && host_of(u).is_some_and(|h| h != "localhost" && !h.starts_with("127.") && !h.starts_with("192.168."))
        });
        if insecure {
            issues.push(Issue::InsecureUrl);
            r.insecure_url += 1;
        }
        if !issues.is_empty() {
            r.entries.push(AuditEntry { id: i.id.clone(), title: i.data.title.clone(), issues });
        }
    }
    r.entries.sort_by(|a, b| a.title.cmp(&b.title));
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn weak_detection() {
        assert!(is_weak("abc12345"));
        assert!(is_weak("Password1!"));
        assert!(is_weak("aaaaaaaaaaaa"));
        assert!(!is_weak("vR7#qL2!xM9$tK4p"));
        assert!(!is_weak("correct-horse-battery-staple"));
    }
}
