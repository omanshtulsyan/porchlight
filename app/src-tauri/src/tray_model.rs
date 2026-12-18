//! Pure menu model: turns the UI state into what the tray should show.
//! Also owns the UI state types, which double as the dashboard's JSON.

use crate::protocol::{DeviceState, FriendRequest, PresenceView, User, ViewState, Visibility};
use serde::Serialize;

/// People listed directly in the menu before the rest go under "More (N)".
const MAX_ROWS: usize = 15;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Connection {
    SignedOut,
    Connecting,
    Online,
    Offline,
    /// The server speaks a newer protocol; this build can no longer connect.
    UpdateRequired,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnUi {
    pub state: DeviceState,
    pub app: Option<String>,
    pub paused: bool,
    pub invisible: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonUi {
    pub user: User,
    pub presence: PresenceView,
    pub line: String,
    pub visibility: Visibility,
    pub is_friend: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiState {
    pub signed_in: bool,
    pub server: String,
    /// The build's official server, always, so the UI can offer it after a custom one was used.
    pub official_server: String,
    pub me: Option<User>,
    pub connection: Connection,
    pub own: OwnUi,
    pub people: Vec<PersonUi>,
    pub incoming: Vec<FriendRequest>,
    pub outgoing: Vec<FriendRequest>,
    pub blocks: Vec<User>,
    pub default_visibility: Visibility,
    pub server_now_ms: u64,
}

impl UiState {
    pub fn signed_out(server: String) -> Self {
        UiState {
            signed_in: false,
            server,
            official_server: crate::constants::DEFAULT_SERVER.to_string(),
            me: None,
            connection: Connection::SignedOut,
            own: OwnUi { state: DeviceState::Active, app: None, paused: false, invisible: false },
            people: Vec::new(),
            incoming: Vec::new(),
            outgoing: Vec::new(),
            blocks: Vec::new(),
            default_visibility: Visibility::Full,
            server_now_ms: 0,
        }
    }
}

/// `<1m`, `{m}m`, `{h}h`, `{d}d`.
pub fn fmt_dur(ms: u64) -> String {
    let mins = ms / 60_000;
    if mins < 1 {
        "<1m".to_string()
    } else if mins < 60 {
        format!("{mins}m")
    } else if mins < 24 * 60 {
        format!("{}h", mins / 60)
    } else {
        format!("{}d", mins / (24 * 60))
    }
}

/// Elapsed time since `since_ms` as seen by the server clock (never negative).
fn since(now: u64, since_ms: i64) -> u64 {
    now.saturating_sub(since_ms.max(0) as u64)
}

pub fn status_line(p: &PresenceView, server_now_ms: u64) -> String {
    match p.state {
        ViewState::Online => match (&p.app, p.app_since) {
            (Some(app), Some(at)) => {
                let dur = fmt_dur(since(server_now_ms, at));
                if dur == "<1m" {
                    app.clone()
                } else {
                    format!("{app} · {dur}")
                }
            }
            (Some(app), None) => app.clone(),
            (None, _) => "Online".to_string(),
        },
        ViewState::Idle => match p.idle_since {
            Some(at) => format!("Idle {}", fmt_dur(since(server_now_ms, at))),
            None => "Idle".to_string(),
        },
        ViewState::Offline => match p.last_seen {
            Some(at) => {
                let ms = since(server_now_ms, at);
                if ms < 60_000 {
                    "just now".to_string()
                } else {
                    format!("{} ago", fmt_dur(ms))
                }
            }
            None => "Offline".to_string(),
        },
    }
}

pub fn header(s: &UiState) -> String {
    if !s.signed_in {
        return "Not signed in".to_string();
    }
    match s.connection {
        Connection::SignedOut => return "Not signed in".to_string(),
        Connection::Connecting => return "You — Connecting…".to_string(),
        Connection::Offline => return "You — Offline".to_string(),
        Connection::UpdateRequired => return "Update required".to_string(),
        Connection::Online => {}
    }
    if s.own.invisible {
        "You — Invisible".to_string()
    } else if s.own.state == DeviceState::Idle {
        "You — Idle".to_string()
    } else if s.own.paused {
        "You — Online · sharing paused".to_string()
    } else if let Some(app) = &s.own.app {
        format!("You — Online · {app}")
    } else {
        "You — Online".to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayIcon {
    Online,
    Invisible,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    pub title: String,
    pub rows: Vec<Row>,
    pub more: Vec<Row>,
    pub offline: Vec<Row>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuModel {
    pub header: String,
    pub title: Option<String>,
    /// Hover text (shown on Windows): "Porchlight — 3 friends online".
    pub tooltip: String,
    pub icon: TrayIcon,
    pub sections: Vec<Section>,
    pub share_on: bool,
    pub invisible_on: bool,
    pub signed_in: bool,
}

fn glyph(s: ViewState) -> &'static str {
    match s {
        ViewState::Online => "●",
        ViewState::Idle => "◐",
        ViewState::Offline => "○",
    }
}

fn row(p: &PersonUi, now: u64) -> Row {
    Row {
        id: p.user.id.clone(),
        label: format!("{} {} — {}", glyph(p.presence.state), p.presence.display_name, status_line(&p.presence, now)),
    }
}

/// Tray tooltip: the live friend count while connected, otherwise the reason there is none.
pub fn tooltip(s: &UiState, live_count: usize) -> String {
    if !s.signed_in {
        return "Porchlight — not signed in".to_string();
    }
    match s.connection {
        Connection::SignedOut => "Porchlight — not signed in".to_string(),
        Connection::UpdateRequired => "Porchlight — update required".to_string(),
        Connection::Connecting | Connection::Offline => "Porchlight — offline".to_string(),
        Connection::Online if live_count == 1 => "Porchlight — 1 friend online".to_string(),
        Connection::Online => format!("Porchlight — {live_count} friends online"),
    }
}

pub fn menu_model(s: &UiState) -> MenuModel {
    let now = s.server_now_ms;
    let key = |p: &&PersonUi| p.presence.display_name.to_lowercase();
    let mut online: Vec<&PersonUi> = s.people.iter().filter(|p| p.presence.state == ViewState::Online).collect();
    let mut idle: Vec<&PersonUi> = s.people.iter().filter(|p| p.presence.state == ViewState::Idle).collect();
    let mut offline: Vec<&PersonUi> = s.people.iter().filter(|p| p.presence.state == ViewState::Offline).collect();
    online.sort_by_key(key);
    idle.sort_by_key(key);
    // Most recently seen first, never-seen last.
    offline.sort_by(|a, b| b.presence.last_seen.cmp(&a.presence.last_seen).then_with(|| key(a).cmp(&key(b))));

    let live: Vec<Row> = online.iter().chain(idle.iter()).map(|p| row(p, now)).collect();
    let live_count = live.len();
    let mut rows = live;
    let more = if rows.len() > MAX_ROWS { rows.split_off(MAX_ROWS) } else { Vec::new() };

    let icon = if s.own.invisible {
        TrayIcon::Invisible
    } else if s.own.paused {
        TrayIcon::Paused
    } else {
        TrayIcon::Online
    };

    MenuModel {
        header: header(s),
        title: (live_count > 0).then(|| live_count.to_string()),
        tooltip: tooltip(s, live_count),
        icon,
        sections: vec![Section {
            title: "Friends".to_string(),
            rows,
            more,
            offline: offline.iter().map(|p| row(p, now)).collect(),
        }],
        share_on: !s.own.paused,
        invisible_on: s.own.invisible,
        signed_in: s.signed_in,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_766_000_000_000;

    fn view(name: &str, state: ViewState) -> PresenceView {
        PresenceView {
            id: format!("id-{name}"),
            username: name.to_string(),
            display_name: name.to_string(),
            state,
            app: None,
            app_since: None,
            idle_since: None,
            last_seen: None,
        }
    }
    fn online(app: &str, since: u64) -> PresenceView {
        PresenceView { app: Some(app.into()), app_since: Some(since as i64), ..view("x", ViewState::Online) }
    }
    fn online_no_app() -> PresenceView {
        view("x", ViewState::Online)
    }
    fn idle(since: u64) -> PresenceView {
        PresenceView { idle_since: Some(since as i64), ..view("x", ViewState::Idle) }
    }
    fn offline(last_seen: Option<u64>) -> PresenceView {
        PresenceView { last_seen: last_seen.map(|v| v as i64), ..view("x", ViewState::Offline) }
    }

    fn person(p: PresenceView) -> PersonUi {
        PersonUi {
            user: User { id: p.id.clone(), username: p.username.clone(), display_name: p.display_name.clone() },
            line: String::new(),
            presence: p,
            visibility: Visibility::Full,
            is_friend: true,
        }
    }

    fn base() -> UiState {
        UiState {
            signed_in: true,
            connection: Connection::Online,
            server_now_ms: NOW,
            ..UiState::signed_out("http://x".into())
        }
    }

    /// (name, "offline" | "idle" | app) per person.
    fn state_with(people: &[(&str, &str)]) -> UiState {
        let mut s = base();
        for (name, what) in people {
            let mut p = match *what {
                "offline" => offline(Some(NOW - 3 * 3_600_000)),
                "idle" => idle(NOW - 12 * 60_000),
                app => online(app, NOW - 2 * 3_600_000),
            };
            p.id = format!("id-{name}");
            p.username = name.to_string();
            p.display_name = name.to_string();
            s.people.push(person(p));
        }
        s
    }

    fn own(state: DeviceState, app: Option<&str>, paused: bool, invisible: bool) -> UiState {
        UiState { own: OwnUi { state, app: app.map(String::from), paused, invisible }, ..base() }
    }

    #[test]
    fn tooltips() {
        let mut s = state_with(&[("a", "VS Code"), ("b", "idle"), ("c", "offline")]);
        assert_eq!(menu_model(&s).tooltip, "Porchlight — 2 friends online");
        s.people.truncate(1);
        assert_eq!(menu_model(&s).tooltip, "Porchlight — 1 friend online");
        s.people.clear();
        assert_eq!(menu_model(&s).tooltip, "Porchlight — 0 friends online");
        s.connection = Connection::Offline;
        assert_eq!(menu_model(&s).tooltip, "Porchlight — offline");
        s.connection = Connection::Connecting;
        assert_eq!(menu_model(&s).tooltip, "Porchlight — offline");
        s.connection = Connection::UpdateRequired;
        assert_eq!(menu_model(&s).tooltip, "Porchlight — update required");
        assert_eq!(menu_model(&UiState::signed_out("http://x".into())).tooltip, "Porchlight — not signed in");
    }

    #[test]
    fn durations() {
        assert_eq!(fmt_dur(30_000), "<1m");
        assert_eq!(fmt_dur(12 * 60_000), "12m");
        assert_eq!(fmt_dur(2 * 3_600_000), "2h");
        assert_eq!(fmt_dur(3 * 86_400_000), "3d");
        assert_eq!(fmt_dur(59 * 60_000 + 59_000), "59m");
        assert_eq!(fmt_dur(24 * 3_600_000), "1d");
    }

    #[test]
    fn status_lines() {
        assert_eq!(status_line(&online("VS Code", NOW - 2 * 3_600_000), NOW), "VS Code · 2h");
        assert_eq!(status_line(&online("Spotify", NOW - 20_000), NOW), "Spotify");
        assert_eq!(status_line(&online_no_app(), NOW), "Online");
        assert_eq!(status_line(&idle(NOW - 12 * 60_000), NOW), "Idle 12m");
        assert_eq!(status_line(&offline(Some(NOW - 3 * 3_600_000)), NOW), "3h ago");
        assert_eq!(status_line(&offline(Some(NOW - 10_000)), NOW), "just now");
        assert_eq!(status_line(&offline(None), NOW), "Offline");
    }

    #[test]
    fn menu_rows_and_title() {
        let m = menu_model(&state_with(&[("rahul", "VS Code"), ("aditi", "idle"), ("sam", "offline")]));
        assert_eq!(m.sections[0].title, "Friends");
        assert_eq!(m.sections[0].rows[0].label, "● rahul — VS Code · 2h");
        assert_eq!(m.sections[0].rows[1].label, "◐ aditi — Idle 12m");
        assert_eq!(m.sections[0].offline[0].label, "○ sam — 3h ago");
        assert_eq!(m.sections[0].rows[0].id, "id-rahul");
        assert_eq!(m.title.as_deref(), Some("2"));
        assert!(m.signed_in && m.share_on && !m.invisible_on);
        assert_eq!(m.icon, TrayIcon::Online);
    }

    #[test]
    fn headers() {
        assert_eq!(header(&own(DeviceState::Active, Some("VS Code"), false, false)), "You — Online · VS Code");
        assert_eq!(header(&own(DeviceState::Active, None, false, false)), "You — Online");
        assert_eq!(header(&own(DeviceState::Active, None, true, false)), "You — Online · sharing paused");
        assert_eq!(header(&own(DeviceState::Idle, None, false, true)), "You — Invisible");
        assert_eq!(header(&own(DeviceState::Idle, Some("X"), false, false)), "You — Idle");
        let connecting = UiState { connection: Connection::Connecting, ..base() };
        assert_eq!(header(&connecting), "You — Connecting…");
        let offline = UiState { connection: Connection::Offline, ..base() };
        assert_eq!(header(&offline), "You — Offline");
        let stale = UiState { connection: Connection::UpdateRequired, ..base() };
        assert_eq!(header(&stale), "Update required");
    }

    #[test]
    fn invisible_beats_paused_for_icon() {
        let m = menu_model(&own(DeviceState::Active, None, true, true));
        assert_eq!(m.icon, TrayIcon::Invisible);
        assert!(!m.share_on && m.invisible_on);
        assert_eq!(menu_model(&own(DeviceState::Active, None, true, false)).icon, TrayIcon::Paused);
    }

    #[test]
    fn caps_rows_at_fifteen() {
        let names: Vec<String> = (0..20).map(|i| format!("p{i:02}")).collect();
        let list: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), "VS Code")).collect();
        let m = menu_model(&state_with(&list));
        assert_eq!(m.sections[0].rows.len(), 15);
        assert_eq!(m.sections[0].more.len(), 5);
        assert_eq!(m.sections[0].more[0].id, "id-p15");
        assert_eq!(m.title.as_deref(), Some("20"));
    }

    #[test]
    fn online_before_idle_and_sorted_case_insensitively() {
        let m = menu_model(&state_with(&[("zed", "idle"), ("Bob", "VS Code"), ("amy", "VS Code"), ("carl", "idle")]));
        let ids: Vec<&str> = m.sections[0].rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["id-amy", "id-Bob", "id-carl", "id-zed"]);
    }

    #[test]
    fn offline_sorted_by_last_seen_desc_null_last() {
        let mut s = base();
        for (name, seen) in [("never", None), ("old", Some(NOW - 5 * 3_600_000)), ("recent", Some(NOW - 3_600_000))] {
            let mut p = offline(seen);
            p.id = format!("id-{name}");
            p.display_name = name.into();
            s.people.push(person(p));
        }
        let m = menu_model(&s);
        let ids: Vec<&str> = m.sections[0].offline.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["id-recent", "id-old", "id-never"]);
        assert_eq!(m.title, None);
    }

    #[test]
    fn signed_out_model() {
        let s = UiState::signed_out("http://x".into());
        assert_eq!(header(&s), "Not signed in");
        let m = menu_model(&s);
        assert!(!m.signed_in);
        assert_eq!(m.header, "Not signed in");
        assert_eq!(m.title, None);
    }

    #[test]
    fn server_clock_drives_output_not_the_local_clock() {
        // Formatting depends only on UiState.server_now_ms, so a skewed local clock is irrelevant.
        let mut s = state_with(&[("rahul", "VS Code")]);
        assert_eq!(menu_model(&s).sections[0].rows[0].label, "● rahul — VS Code · 2h");
        s.server_now_ms += 10 * 60_000;
        assert_eq!(menu_model(&s).sections[0].rows[0].label, "● rahul — VS Code · 2h");
        s.server_now_ms += 60 * 60_000;
        assert_eq!(menu_model(&s).sections[0].rows[0].label, "● rahul — VS Code · 3h");
    }

    #[test]
    fn ui_state_serializes_camel_case() {
        let v = serde_json::to_value(UiState::signed_out("http://x".into())).unwrap();
        assert_eq!(v["connection"], "signedOut");
        assert_eq!(v["defaultVisibility"], "full");
        assert_eq!(v["serverNowMs"], 0);
        assert_eq!(v["own"]["state"], "active");
    }
}
