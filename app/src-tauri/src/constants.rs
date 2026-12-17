#![allow(dead_code)] // consumed by later tasks (ws, core)

//! Client timings and protocol constants (plan "Global Constraints").

pub const APP_HOLD_MS: u64 = 3_000;
pub const IDLE_SAMPLE_MS: u64 = 10_000;
pub const DEFAULT_IDLE_SECS: u64 = 300;
pub const HEARTBEAT_SECS: u64 = 90;
pub const PONG_TIMEOUT_SECS: u64 = 20;
pub const BACKOFF_CAP_SECS: u64 = 60;
pub const PROTOCOL_VERSION: u32 = 1;

/// Default server, overridable at build time with `PORCHLIGHT_DEFAULT_SERVER`.
pub const DEFAULT_SERVER: &str = match option_env!("PORCHLIGHT_DEFAULT_SERVER") {
    Some(s) => s,
    None => "http://127.0.0.1:8787",
};
