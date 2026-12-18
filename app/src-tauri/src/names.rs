#![allow(dead_code)] // consumed by later tasks (core, commands)
//! Friendly app names: bundle id / exe name -> display name.

use serde::Deserialize;
use std::collections::HashMap;

const MAX_NAME_CHARS: usize = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Names {
    apps: HashMap<String, String>,
    #[serde(rename = "neverIdle")]
    pub never_idle_defaults: Vec<String>,
}

impl Names {
    pub fn builtin() -> Names {
        serde_json::from_str(include_str!("names.json")).expect("names.json is valid")
    }

    /// Precedence: overrides[id], overrides[raw], apps[id], apps[raw], cleaned raw,
    /// then the last `.`-component of `id` (file stem for `.exe`). Empty -> `None`.
    pub fn display_name(
        &self,
        id: &str,
        raw_name: &str,
        overrides: &HashMap<String, String>,
    ) -> Option<String> {
        let lookup = |key: &str| {
            if key.is_empty() {
                None
            } else {
                overrides.get(key).map(String::as_str)
            }
        };
        let app = |key: &str| {
            if key.is_empty() {
                None
            } else {
                // exe names are matched case-insensitively (the keys of `.exe` entries are lowercase)
                self.apps
                    .get(key)
                    .or_else(|| if key.to_lowercase().ends_with(".exe") { self.apps.get(&key.to_lowercase()) } else { None })
                    .map(String::as_str)
            }
        };
        let chosen = lookup(id)
            .or_else(|| lookup(raw_name))
            .or_else(|| app(id))
            .or_else(|| app(raw_name));
        if let Some(name) = chosen {
            return clean(name);
        }
        clean(raw_name).or_else(|| clean(&id_tail(id)))
    }
}

/// Invisible format characters (bidi marks, zero-width, BOM) that some apps put in their names.
fn is_invisible_format(c: char) -> bool {
    matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}')
}

/// Strip control and invisible format characters, trim, cut to 64 chars; empty -> `None`.
pub fn clean(s: &str) -> Option<String> {
    let stripped: String = s.chars().filter(|c| !c.is_control() && !is_invisible_format(*c)).collect();
    let cut: String = stripped.trim().chars().take(MAX_NAME_CHARS).collect();
    let cut = cut.trim().to_string();
    if cut.is_empty() {
        None
    } else {
        Some(cut)
    }
}

/// Last `.`-component of a bundle id, or the file stem of an `.exe`.
fn id_tail(id: &str) -> String {
    let id = id.trim();
    if id.to_lowercase().ends_with(".exe") {
        id[..id.len() - 4].to_string()
    } else {
        id.rsplit('.').next().unwrap_or("").to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none() -> HashMap<String, String> {
        HashMap::new()
    }

    #[test]
    fn builtin_parses_and_has_seeds() {
        let n = Names::builtin();
        assert!(n.never_idle_defaults.iter().any(|s| s == "VLC"));
        assert!(n.never_idle_defaults.iter().any(|s| s == "War Thunder"));
    }

    #[test]
    fn known_apps_map_by_id() {
        let n = Names::builtin();
        assert_eq!(n.display_name("com.microsoft.VSCode", "Code", &none()), Some("VS Code".into()));
        assert_eq!(n.display_name("aces.exe", "aces", &none()), Some("War Thunder".into()));
    }

    #[test]
    fn windows_exes_map_case_insensitively() {
        let n = Names::builtin();
        for (id, want) in [
            ("code.exe", "VS Code"),
            ("Code.exe", "VS Code"),
            ("chrome.exe", "Google Chrome"),
            ("msedge.exe", "Microsoft Edge"),
            ("discord.exe", "Discord"),
            ("spotify.exe", "Spotify"),
            ("steam.exe", "Steam"),
            ("aces.exe", "War Thunder"),
            ("photoshop.exe", "Photoshop"),
            ("explorer.exe", "File Explorer"),
            ("windowsterminal.exe", "Terminal"),
            ("vlc.exe", "VLC"),
        ] {
            assert_eq!(n.display_name(id, "whatever", &none()), Some(want.into()), "{id}");
        }
    }

    #[test]
    fn known_apps_map_by_raw_name_when_id_unknown() {
        let mut n = Names::builtin();
        n.apps.insert("Weird Name".into(), "Nice Name".into());
        assert_eq!(n.display_name("x.y.z", "Weird Name", &none()), Some("Nice Name".into()));
    }

    #[test]
    fn override_beats_builtin_by_raw_name_and_by_id() {
        let n = Names::builtin();
        let by_raw = HashMap::from([("Code".to_string(), "Editor".to_string())]);
        assert_eq!(n.display_name("com.microsoft.VSCode", "Code", &by_raw), Some("Editor".into()));
        let by_id = HashMap::from([("com.microsoft.VSCode".to_string(), "Mine".to_string())]);
        assert_eq!(n.display_name("com.microsoft.VSCode", "Code", &by_id), Some("Mine".into()));
    }

    #[test]
    fn id_override_beats_raw_override() {
        let n = Names::builtin();
        let o = HashMap::from([
            ("a.b".to_string(), "ById".to_string()),
            ("Raw".to_string(), "ByRaw".to_string()),
        ]);
        assert_eq!(n.display_name("a.b", "Raw", &o), Some("ById".into()));
    }

    #[test]
    fn falls_back_to_raw_then_id_tail() {
        let n = Names::builtin();
        assert_eq!(n.display_name("com.unknown.SomeApp", "Some App", &none()), Some("Some App".into()));
        assert_eq!(n.display_name("com.unknown.SomeApp", "", &none()), Some("SomeApp".into()));
        assert_eq!(n.display_name("tool.exe", "", &none()), Some("tool".into()));
    }

    #[test]
    fn junk_names_become_none() {
        let n = Names::builtin();
        assert_eq!(n.display_name("", " \u{7} ", &none()), None);
        assert_eq!(n.display_name("", "", &none()), None);
    }

    #[test]
    fn long_and_control_names_are_cleaned_and_cut() {
        let n = Names::builtin();
        let long = "x".repeat(200);
        assert_eq!(n.display_name("", &long, &none()).unwrap().chars().count(), 64);
        assert_eq!(n.display_name("", "A\u{7}b\nc", &none()), Some("Abc".into()));
        // WhatsApp's process name starts with U+200E LEFT-TO-RIGHT MARK
        assert_eq!(n.display_name("", "\u{200e}WhatsApp", &none()), Some("WhatsApp".into()));
        assert_eq!(n.display_name("", "\u{200b}\u{feff}", &none()), None);
    }
}
