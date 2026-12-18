//! Resilient WebSocket session: connect with a bearer header, heartbeat, reconnect
//! with jittered backoff, stop for good on 401. Consumed by the core task.
#![allow(dead_code)]

use crate::constants::{BACKOFF_CAP_SECS, HEARTBEAT_SECS, PONG_TIMEOUT_SECS};
use crate::protocol::{ClientMsg, ServerMsg};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::time::{sleep, sleep_until, timeout, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub enum WsCmd {
    Send(ClientMsg),
    /// Say goodbye, close, and stay idle until `ReconnectNow`.
    Bye,
    /// Connect now: skips any backoff sleep, or replaces a live connection.
    ReconnectNow,
    /// The network path changed: like `ReconnectNow`, but ignored while idle after a `Bye`
    /// (asleep), so only an explicit `ReconnectNow` (wake) ends that state.
    NetworkChanged,
    Shutdown,
}

#[derive(Debug)]
pub enum WsEvent {
    Connected,
    /// A connection that was up has dropped.
    Disconnected,
    /// The server answered the upgrade with 401; the session has stopped for good.
    AuthFailed,
    /// The server speaks a newer protocol (error `upgrade_required`, close code 4000);
    /// the session has stopped for good, since retrying cannot help.
    UpgradeRequired,
    Server(ServerMsg),
}

#[derive(Debug, Clone, Copy)]
pub struct WsConfig {
    pub heartbeat: Duration,
    pub pong_timeout: Duration,
}

impl Default for WsConfig {
    fn default() -> Self {
        Self {
            heartbeat: Duration::from_secs(HEARTBEAT_SECS),
            pong_timeout: Duration::from_secs(PONG_TIMEOUT_SECS),
        }
    }
}

pub fn ws_url(server: &str) -> String {
    let server = server.trim_end_matches('/');
    let rest = server
        .strip_prefix("https://")
        .map(|r| format!("wss://{r}"))
        .or_else(|| server.strip_prefix("http://").map(|r| format!("ws://{r}")))
        .unwrap_or_else(|| server.to_string());
    format!("{rest}/ws")
}

/// 1 s doubling to 60 s, scaled by 0.8..1.2 (`jitter` in [0,1]).
pub fn backoff_delay(attempt: u32, jitter: f64) -> Duration {
    let base_ms = (1000u64 << attempt.min(16)).min(BACKOFF_CAP_SECS * 1000) as f64;
    let factor = 0.8 + 0.4 * jitter.clamp(0.0, 1.0);
    Duration::from_millis((base_ms * factor).round() as u64)
}

/// Must be called inside a tokio runtime. Dropping the command sender ends the session.
pub fn spawn_session(
    url: String,
    token: String,
    cfg: WsConfig,
) -> (UnboundedSender<WsCmd>, UnboundedReceiver<WsEvent>) {
    let (cmd_tx, cmd_rx) = unbounded_channel();
    let (ev_tx, ev_rx) = unbounded_channel();
    tokio::spawn(run(url, token, cfg, cmd_rx, ev_tx));
    (cmd_tx, ev_rx)
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

enum ConnectError {
    Unauthorized,
    Other,
}

async fn connect(url: &str, token: &str) -> Result<Socket, ConnectError> {
    let mut req = url.into_client_request().map_err(|_| ConnectError::Other)?;
    let value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| ConnectError::Other)?;
    req.headers_mut().insert("Authorization", value);
    match timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(req)).await {
        Ok(Ok((socket, _))) => Ok(socket),
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) if resp.status().as_u16() == 401 => {
            Err(ConnectError::Unauthorized)
        }
        _ => Err(ConnectError::Other),
    }
}

enum Outcome {
    Dropped,
    /// Reconnect immediately, no backoff.
    Reconnect,
    Bye,
    Shutdown,
    UpgradeRequired,
}

/// The close code the server uses with `upgrade_required`.
const CLOSE_UPGRADE_REQUIRED: u16 = 4000;

async fn run(
    url: String,
    token: String,
    cfg: WsConfig,
    mut cmds: UnboundedReceiver<WsCmd>,
    events: UnboundedSender<WsEvent>,
) {
    let mut attempt: u32 = 0;
    let mut idle = false; // after Bye: wait for ReconnectNow
    loop {
        if idle {
            match cmds.recv().await {
                Some(WsCmd::ReconnectNow) => idle = false,
                Some(WsCmd::Shutdown) | None => return,
                Some(_) => {}
            }
            continue;
        }
        let mut was_connected = false;
        let outcome = match connect(&url, &token).await {
            Ok(socket) => {
                attempt = 0;
                was_connected = true;
                let _ = events.send(WsEvent::Connected);
                session(socket, cfg, &mut cmds, &events).await
            }
            Err(ConnectError::Unauthorized) => {
                let _ = events.send(WsEvent::AuthFailed);
                return;
            }
            Err(ConnectError::Other) => Outcome::Dropped,
        };
        match outcome {
            Outcome::Shutdown => return,
            Outcome::UpgradeRequired => {
                let _ = events.send(WsEvent::UpgradeRequired);
                return;
            }
            Outcome::Bye => {
                let _ = events.send(WsEvent::Disconnected);
                idle = true;
            }
            Outcome::Reconnect => {
                let _ = events.send(WsEvent::Disconnected);
            }
            Outcome::Dropped => {
                if was_connected {
                    let _ = events.send(WsEvent::Disconnected);
                }
                let delay = backoff_delay(attempt, rand::random::<f64>());
                attempt = attempt.saturating_add(1);
                let wake = sleep(delay);
                tokio::pin!(wake);
                loop {
                    tokio::select! {
                        _ = &mut wake => break,
                        cmd = cmds.recv() => match cmd {
                            Some(WsCmd::ReconnectNow | WsCmd::NetworkChanged) => break,
                            Some(WsCmd::Bye) => { idle = true; break }
                            Some(WsCmd::Shutdown) | None => return,
                            Some(WsCmd::Send(_)) => {} // not connected: dropped; core resends hello on Connected
                        }
                    }
                }
            }
        }
    }
}

async fn session(
    mut socket: Socket,
    cfg: WsConfig,
    cmds: &mut UnboundedReceiver<WsCmd>,
    events: &UnboundedSender<WsEvent>,
) -> Outcome {
    let mut last_sent = Instant::now();
    let mut pong_deadline: Option<Instant> = None;
    loop {
        let next_wake = pong_deadline.unwrap_or(last_sent + cfg.heartbeat);
        tokio::select! {
            _ = sleep_until(next_wake) => {
                if pong_deadline.is_some() {
                    return Outcome::Dropped; // no pong in time
                }
                if socket.send(Message::text("ping")).await.is_err() {
                    return Outcome::Dropped;
                }
                last_sent = Instant::now();
                pong_deadline = Some(last_sent + cfg.pong_timeout);
            }
            msg = socket.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    if text.as_str() == "pong" {
                        pong_deadline = None;
                    } else if let Ok(server_msg) = serde_json::from_str::<ServerMsg>(text.as_str()) {
                        if matches!(&server_msg, ServerMsg::Error { code } if code == "upgrade_required") {
                            return Outcome::UpgradeRequired;
                        }
                        let _ = events.send(WsEvent::Server(server_msg));
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    return match frame {
                        Some(f) if u16::from(f.code) == CLOSE_UPGRADE_REQUIRED => Outcome::UpgradeRequired,
                        _ => Outcome::Dropped,
                    };
                }
                Some(Err(_)) | None => return Outcome::Dropped,
                Some(Ok(_)) => {} // binary / ws-level ping handled by tungstenite
            },
            cmd = cmds.recv() => match cmd {
                Some(WsCmd::Send(msg)) => {
                    let Ok(json) = serde_json::to_string(&msg) else { continue };
                    if socket.send(Message::text(json)).await.is_err() {
                        return Outcome::Dropped;
                    }
                    last_sent = Instant::now();
                }
                Some(WsCmd::Bye) => {
                    let _ = socket.send(Message::text(r#"{"t":"bye"}"#)).await;
                    let _ = socket.close(None).await;
                    return Outcome::Bye;
                }
                Some(WsCmd::ReconnectNow | WsCmd::NetworkChanged) => {
                    let _ = socket.close(None).await;
                    return Outcome::Reconnect;
                }
                Some(WsCmd::Shutdown) | None => {
                    let _ = socket.close(None).await;
                    return Outcome::Shutdown;
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::DeviceState;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
    use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
    use tokio_tungstenite::tungstenite::http::StatusCode;
    use tokio_tungstenite::WebSocketStream;

    const CFG: WsConfig = WsConfig {
        heartbeat: Duration::from_millis(200),
        pong_timeout: Duration::from_millis(100),
    };

    type Server = WebSocketStream<tokio::net::TcpStream>;

    /// Accepts connections on 127.0.0.1:0, yielding (socket, Authorization header).
    /// With `reject_401` every upgrade is refused instead.
    async fn mock(reject_401: bool) -> (String, UnboundedReceiver<(Server, Option<String>)>) {
        let (url, rx, _) = mock_counting(reject_401).await;
        (url, rx)
    }

    /// Like `mock`, also returning a count of raw TCP accepts (counted before the
    /// handshake, so refused upgrades are included).
    async fn mock_counting(
        reject_401: bool,
    ) -> (String, UnboundedReceiver<(Server, Option<String>)>, Arc<AtomicUsize>) {
        let accepts = Arc::new(AtomicUsize::new(0));
        let counter = accepts.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let (tx, rx) = unbounded_channel();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                counter.fetch_add(1, Ordering::SeqCst);
                let tx = tx.clone();
                tokio::spawn(async move {
                    let mut auth = None;
                    let cb = |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                        auth = req.headers().get("authorization").map(|v| v.to_str().unwrap().to_string());
                        if reject_401 {
                            let mut e = ErrorResponse::new(None);
                            *e.status_mut() = StatusCode::UNAUTHORIZED;
                            return Err(e);
                        }
                        Ok(resp)
                    };
                    if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, cb).await {
                        let _ = tx.send((ws, auth));
                    }
                });
            }
        });
        (url, rx, accepts)
    }

    async fn next_text(ws: &mut Server) -> String {
        loop {
            match timeout(Duration::from_secs(3), ws.next()).await.expect("timed out").expect("closed").unwrap() {
                Message::Text(t) => return t.to_string(),
                Message::Close(_) => panic!("unexpected close"),
                _ => {}
            }
        }
    }

    async fn event(rx: &mut UnboundedReceiver<WsEvent>) -> WsEvent {
        timeout(Duration::from_secs(3), rx.recv()).await.expect("no event").expect("channel closed")
    }

    #[tokio::test]
    async fn sends_bearer_hello_and_delivers_snapshot() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, auth) = conns.recv().await.unwrap();
        assert_eq!(auth.as_deref(), Some("Bearer tok"));
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));

        cmd.send(WsCmd::Send(ClientMsg::Hello {
            v: 1,
            device_id: "d1".into(),
            state: DeviceState::Active,
            app: Some("VS Code".into()),
            idle_seconds: 2,
            app_seconds: None,
        }))
        .unwrap();
        let hello: serde_json::Value = serde_json::from_str(&next_text(&mut ws).await).unwrap();
        assert_eq!(hello["t"], "hello");
        assert_eq!(hello["deviceId"], "d1");

        ws.send(Message::text(r#"{"t":"snapshot","now":5,"people":[]}"#)).await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Server(ServerMsg::Snapshot { now: 5, .. })));
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn answered_pings_keep_the_connection() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        for _ in 0..3 {
            assert_eq!(next_text(&mut ws).await, "ping");
            ws.send(Message::text("pong")).await.unwrap();
        }
        assert!(ev.try_recv().is_err(), "no Disconnected while pongs arrive");
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn missing_pong_drops_and_reconnects() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut first, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        assert_eq!(next_text(&mut first).await, "ping"); // never answered
        assert!(matches!(event(&mut ev).await, WsEvent::Disconnected));
        let second = timeout(Duration::from_secs(2), conns.recv()).await.expect("no reconnect");
        assert!(second.is_some());
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn backoff_resets_after_a_good_connect() {
        // Drop the connection twice in a row: each reconnect must come after ~1 s
        // (attempt 0), not 2 s (attempt 1), because a good connect resets the counter.
        let (url, mut conns) = mock(false).await;
        let (cmd, _ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        for _ in 0..2 {
            let dropped_at = Instant::now();
            ws.close(None).await.unwrap();
            let (next, _) = timeout(Duration::from_millis(1700), conns.recv())
                .await
                .expect("reconnect too slow")
                .unwrap();
            assert!(dropped_at.elapsed() >= Duration::from_millis(700), "backoff skipped");
            ws = next;
        }
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn unauthorized_upgrade_stops_for_good() {
        let (url, _conns, accepts) = mock_counting(true).await;
        let (cmd, mut ev) = spawn_session(url, "bad".into(), CFG);
        assert!(matches!(event(&mut ev).await, WsEvent::AuthFailed));
        // The task has ended: the event channel closes, and no second attempt is made
        // (backoff for attempt 0 is at least 0.8 s, well inside this window).
        assert!(timeout(Duration::from_millis(1500), ev.recv()).await.expect("event channel still open").is_none());
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "client retried after a 401");
        drop(cmd);
    }

    #[tokio::test]
    async fn upgrade_required_error_stops_for_good() {
        let (url, mut conns, accepts) = mock_counting(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        ws.send(Message::text(r#"{"t":"error","code":"upgrade_required"}"#)).await.unwrap();
        ws.send(Message::Close(Some(CloseFrame { code: CloseCode::Library(4000), reason: "upgrade required".into() })))
            .await
            .unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::UpgradeRequired));
        // The task has ended and nobody reconnects (a reconnect would come within ~1 s).
        assert!(timeout(Duration::from_millis(1500), ev.recv()).await.expect("event channel still open").is_none());
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "client reconnected after upgrade_required");
        drop(cmd);
    }

    #[tokio::test]
    async fn close_code_4000_alone_is_terminal() {
        let (url, mut conns, accepts) = mock_counting(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        ws.send(Message::Close(Some(CloseFrame { code: CloseCode::Library(4000), reason: "".into() }))).await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::UpgradeRequired));
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(accepts.load(Ordering::SeqCst), 1);
        drop(cmd);
    }

    #[tokio::test]
    async fn other_close_codes_still_reconnect() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));
        ws.send(Message::Close(Some(CloseFrame { code: CloseCode::Library(4002), reason: "stale".into() }))).await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Disconnected));
        assert!(timeout(Duration::from_secs(2), conns.recv()).await.expect("no reconnect").is_some());
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn bye_closes_and_waits_for_reconnect_now() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));

        cmd.send(WsCmd::Bye).unwrap();
        assert_eq!(next_text(&mut ws).await, r#"{"t":"bye"}"#);
        loop {
            match timeout(Duration::from_secs(3), ws.next()).await.unwrap() {
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(_)) => {}
                Some(Err(_)) => break,
            }
        }
        assert!(matches!(event(&mut ev).await, WsEvent::Disconnected));
        assert!(timeout(Duration::from_millis(1500), conns.recv()).await.is_err(), "reconnected without ReconnectNow");

        cmd.send(WsCmd::ReconnectNow).unwrap();
        assert!(timeout(Duration::from_secs(1), conns.recv()).await.expect("no reconnect").is_some());
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[tokio::test]
    async fn network_change_after_bye_does_not_reconnect() {
        let (url, mut conns) = mock(false).await;
        let (cmd, mut ev) = spawn_session(url, "tok".into(), CFG);
        let (mut ws, _) = conns.recv().await.unwrap();
        assert!(matches!(event(&mut ev).await, WsEvent::Connected));

        cmd.send(WsCmd::Bye).unwrap();
        assert_eq!(next_text(&mut ws).await, r#"{"t":"bye"}"#);
        assert!(matches!(event(&mut ev).await, WsEvent::Disconnected));

        cmd.send(WsCmd::NetworkChanged).unwrap();
        assert!(timeout(Duration::from_millis(1500), conns.recv()).await.is_err(), "network change ended the sleep");

        cmd.send(WsCmd::ReconnectNow).unwrap();
        assert!(timeout(Duration::from_secs(1), conns.recv()).await.expect("no reconnect").is_some());
        cmd.send(WsCmd::Shutdown).unwrap();
    }

    #[test]
    fn ws_url_maps_scheme() {
        assert_eq!(ws_url("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/ws");
        assert_eq!(ws_url("https://x.workers.dev/"), "wss://x.workers.dev/ws");
    }

    #[test]
    fn backoff_doubles_to_cap_with_jitter() {
        assert_eq!(backoff_delay(0, 0.5), Duration::from_secs(1));
        assert_eq!(backoff_delay(1, 0.5), Duration::from_secs(2));
        assert_eq!(backoff_delay(9, 0.5), Duration::from_secs(60));
        assert_eq!(backoff_delay(0, 0.0), Duration::from_millis(800));
        assert_eq!(backoff_delay(9, 1.0), Duration::from_secs(72));
    }
}
