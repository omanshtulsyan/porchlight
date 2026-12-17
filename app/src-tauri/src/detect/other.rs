use super::{DetectEvent, Platform};
use tokio::sync::mpsc::UnboundedSender;

/// Placeholder for platforms without detection yet (Windows/Linux are later plans).
pub struct NullPlatform;

impl Platform for NullPlatform {
    fn start(&self, _tx: UnboundedSender<DetectEvent>) {}
    fn idle_seconds(&self) -> u64 {
        0
    }
    fn is_fullscreen(&self, _pid: i32) -> bool {
        false
    }
}
