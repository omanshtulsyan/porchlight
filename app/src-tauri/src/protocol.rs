//! Wire types shared with the server. Field names match the JSON fixtures in
//! `protocol/fixtures/` exactly; every type round-trips them in the tests below.
//! Consumed by later tasks (ws, core, api), hence the dead-code allowance.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceState {
    Active,
    Idle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ViewState {
    Online,
    Idle,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Full,
    Status,
    Hidden,
}

/// Messages the client sends over the WebSocket (`ping` is a bare text frame, not JSON).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ClientMsg {
    Hello {
        v: u32,
        device_id: String,
        state: DeviceState,
        app: Option<String>,
        idle_seconds: u64,
        /// How long the app has been in front, so a reconnect does not restart its timer.
        #[serde(skip_serializing_if = "Option::is_none", default)]
        app_seconds: Option<u64>,
    },
    Update {
        state: DeviceState,
        app: Option<String>,
        idle_seconds: u64,
    },
    Bye,
}

/// What a viewer is allowed to see of one person (already redacted by the server).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceView {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub state: ViewState,
    pub app: Option<String>,
    pub app_since: Option<i64>,
    pub idle_since: Option<i64>,
    pub last_seen: Option<i64>,
}

/// Messages the server sends (`pong` is a bare text frame, not JSON).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ServerMsg {
    Snapshot { now: i64, people: Vec<PresenceView> },
    Presence { now: i64, p: PresenceView },
    Refresh,
    Error { code: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: String,
    pub username: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequest {
    pub id: String,
    pub user: User,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSettings {
    pub invisible: bool,
    pub default_visibility: Visibility,
}

/// Response of `GET /v1/graph`. `groups` and `blocks` are untyped until their milestone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Graph {
    pub me: User,
    pub settings: ServerSettings,
    pub friends: Vec<User>,
    pub incoming: Vec<FriendRequest>,
    pub outgoing: Vec<FriendRequest>,
    pub groups: Vec<serde_json::Value>,
    pub blocks: Vec<User>,
    pub visibility: HashMap<String, Visibility>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{de::DeserializeOwned, Serialize};

    fn roundtrip<T: Serialize + DeserializeOwned>(raw: &str) {
        let original: serde_json::Value = serde_json::from_str(raw).unwrap();
        let typed: T = serde_json::from_str(raw).unwrap();
        assert_eq!(serde_json::to_value(&typed).unwrap(), original);
    }

    macro_rules! fixture {
        ($name:literal) => {
            include_str!(concat!("../../../protocol/fixtures/", $name, ".json"))
        };
    }

    #[test]
    fn client_hello() {
        roundtrip::<ClientMsg>(fixture!("client_hello"));
    }

    #[test]
    fn client_hello_with_app_timer() {
        roundtrip::<ClientMsg>(fixture!("client_hello_timer"));
    }

    #[test]
    fn client_update() {
        roundtrip::<ClientMsg>(fixture!("client_update"));
    }

    #[test]
    fn client_bye() {
        roundtrip::<ClientMsg>(fixture!("client_bye"));
    }

    #[test]
    fn server_snapshot() {
        roundtrip::<ServerMsg>(fixture!("server_snapshot"));
    }

    #[test]
    fn server_presence() {
        roundtrip::<ServerMsg>(fixture!("server_presence"));
    }

    #[test]
    fn server_refresh() {
        roundtrip::<ServerMsg>(fixture!("server_refresh"));
    }

    #[test]
    fn server_error() {
        roundtrip::<ServerMsg>(fixture!("server_error"));
    }

    #[test]
    fn graph() {
        roundtrip::<Graph>(fixture!("graph"));
    }

    #[test]
    fn fixtures_map_to_expected_variants() {
        match serde_json::from_str::<ClientMsg>(fixture!("client_hello")).unwrap() {
            ClientMsg::Hello { v, state, app, idle_seconds, app_seconds, .. } => {
                assert_eq!(app_seconds, None);
                assert_eq!((v, state, app.as_deref(), idle_seconds), (1, DeviceState::Active, Some("VS Code"), 2));
            }
            other => panic!("wrong variant: {other:?}"),
        }
        assert!(matches!(
            serde_json::from_str::<ServerMsg>(fixture!("server_error")).unwrap(),
            ServerMsg::Error { code } if code == "upgrade_required"
        ));
    }
}
