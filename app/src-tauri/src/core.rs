//! The core loop: one task that turns detection events, WebSocket events and
//! commands into presence updates, UI state and tray renders.

use crate::api::{Api, ApiError};
use crate::constants::{IDLE_SAMPLE_MS, PROTOCOL_VERSION};
use crate::detect::{DetectEvent, Platform};
use crate::names::Names;
use crate::presence::{MachineConfig, Outgoing, PresenceMachine};
use crate::protocol::{ClientMsg, Graph, PresenceView, ServerMsg, ServerSettings, User, ViewState, Visibility};
use crate::session::{self, Session};
use crate::settings::LocalSettings;
use crate::tray::Tray;
use crate::tray_model::{menu_model, status_line, Connection, OwnUi, PersonUi, UiState};
use crate::ws::{spawn_session, ws_url, WsCmd, WsConfig, WsEvent};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::time::{interval_at, sleep, timeout, Instant};

const RERENDER_SECS: u64 = 60;
const QUIT_GRACE_MS: u64 = 500;
/// The server keeps a dropped device online this long; a longer gap restarts the app timer.
const GRACE_MS: u64 = 60_000;

/// Sent by the tray, the dashboard commands and the app lifecycle.
pub enum CoreCmd {
    SignedIn(Session),
    SignedOut,
    SettingsChanged(LocalSettings),
    RefreshGraph,
    SetInvisible(bool),
    Quit,
    /// The process is already exiting (Cmd-Q, Apple event, logout): send `bye`, wait
    /// briefly for it to flush, then ack. Does not call `app.exit`.
    Flush(std::sync::mpsc::Sender<()>),
}

pub struct CoreHandle {
    pub tx: UnboundedSender<CoreCmd>,
    pub state: Arc<Mutex<UiState>>,
}

/// Results of work spawned off the loop (HTTP calls never block it).
enum Internal {
    Graph(Result<Graph, ApiError>),
    Settings(Result<(ServerSettings, User), ApiError>),
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn machine_config(s: &LocalSettings) -> MachineConfig {
    MachineConfig {
        idle_threshold_secs: s.idle_threshold_secs,
        exclusions: s.exclusions.clone(),
        never_idle: s.never_idle.clone(),
        paused: s.paused,
    }
}

/// Awaits the next WebSocket event, or never when there is no live session.
async fn next_ws(rx: &mut Option<UnboundedReceiver<WsEvent>>) -> Option<WsEvent> {
    match rx {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

struct Core {
    app: AppHandle,
    platform: Arc<dyn Platform>,
    dir: PathBuf,
    settings: LocalSettings,
    session: Option<Session>,
    names: Names,
    machine: PresenceMachine,
    api: Option<Arc<Api>>,
    ws_tx: Option<UnboundedSender<WsCmd>>,
    ws_rx: Option<UnboundedReceiver<WsEvent>>,
    internal_tx: UnboundedSender<Internal>,
    shared: Arc<Mutex<UiState>>,
    ui: UiState,
    graph: Option<Graph>,
    presence: HashMap<String, PresenceView>,
    /// `server now - local now` at the last message that carried the server clock.
    offset_ms: i64,
    front_pid: i32,
    next_sample: u64,
    /// When the connection last went down; cleared once it is back.
    offline_since: Option<u64>,
}

pub fn start(
    app: AppHandle,
    platform: Arc<dyn Platform>,
    settings: LocalSettings,
    session: Option<Session>,
) -> CoreHandle {
    let dir = app.path().app_config_dir().unwrap_or_default();
    let (detect_tx, detect_rx) = unbounded_channel();
    // The caller runs on the main thread (setup), as the platform requires.
    platform.start(detect_tx);
    let (cmd_tx, cmd_rx) = unbounded_channel();
    let (internal_tx, internal_rx) = unbounded_channel();

    let machine = PresenceMachine::new(machine_config(&settings));
    let server = session.as_ref().map(|s| s.server.clone()).unwrap_or_else(|| settings.server_url.clone());
    let ui = UiState::signed_out(server);
    let shared = Arc::new(Mutex::new(ui.clone()));
    let handle = CoreHandle { tx: cmd_tx, state: shared.clone() };

    let core = Core {
        app,
        platform,
        dir,
        settings,
        session: None,
        names: Names::builtin(),
        machine,
        api: None,
        ws_tx: None,
        ws_rx: None,
        internal_tx,
        ui,
        shared,
        graph: None,
        presence: HashMap::new(),
        offset_ms: 0,
        front_pid: 0,
        next_sample: 0,
        offline_since: None,
    };
    tauri::async_runtime::spawn(core.run(session, detect_rx, cmd_rx, internal_rx));
    handle
}

impl Core {
    async fn run(
        mut self,
        initial: Option<Session>,
        mut detect: UnboundedReceiver<DetectEvent>,
        mut cmds: UnboundedReceiver<CoreCmd>,
        mut internal: UnboundedReceiver<Internal>,
    ) {
        // Inside the runtime: signing in spawns the WebSocket task.
        match initial {
            Some(s) => self.sign_in(s),
            None => {
                self.publish();
                crate::window::open_dashboard(&self.app, "#/welcome");
            }
        }
        let mut rerender = interval_at(Instant::now() + Duration::from_secs(RERENDER_SECS), Duration::from_secs(RERENDER_SECS));
        loop {
            let now = now_ms();
            let wake = self.next_sample.min(self.machine.next_deadline().unwrap_or(u64::MAX));
            let nap = sleep(Duration::from_millis(wake.saturating_sub(now)));
            tokio::select! {
                Some(ev) = detect.recv() => self.on_detect(ev),
                ev = next_ws(&mut self.ws_rx) => match ev {
                    Some(ev) => self.on_ws(ev),
                    None => self.ws_rx = None,
                },
                Some(cmd) = cmds.recv() => {
                    if self.on_cmd(cmd).await {
                        return;
                    }
                }
                Some(i) = internal.recv() => self.on_internal(i),
                _ = nap => self.tick(),
                _ = rerender.tick() => self.publish(),
                else => return,
            }
        }
    }

    // ---- detection ---------------------------------------------------------------

    fn on_detect(&mut self, ev: DetectEvent) {
        match ev {
            DetectEvent::AppChanged { id, name, pid } => {
                self.front_pid = pid;
                if let Some(display) = self.names.display_name(&id, &name, &self.settings.name_overrides) {
                    self.machine.app_changed(display.clone(), now_ms());
                    if self.settings.add_recent_app(&display) {
                        if let Err(e) = self.settings.save(&self.dir) {
                            eprintln!("[core] could not save settings: {e}");
                        }
                    }
                }
                // The wake-up for the 3 s hold is recomputed at the top of the loop.
            }
            DetectEvent::ScreenLocked | DetectEvent::ScreenUnlocked => {
                let locked = ev == DetectEvent::ScreenLocked;
                if locked {
                    self.machine.restart_app_timer(now_ms());
                }
                if let Some(out) = self.machine.screen_locked(locked, now_ms()) {
                    self.send_update(out);
                }
                self.tick();
            }
            DetectEvent::WillSleep => {
                self.machine.restart_app_timer(now_ms());
                self.ws_cmd(WsCmd::Bye);
            }
            DetectEvent::DidWake | DetectEvent::NetworkChanged => {
                debug_assert!(ev.wants_reconnect());
                if ev == DetectEvent::DidWake {
                    self.machine.restart_app_timer(now_ms());
                    self.ws_cmd(WsCmd::ReconnectNow);
                } else {
                    // Ignored by the ws task while it sleeps after a bye.
                    self.ws_cmd(WsCmd::NetworkChanged);
                }
                self.tick();
            }
        }
    }

    /// Sample idle time and let the machine commit a held app; send what changed.
    fn tick(&mut self) {
        let now = now_ms();
        self.next_sample = now + IDLE_SAMPLE_MS;
        let idle = self.platform.idle_seconds();
        let fullscreen = self.platform.is_fullscreen(self.front_pid);
        if let Some(out) = self.machine.tick(now, idle, fullscreen) {
            self.send_update(out);
        }
        self.publish();
    }

    fn send_update(&self, o: Outgoing) {
        self.ws_cmd(WsCmd::Send(ClientMsg::Update { state: o.state, app: o.app, idle_seconds: o.idle_seconds }));
    }

    fn ws_cmd(&self, cmd: WsCmd) {
        if let Some(tx) = &self.ws_tx {
            let _ = tx.send(cmd);
        }
    }

    // ---- WebSocket ---------------------------------------------------------------

    fn on_ws(&mut self, ev: WsEvent) {
        match ev {
            WsEvent::Connected => {
                if self.offline_since.take().is_some_and(|at| now_ms().saturating_sub(at) > GRACE_MS) {
                    self.machine.restart_app_timer(now_ms());
                }
                let o = self.machine.current();
                self.ws_cmd(WsCmd::Send(ClientMsg::Hello {
                    v: PROTOCOL_VERSION,
                    device_id: self.settings.device_id.clone(),
                    state: o.state,
                    app: o.app,
                    idle_seconds: o.idle_seconds,
                    app_seconds: self.machine.app_seconds(),
                }));
                self.ui.connection = Connection::Online;
                self.fetch_graph();
            }
            WsEvent::Disconnected => {
                self.offline_since.get_or_insert_with(now_ms);
                self.ui.connection = Connection::Offline;
            }
            WsEvent::UpgradeRequired => self.ui.connection = Connection::UpdateRequired,
            WsEvent::AuthFailed => {
                self.sign_out_locally();
                crate::window::open_dashboard(&self.app, "#/welcome");
            }
            WsEvent::Server(ServerMsg::Snapshot { now, people }) => {
                self.sync_clock(now);
                self.presence = people.into_iter().map(|p| (p.id.clone(), p)).collect();
            }
            WsEvent::Server(ServerMsg::Presence { now, p }) => {
                self.sync_clock(now);
                #[cfg(debug_assertions)]
                eprintln!("[core] presence {}: {}", p.username, status_line(&p, now.max(0) as u64));
                self.presence.insert(p.id.clone(), p);
            }
            WsEvent::Server(ServerMsg::Refresh) => self.fetch_graph(),
            WsEvent::Server(ServerMsg::Error { code }) => eprintln!("[core] server error: {code}"),
        }
        self.publish();
    }

    fn sync_clock(&mut self, server_now: i64) {
        self.offset_ms = server_now - now_ms() as i64;
    }

    // ---- commands ----------------------------------------------------------------

    /// Returns true when the loop should end.
    async fn on_cmd(&mut self, cmd: CoreCmd) -> bool {
        match cmd {
            CoreCmd::SignedIn(s) => self.sign_in(s),
            CoreCmd::SignedOut => {
                self.ws_cmd(WsCmd::Bye);
                self.sign_out_locally();
            }
            CoreCmd::SettingsChanged(s) => {
                self.settings = s;
                if let Some(out) = self.machine.set_config(machine_config(&self.settings)) {
                    self.send_update(out);
                }
                self.publish();
            }
            CoreCmd::RefreshGraph => self.fetch_graph(),
            CoreCmd::SetInvisible(b) => {
                if let Some(api) = self.api.clone() {
                    let tx = self.internal_tx.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = tx.send(Internal::Settings(api.update_settings(serde_json::json!({ "invisible": b })).await));
                    });
                }
            }
            CoreCmd::Quit => {
                self.say_bye().await;
                self.app.exit(0);
                return true;
            }
            CoreCmd::Flush(ack) => {
                self.say_bye().await;
                let _ = ack.send(());
                return true;
            }
        }
        false
    }

    async fn say_bye(&mut self) {
        self.ws_cmd(WsCmd::Bye);
        if let Some(rx) = self.ws_rx.as_mut() {
            let wait = async {
                while let Some(ev) = rx.recv().await {
                    if matches!(ev, WsEvent::Disconnected | WsEvent::AuthFailed | WsEvent::UpgradeRequired) {
                        break;
                    }
                }
            };
            let _ = timeout(Duration::from_millis(QUIT_GRACE_MS), wait).await;
        }
    }

    fn on_internal(&mut self, i: Internal) {
        if self.api.is_none() {
            return; // signed out while the request was in flight
        }
        match i {
            Internal::Graph(Ok(g)) => {
                self.ui.me = Some(g.me.clone());
                self.ui.own.invisible = g.settings.invisible;
                self.graph = Some(g);
            }
            Internal::Settings(Ok((s, me))) => {
                self.ui.own.invisible = s.invisible;
                self.ui.me = Some(me);
                if let Some(g) = self.graph.as_mut() {
                    g.settings = s;
                }
            }
            Internal::Graph(Err(e)) | Internal::Settings(Err(e)) => {
                if matches!(e, ApiError::Http { status: 401, .. }) {
                    self.sign_out_locally();
                    crate::window::open_dashboard(&self.app, "#/welcome");
                } else {
                    eprintln!("[core] request failed: {e:?}");
                }
            }
        }
        self.publish();
    }

    // ---- session -----------------------------------------------------------------

    fn sign_in(&mut self, s: Session) {
        self.ws_cmd(WsCmd::Shutdown);
        let api = Arc::new(Api::new(&s.server, Some(s.token.clone())));
        let (tx, rx) = spawn_session(ws_url(&s.server), s.token.clone(), WsConfig::default());
        self.ws_tx = Some(tx);
        self.ws_rx = Some(rx);
        self.api = Some(api);
        self.graph = None;
        self.presence.clear();
        self.ui.signed_in = true;
        self.ui.server = s.server.clone();
        self.ui.me = Some(User { id: s.user_id.clone(), username: s.username.clone(), display_name: s.username.clone() });
        self.ui.connection = Connection::Connecting;
        self.session = Some(s);
        self.publish();
    }

    /// Forget the account: drop the session file, the connection and everything shown.
    fn sign_out_locally(&mut self) {
        if let Err(e) = session::clear(&self.dir) {
            eprintln!("[core] could not clear session: {e}");
        }
        self.ws_cmd(WsCmd::Shutdown);
        self.ws_tx = None;
        self.ws_rx = None;
        self.api = None;
        self.session = None;
        self.graph = None;
        self.presence.clear();
        self.ui = UiState::signed_out(self.settings.server_url.clone());
        self.publish();
    }

    fn fetch_graph(&self) {
        let Some(api) = self.api.clone() else { return };
        let tx = self.internal_tx.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tx.send(Internal::Graph(api.graph().await));
        });
    }

    // ---- UI state ----------------------------------------------------------------

    /// Recompute everything derived, then hand the state to the dashboard and the tray.
    fn publish(&mut self) {
        let server_now = (now_ms() as i64 + self.offset_ms).max(0) as u64;
        let cur = self.machine.current();
        self.ui.own = OwnUi {
            state: cur.state,
            app: cur.app,
            paused: self.settings.paused,
            invisible: self.ui.own.invisible,
        };
        self.ui.server_now_ms = server_now;
        self.ui.people = self.people(server_now);
        if let Some(g) = &self.graph {
            self.ui.default_visibility = g.settings.default_visibility;
            self.ui.incoming = g.incoming.clone();
            self.ui.outgoing = g.outgoing.clone();
            self.ui.blocks = g.blocks.clone();
        }

        *self.shared.lock().unwrap_or_else(|e| e.into_inner()) = self.ui.clone();
        let _ = self.app.emit("state-changed", &self.ui);
        let model = menu_model(&self.ui);
        #[cfg(debug_assertions)]
        log_model(&model);
        if let Some(tray) = self.app.try_state::<Tray>() {
            if let Err(e) = tray.render(&model) {
                eprintln!("[core] tray render failed: {e}");
            }
        }
    }

    /// Everyone the server shows us, plus friends it has no presence for yet.
    fn people(&self, now: u64) -> Vec<PersonUi> {
        let friends: HashMap<&str, &User> = self
            .graph
            .iter()
            .flat_map(|g| g.friends.iter())
            .map(|u| (u.id.as_str(), u))
            .collect();
        let mut views: Vec<PresenceView> = self.presence.values().cloned().collect();
        for (id, u) in &friends {
            if !self.presence.contains_key(*id) {
                views.push(PresenceView {
                    id: u.id.clone(),
                    username: u.username.clone(),
                    display_name: u.display_name.clone(),
                    state: ViewState::Offline,
                    app: None,
                    app_since: None,
                    idle_since: None,
                    last_seen: None,
                });
            }
        }
        let default = self.graph.as_ref().map(|g| g.settings.default_visibility).unwrap_or(Visibility::Full);
        views
            .into_iter()
            .map(|p| PersonUi {
                user: User { id: p.id.clone(), username: p.username.clone(), display_name: p.display_name.clone() },
                line: status_line(&p, now),
                visibility: self.graph.as_ref().and_then(|g| g.visibility.get(&p.id).copied()).unwrap_or(default),
                is_friend: friends.contains_key(p.id.as_str()),
                presence: p,
            })
            .collect()
    }
}

#[cfg(debug_assertions)]
fn log_model(m: &crate::tray_model::MenuModel) {
    eprintln!("[tray] header={:?} title={:?} icon={:?}", m.header, m.title, m.icon);
    for s in &m.sections {
        eprintln!("[tray] section {:?}", s.title);
        for r in &s.rows {
            eprintln!("[tray]   {}", r.label);
        }
        for r in &s.more {
            eprintln!("[tray]   more: {}", r.label);
        }
        for r in &s.offline {
            eprintln!("[tray]   offline: {}", r.label);
        }
    }
}
