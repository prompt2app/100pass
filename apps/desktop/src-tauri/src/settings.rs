//! App preferences that must apply before the vault is unlocked, so they live in a plain
//! JSON file next to `vault.db` rather than inside the encrypted vault. Nothing secret here.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// Idle auto-lock choices in minutes. `0` means never.
pub const AUTO_LOCK_CHOICES: &[u64] = &[1, 5, 10, 15, 30, 60, 120, 240, 480, 1440, 0];
pub const DEFAULT_AUTO_LOCK_MINUTES: u64 = 60;
const FILE_NAME: &str = "settings.json";
pub const LANGUAGE_CHOICES: &[&str] = &["auto", "zh", "en", "ja"];

/// The language to show: the chosen one, or the system language for "auto".
pub fn resolve_language(choice: &str) -> vault_core::i18n::Lang {
    use vault_core::i18n::Lang;
    match choice {
        "zh" | "en" | "ja" => Lang::from_tag(choice),
        _ => sys_locale::get_locale().map(|l| Lang::from_tag(&l)).unwrap_or(Lang::En),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub auto_lock_minutes: u64,
    /// Lock when the computer sleeps or the screen is locked.
    pub lock_on_sleep: bool,
    /// Lock when the main window is closed.
    pub lock_on_close: bool,
    /// Show website icons for logins (fetched from each item's own site).
    pub show_site_icons: bool,
    /// macOS: show the icon in the Dock. Off = run from the menu bar only.
    pub show_dock_icon: bool,
    /// Show the menu-bar (macOS) / notification-area (Windows) icon.
    pub show_tray_icon: bool,
    /// Look for a new version twice a day (one GET of a public file on the official site).
    pub check_updates: bool,
    /// Interface language: "auto" (follow the system), "zh", "en" or "ja".
    pub language: String,
    /// Touch ID / Windows Hello unlock. The master key then stays in memory while locked (never
    /// on disk), so it only works until the app quits.
    pub biometric_unlock: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            auto_lock_minutes: DEFAULT_AUTO_LOCK_MINUTES,
            lock_on_sleep: true,
            lock_on_close: false,
            show_site_icons: true,
            show_dock_icon: true,
            show_tray_icon: true,
            check_updates: true,
            language: "auto".into(),
            biometric_unlock: true,
        }
    }
}

impl Settings {
    /// Replace values that are not one of the allowed choices with the default.
    pub fn sanitized(mut self) -> Self {
        if !AUTO_LOCK_CHOICES.contains(&self.auto_lock_minutes) {
            self.auto_lock_minutes = DEFAULT_AUTO_LOCK_MINUTES;
        }
        if !LANGUAGE_CHOICES.contains(&self.language.as_str()) {
            self.language = "auto".into();
        }
        self
    }

    pub fn path_in(dir: &Path) -> std::path::PathBuf {
        dir.join(FILE_NAME)
    }

    /// Missing or unreadable files give the defaults; the app must always start.
    pub fn load(path: &Path) -> Settings {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str::<Settings>(&text).ok())
            .unwrap_or_default()
            .sanitized()
    }

    /// Write via a temporary file so a crash cannot leave a half-written settings file.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(&self.clone().sanitized())?;
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_when_no_file_exists() {
        let dir = tempfile::tempdir().unwrap();
        let s = Settings::load(&Settings::path_in(dir.path()));
        assert_eq!(s, Settings::default());
        assert_eq!(s.auto_lock_minutes, 60);
        assert!(s.lock_on_sleep, "locking on sleep is on by default");
        assert!(!s.lock_on_close, "closing only hides the window, so lock-on-close is off by default");
    }

    #[test]
    fn old_settings_file_defaults_biometric_on() {
        let dir = tempfile::tempdir().unwrap();
        let path = Settings::path_in(dir.path());
        std::fs::write(&path, r#"{"auto_lock_minutes": 5, "lock_on_sleep": true}"#).unwrap();
        let s = Settings::load(&path);
        assert_eq!(s.auto_lock_minutes, 5);
        assert!(s.biometric_unlock, "files written before fingerprint unlock existed turn it on");
    }

    #[test]
    fn saved_choices_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = Settings::path_in(dir.path());
        let chosen = Settings {
            auto_lock_minutes: 0,
            lock_on_sleep: false,
            lock_on_close: true,
            show_site_icons: false,
            show_dock_icon: false,
            show_tray_icon: false,
            check_updates: false,
            language: "ja".into(),
            biometric_unlock: false,
        };
        chosen.save(&path).unwrap();
        // Simulate a restart: a fresh load from disk.
        assert_eq!(Settings::load(&path), chosen);
        assert!(
            !dir.path().join("settings.json.tmp").exists(),
            "temp file is renamed away"
        );
    }

    #[test]
    fn unknown_minutes_and_corrupt_files_fall_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = Settings::path_in(dir.path());
        std::fs::write(&path, r#"{"auto_lock_minutes": 7, "lock_on_sleep": false}"#).unwrap();
        let s = Settings::load(&path);
        assert_eq!(s.auto_lock_minutes, DEFAULT_AUTO_LOCK_MINUTES);
        assert!(!s.lock_on_sleep, "valid fields are kept");
        assert!(!s.lock_on_close, "missing fields take defaults");
        assert!(s.show_site_icons, "older settings files turn site icons on");
        assert!(s.show_dock_icon, "older settings files keep the Dock icon");
        assert!(s.show_tray_icon && s.check_updates);

        std::fs::write(&path, "not json at all").unwrap();
        assert_eq!(Settings::load(&path), Settings::default());
    }

    #[test]
    fn every_choice_is_a_valid_setting() {
        for m in AUTO_LOCK_CHOICES {
            let s = Settings {
                auto_lock_minutes: *m,
                ..Settings::default()
            };
            assert_eq!(s.clone().sanitized(), s);
        }
    }
}
