//! Language of user-facing messages (中文 / English / 日本語).
//!
//! One process-wide setting shared by everything that links this crate: the desktop app sets
//! it from its settings, the command-line tool from the system locale. Messages are written
//! inline as `tr("中文", "English", "日本語")` so the three versions stay side by side.
//! The default is Chinese, so code that never calls [`set_lang`] behaves as before.

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Zh = 0,
    En = 1,
    Ja = 2,
}

impl Lang {
    /// Language from a code such as "zh", "zh-Hans-CN", "ja_JP.UTF-8" or "en-US".
    /// Anything that is not Chinese or Japanese gets English.
    pub fn from_tag(tag: &str) -> Lang {
        let t = tag.trim().to_ascii_lowercase();
        if t.starts_with("zh") {
            Lang::Zh
        } else if t.starts_with("ja") {
            Lang::Ja
        } else {
            Lang::En
        }
    }

    /// Short code used by the front end: "zh" | "en" | "ja".
    pub fn code(self) -> &'static str {
        match self {
            Lang::Zh => "zh",
            Lang::En => "en",
            Lang::Ja => "ja",
        }
    }
}

static CURRENT: AtomicU8 = AtomicU8::new(Lang::Zh as u8);

pub fn set_lang(lang: Lang) {
    CURRENT.store(lang as u8, Ordering::Relaxed);
}

pub fn lang() -> Lang {
    match CURRENT.load(Ordering::Relaxed) {
        1 => Lang::En,
        2 => Lang::Ja,
        _ => Lang::Zh,
    }
}

/// The version of a message for the current language.
pub fn tr(zh: &'static str, en: &'static str, ja: &'static str) -> &'static str {
    match lang() {
        Lang::Zh => zh,
        Lang::En => en,
        Lang::Ja => ja,
    }
}

/// [`tr`] plus `{name}` placeholders, e.g.
/// `trf("第 {n} 行", "Line {n}", "{n} 行目", &[("n", &line.to_string())])`.
pub fn trf(zh: &'static str, en: &'static str, ja: &'static str, vars: &[(&str, &str)]) -> String {
    let mut s = tr(zh, en, ja).to_string();
    for (k, v) in vars {
        s = s.replace(&format!("{{{k}}}"), v);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_map_to_languages() {
        assert_eq!(Lang::from_tag("zh-Hans-CN"), Lang::Zh);
        assert_eq!(Lang::from_tag("ja_JP.UTF-8"), Lang::Ja);
        assert_eq!(Lang::from_tag("en-US"), Lang::En);
        assert_eq!(Lang::from_tag("fr"), Lang::En);
    }

    #[test]
    fn placeholders_are_filled() {
        // Default language is Chinese; this test does not change it (tests run in parallel).
        assert_eq!(trf("第 {n} 行", "Line {n}", "{n} 行目", &[("n", "3")]), "第 3 行");
    }
}
