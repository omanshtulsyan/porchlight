//! Native tray menu. `plan` (pure) lays the model out as a menu description;
//! `Tray` builds it once and afterwards only patches text and check marks in place,
//! rebuilding the whole menu only when the ordered set of item ids changes.

use crate::tray_model::{MenuModel, Row, TrayIcon};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::AppHandle;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayAction {
    OpenPerson(String),
    ToggleShare,
    ToggleInvisible,
    Open,
    Quit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Entry {
    Item { id: String, text: String, enabled: bool },
    Check { id: String, text: String, checked: bool },
    Sub { id: String, text: String, children: Vec<Entry> },
    Sep,
}

impl Entry {
    fn item(id: impl Into<String>, text: impl Into<String>, enabled: bool) -> Entry {
        Entry::Item { id: id.into(), text: text.into(), enabled }
    }

    /// Ids in menu order (separators have none), submenu id before its children.
    fn collect_ids(&self, out: &mut Vec<String>) {
        match self {
            Entry::Item { id, .. } | Entry::Check { id, .. } => out.push(id.clone()),
            Entry::Sub { id, children, .. } => {
                out.push(id.clone());
                children.iter().for_each(|c| c.collect_ids(out));
            }
            Entry::Sep => {}
        }
    }
}

fn people(rows: &[Row]) -> Vec<Entry> {
    rows.iter().map(|r| Entry::item(format!("person:{}", r.id), r.label.clone(), true)).collect()
}

/// The whole menu as data. Signed out shows only the header, Open and Quit.
fn plan(m: &MenuModel) -> Vec<Entry> {
    let mut out = vec![Entry::item("header", m.header.clone(), false)];
    if m.signed_in {
        out.push(Entry::Sep);
        for (n, s) in m.sections.iter().enumerate() {
            out.push(Entry::item(format!("section:{n}"), s.title.clone(), false));
            out.extend(people(&s.rows));
            if !s.more.is_empty() {
                out.push(Entry::Sub {
                    id: format!("more:{n}"),
                    text: format!("More ({})", s.more.len()),
                    children: people(&s.more),
                });
            }
            if !s.offline.is_empty() {
                out.push(Entry::Sub {
                    id: format!("offline:{n}"),
                    text: format!("Offline ({})", s.offline.len()),
                    children: people(&s.offline),
                });
            }
        }
        out.push(Entry::Sep);
        out.push(Entry::Check { id: "toggle:share".into(), text: "Share what I'm using".into(), checked: m.share_on });
        out.push(Entry::Check { id: "toggle:invisible".into(), text: "Invisible".into(), checked: m.invisible_on });
    }
    out.push(Entry::Sep);
    out.push(Entry::item("open", "Open Porchlight…", true));
    out.push(Entry::item("quit", "Quit", true));
    out
}

fn ids_of(entries: &[Entry]) -> Vec<String> {
    let mut ids = Vec::new();
    entries.iter().for_each(|e| e.collect_ids(&mut ids));
    ids
}

fn action_for(id: &str) -> Option<TrayAction> {
    match id {
        "toggle:share" => Some(TrayAction::ToggleShare),
        "toggle:invisible" => Some(TrayAction::ToggleInvisible),
        "open" => Some(TrayAction::Open),
        "quit" => Some(TrayAction::Quit),
        _ => id.strip_prefix("person:").map(|p| TrayAction::OpenPerson(p.to_string())),
    }
}

enum Handle {
    Item(MenuItem<tauri::Wry>),
    Check(CheckMenuItem<tauri::Wry>),
    Sub(Submenu<tauri::Wry>),
}

struct Shown {
    ids: Vec<String>,
    handles: HashMap<String, Handle>,
    icon: Option<TrayIcon>,
    title: Option<Option<String>>,
    tooltip: Option<String>,
}

pub struct Tray {
    app: AppHandle,
    icon: tauri::tray::TrayIcon,
    shown: Mutex<Shown>,
}

#[cfg(windows)]
fn icon_image(i: TrayIcon) -> tauri::Result<Image<'static>> {
    // Coloured 32x32 variants; Windows has no template icons.
    let bytes: &[u8] = match i {
        TrayIcon::Online => include_bytes!("../icons/tray-online-win.png"),
        TrayIcon::Invisible => include_bytes!("../icons/tray-invisible-win.png"),
        TrayIcon::Paused => include_bytes!("../icons/tray-paused-win.png"),
    };
    Image::from_bytes(bytes).map(|i| i.to_owned())
}

#[cfg(not(windows))]
fn icon_image(i: TrayIcon) -> tauri::Result<Image<'static>> {
    let bytes: &[u8] = match i {
        TrayIcon::Online => include_bytes!("../icons/tray-online.png"),
        TrayIcon::Invisible => include_bytes!("../icons/tray-invisible.png"),
        TrayIcon::Paused => include_bytes!("../icons/tray-paused.png"),
    };
    Image::from_bytes(bytes).map(|i| i.to_owned())
}

impl Tray {
    pub fn new(app: &AppHandle, on: impl Fn(TrayAction) + Send + Sync + 'static) -> tauri::Result<Tray> {
        let on = Arc::new(on);
        let menu = Menu::new(app)?;
        let icon = TrayIconBuilder::with_id("main")
            .icon_templated(icon_image(TrayIcon::Online)?)
            .menu(&menu)
            .show_menu_on_left_click(true)
            .on_menu_event(move |_app, event| {
                if let Some(action) = action_for(event.id().as_ref()) {
                    on(action);
                }
            })
            .build(app)?;
        Ok(Tray {
            app: app.clone(),
            icon,
            shown: Mutex::new(Shown { ids: Vec::new(), handles: HashMap::new(), icon: None, title: None, tooltip: None }),
        })
    }

    pub fn render(&self, m: &MenuModel) -> tauri::Result<()> {
        let entries = plan(m);
        let ids = ids_of(&entries);
        let mut shown = self.shown.lock().unwrap_or_else(|e| e.into_inner());

        if shown.ids == ids && !ids.is_empty() {
            patch(&entries, &shown.handles)?;
        } else {
            let mut handles = HashMap::new();
            let built = build(&self.app, &entries, &mut handles)?;
            let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = built.iter().map(|b| b.as_ref()).collect();
            let menu = Menu::with_items(&self.app, &refs)?;
            self.icon.set_menu(Some(menu))?;
            shown.ids = ids;
            shown.handles = handles;
        }

        if shown.icon != Some(m.icon) {
            self.icon.set_icon_templated(Some(icon_image(m.icon)?))?;
            shown.icon = Some(m.icon);
        }
        if shown.title.as_ref() != Some(&m.title) {
            self.icon.set_title(m.title.as_deref())?;
            shown.title = Some(m.title.clone());
        }
        #[cfg(windows)]
        if shown.tooltip.as_deref() != Some(m.tooltip.as_str()) {
            self.icon.set_tooltip(Some(m.tooltip.as_str()))?;
            shown.tooltip = Some(m.tooltip.clone());
        }
        #[cfg(not(windows))]
        let _ = &mut shown.tooltip; // the tooltip is a Windows feature; macOS shows the count as the title
        Ok(())
    }
}

type Built = Box<dyn IsMenuItem<tauri::Wry>>;

fn build(app: &AppHandle, entries: &[Entry], handles: &mut HashMap<String, Handle>) -> tauri::Result<Vec<Built>> {
    let mut out: Vec<Built> = Vec::new();
    for e in entries {
        match e {
            Entry::Item { id, text, enabled } => {
                let item = MenuItem::with_id(app, id.as_str(), text, *enabled, None::<&str>)?;
                handles.insert(id.clone(), Handle::Item(item.clone()));
                out.push(Box::new(item));
            }
            Entry::Check { id, text, checked } => {
                let item = CheckMenuItem::with_id(app, id.as_str(), text, true, *checked, None::<&str>)?;
                handles.insert(id.clone(), Handle::Check(item.clone()));
                out.push(Box::new(item));
            }
            Entry::Sub { id, text, children } => {
                let kids = build(app, children, handles)?;
                let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = kids.iter().map(|k| k.as_ref()).collect();
                let sub = Submenu::with_id_and_items(app, id.as_str(), text, true, &refs)?;
                handles.insert(id.clone(), Handle::Sub(sub.clone()));
                out.push(Box::new(sub));
            }
            Entry::Sep => out.push(Box::new(PredefinedMenuItem::separator(app)?)),
        }
    }
    Ok(out)
}

fn patch(entries: &[Entry], handles: &HashMap<String, Handle>) -> tauri::Result<()> {
    for e in entries {
        match e {
            Entry::Item { id, text, .. } => {
                if let Some(Handle::Item(h)) = handles.get(id) {
                    h.set_text(text)?;
                }
            }
            Entry::Check { id, text, checked } => {
                if let Some(Handle::Check(h)) = handles.get(id) {
                    h.set_text(text)?;
                    h.set_checked(*checked)?;
                }
            }
            Entry::Sub { id, text, children } => {
                if let Some(Handle::Sub(h)) = handles.get(id) {
                    h.set_text(text)?;
                }
                patch(children, handles)?;
            }
            Entry::Sep => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tray_model::Section;

    fn row(id: &str, label: &str) -> Row {
        Row { id: id.into(), label: label.into() }
    }

    fn model(rows: Vec<Row>, more: Vec<Row>, offline: Vec<Row>) -> MenuModel {
        MenuModel {
            header: "You — Online".into(),
            title: None,
            tooltip: String::new(),
            icon: TrayIcon::Online,
            sections: vec![Section { title: "Friends".into(), rows, more, offline }],
            share_on: true,
            invisible_on: false,
            signed_in: true,
        }
    }

    #[test]
    fn ids_follow_the_documented_scheme() {
        let m = model(vec![row("a", "● a")], vec![row("b", "● b")], vec![row("c", "○ c")]);
        assert_eq!(
            ids_of(&plan(&m)),
            ["header", "section:0", "person:a", "more:0", "person:b", "offline:0", "person:c",
             "toggle:share", "toggle:invisible", "open", "quit"]
        );
    }

    #[test]
    fn submenus_carry_counts_and_empty_ones_are_omitted() {
        let m = model(vec![], vec![row("b", "x"), row("d", "y")], vec![]);
        let entries = plan(&m);
        assert!(entries.contains(&Entry::Sub {
            id: "more:0".into(),
            text: "More (2)".into(),
            children: vec![Entry::item("person:b", "x", true), Entry::item("person:d", "y", true)],
        }));
        assert!(!ids_of(&entries).contains(&"offline:0".to_string()));
    }

    #[test]
    fn label_change_keeps_ids_but_membership_change_does_not() {
        let a = ids_of(&plan(&model(vec![row("a", "● a — VS Code")], vec![], vec![])));
        let b = ids_of(&plan(&model(vec![row("a", "● a — Chrome")], vec![], vec![])));
        let c = ids_of(&plan(&model(vec![row("a", "● a"), row("z", "● z")], vec![], vec![])));
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn toggles_reflect_the_model() {
        let mut m = model(vec![], vec![], vec![]);
        m.share_on = false;
        m.invisible_on = true;
        let entries = plan(&m);
        assert!(entries.contains(&Entry::Check { id: "toggle:share".into(), text: "Share what I'm using".into(), checked: false }));
        assert!(entries.contains(&Entry::Check { id: "toggle:invisible".into(), text: "Invisible".into(), checked: true }));
    }

    #[test]
    fn signed_out_shows_header_open_quit_only() {
        let mut m = model(vec![], vec![], vec![]);
        m.signed_in = false;
        m.header = "Not signed in".into();
        assert_eq!(ids_of(&plan(&m)), ["header", "open", "quit"]);
    }

    #[test]
    fn menu_event_ids_map_to_actions() {
        assert_eq!(action_for("person:abc"), Some(TrayAction::OpenPerson("abc".into())));
        assert_eq!(action_for("toggle:share"), Some(TrayAction::ToggleShare));
        assert_eq!(action_for("toggle:invisible"), Some(TrayAction::ToggleInvisible));
        assert_eq!(action_for("open"), Some(TrayAction::Open));
        assert_eq!(action_for("quit"), Some(TrayAction::Quit));
        assert_eq!(action_for("header"), None);
        assert_eq!(action_for("section:0"), None);
    }
}
