#![allow(dead_code)] // consumed by later tasks (core, commands)
//! Local (never synced) settings stored as `settings.json` in the app data dir.

use crate::constants::DEFAULT_SERVER;
use crate::names::{clean, Names};
use crate::session::atomic_write;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::Path;

const FILE: &str = "settings.json";
const MIN_IDLE_SECS: u64 = 60;
const MAX_IDLE_SECS: u64 = 3600;
const MAX_LIST_ENTRIES: usize = 100;
const MAX_ENTRY_CHARS: usize = 64;
const MAX_RECENT: usize = 50;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalSettings {
    pub server_url: String,
    pub device_id: String,
    pub idle_threshold_secs: u64,
    pub exclusions: Vec<String>,
    pub never_idle: Vec<String>,
    pub name_overrides: HashMap<String, String>,
    pub recent_apps: Vec<String>,
    pub paused: bool,
}

impl Default for LocalSettings {
    fn default() -> Self {
        LocalSettings {
            server_url: DEFAULT_SERVER.to_string(),
            device_id: uuid::Uuid::new_v4().to_string(),
            idle_threshold_secs: crate::constants::DEFAULT_IDLE_SECS,
            exclusions: Vec::new(),
            never_idle: Names::builtin().never_idle_defaults,
            name_overrides: HashMap::new(),
            recent_apps: Vec::new(),
            paused: false,
        }
    }
}

/// Every user-editable field as `Option`; `device_id` and `recent_apps` are not patchable.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalSettingsPatch {
    pub server_url: Option<String>,
    pub idle_threshold_secs: Option<u64>,
    pub exclusions: Option<Vec<String>>,
    pub never_idle: Option<Vec<String>>,
    pub name_overrides: Option<HashMap<String, String>>,
    pub paused: Option<bool>,
}

impl LocalSettings {
    /// Missing file -> defaults. Corrupt file -> renamed to `settings.json.bad`, defaults.
    pub fn load(dir: &Path) -> LocalSettings {
        let path = dir.join(FILE);
        let Ok(text) = fs::read_to_string(&path) else {
            return LocalSettings::default();
        };
        match serde_json::from_str::<LocalSettings>(&text) {
            Ok(mut s) => {
                s.normalize();
                s
            }
            Err(_) => {
                let _ = fs::rename(&path, dir.join("settings.json.bad"));
                LocalSettings::default()
            }
        }
    }

    pub fn save(&self, dir: &Path) -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let json = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        atomic_write(&dir.join(FILE), &json, false)
    }

    pub fn apply(&mut self, p: LocalSettingsPatch) {
        if let Some(v) = p.server_url {
            self.server_url = v.trim().to_string();
        }
        if let Some(v) = p.idle_threshold_secs {
            self.idle_threshold_secs = v.clamp(MIN_IDLE_SECS, MAX_IDLE_SECS);
        }
        if let Some(v) = p.exclusions {
            self.exclusions = clean_list(v);
        }
        if let Some(v) = p.never_idle {
            self.never_idle = clean_list(v);
        }
        if let Some(v) = p.name_overrides {
            self.name_overrides = v;
        }
        if let Some(v) = p.paused {
            self.paused = v;
        }
    }

    /// Most-recently-used first, max 50. `true` only when the name was not already present
    /// (an existing entry is moved to the front, keeping its stored spelling).
    pub fn add_recent_app(&mut self, name: &str) -> bool {
        let Some(name) = clean(name) else {
            return false;
        };
        if let Some(i) = self.recent_apps.iter().position(|a| a.eq_ignore_ascii_case(&name)) {
            let existing = self.recent_apps.remove(i);
            self.recent_apps.insert(0, existing);
            return false;
        }
        self.recent_apps.insert(0, name);
        self.recent_apps.truncate(MAX_RECENT);
        true
    }

    /// Re-apply the invariants to values read from a hand-edited file.
    fn normalize(&mut self) {
        self.idle_threshold_secs = self.idle_threshold_secs.clamp(MIN_IDLE_SECS, MAX_IDLE_SECS);
        self.exclusions = clean_list(std::mem::take(&mut self.exclusions));
        self.never_idle = clean_list(std::mem::take(&mut self.never_idle));
        self.recent_apps.truncate(MAX_RECENT);
        if self.device_id.trim().is_empty() {
            self.device_id = uuid::Uuid::new_v4().to_string();
        }
    }
}

/// Trim, drop empties, dedupe case-insensitively (first spelling wins), cap count and length.
fn clean_list(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let Some(c) = clean(&item) else { continue };
        if seen.insert(c.to_lowercase()) {
            out.push(c);
            if out.len() == MAX_LIST_ENTRIES {
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_gives_defaults_with_device_id() {
        let d = tempfile::tempdir().unwrap();
        let s = LocalSettings::load(d.path());
        assert_eq!(s.idle_threshold_secs, 300);
        assert!(!s.device_id.is_empty());
        assert_eq!(s.server_url, DEFAULT_SERVER);
        assert!(s.never_idle.iter().any(|n| n == "VLC"));
        assert!(!s.paused);
    }

    #[test]
    fn corrupt_file_is_moved_aside() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(FILE), "nope").unwrap();
        let s = LocalSettings::load(d.path());
        assert_eq!(s.idle_threshold_secs, 300);
        assert!(d.path().join("settings.json.bad").exists());
        assert!(!d.path().join(FILE).exists());
    }

    #[test]
    fn save_and_load_roundtrip_keeps_device_id() {
        let d = tempfile::tempdir().unwrap();
        let mut s = LocalSettings::load(d.path());
        s.paused = true;
        s.save(d.path()).unwrap();
        let again = LocalSettings::load(d.path());
        assert_eq!(again, s);
    }

    #[test]
    fn partial_file_fills_missing_fields_with_defaults() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(FILE), r#"{"paused":true}"#).unwrap();
        let s = LocalSettings::load(d.path());
        assert!(s.paused);
        assert_eq!(s.idle_threshold_secs, 300);
        assert!(!s.device_id.is_empty());
    }

    #[test]
    fn apply_clamps_idle_and_dedups_lists() {
        let mut s = LocalSettings::default();
        s.apply(LocalSettingsPatch {
            idle_threshold_secs: Some(5),
            exclusions: Some(vec![" Spotify ".into(), "spotify".into(), "".into(), "  ".into()]),
            ..Default::default()
        });
        assert_eq!(s.idle_threshold_secs, 60);
        assert_eq!(s.exclusions, vec!["Spotify"]);
        s.apply(LocalSettingsPatch { idle_threshold_secs: Some(99_999), ..Default::default() });
        assert_eq!(s.idle_threshold_secs, 3600);
    }

    #[test]
    fn apply_caps_list_size_and_entry_length() {
        let mut s = LocalSettings::default();
        let many: Vec<String> = (0..150).map(|i| format!("app{i}")).collect();
        s.apply(LocalSettingsPatch { never_idle: Some(many), ..Default::default() });
        assert_eq!(s.never_idle.len(), 100);
        s.apply(LocalSettingsPatch {
            exclusions: Some(vec!["y".repeat(200)]),
            ..Default::default()
        });
        assert_eq!(s.exclusions[0].chars().count(), 64);
    }

    #[test]
    fn apply_leaves_unpatched_fields_alone() {
        let mut s = LocalSettings::default();
        let id = s.device_id.clone();
        s.apply(LocalSettingsPatch { paused: Some(true), ..Default::default() });
        assert!(s.paused);
        assert_eq!(s.device_id, id);
        assert_eq!(s.idle_threshold_secs, 300);
    }

    #[test]
    fn recent_apps_mru_dedup_and_cap() {
        let mut s = LocalSettings::default();
        assert!(s.add_recent_app("VS Code"));
        assert!(!s.add_recent_app("VS Code"));
        assert!(s.add_recent_app("Chrome"));
        assert_eq!(s.recent_apps, vec!["Chrome", "VS Code"]);
        assert!(!s.add_recent_app("VS Code")); // already present: no save cue
        assert_eq!(s.recent_apps, vec!["VS Code", "Chrome"]); // ...but moved to front
        assert!(!s.add_recent_app("   "));
        for i in 0..80 {
            s.add_recent_app(&format!("app{i}"));
        }
        assert_eq!(s.recent_apps.len(), 50);
        assert_eq!(s.recent_apps[0], "app79");
    }

    #[test]
    fn re_adding_an_app_moves_it_to_front() {
        let mut s = LocalSettings::default();
        assert!(s.add_recent_app("A"));
        assert!(s.add_recent_app("B"));
        assert!(!s.add_recent_app("a")); // case-insensitive; stored spelling kept
        assert_eq!(s.recent_apps, vec!["A", "B"]);
        // the main app survives a flood of new ones while it keeps being re-added
        for i in 0..60 {
            s.add_recent_app(&format!("x{i}"));
            s.add_recent_app("A");
        }
        assert_eq!(s.recent_apps.len(), 50);
        assert_eq!(s.recent_apps[0], "A");
    }
}
