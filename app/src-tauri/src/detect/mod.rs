//! Platform detection: frontmost app, lock/sleep events, idle time, fullscreen.
//! Event-driven where the OS allows; no window titles, no permission prompts.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(not(target_os = "macos"))]
mod other;

use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub enum DetectEvent {
    AppChanged { id: String, name: String, pid: i32 },
    ScreenLocked,
    ScreenUnlocked,
    WillSleep,
    DidWake,
}

pub trait Platform: Send + Sync {
    /// Must be called on the main thread. Emits AppChanged for the current frontmost app immediately.
    fn start(&self, tx: tokio::sync::mpsc::UnboundedSender<DetectEvent>);
    fn idle_seconds(&self) -> u64;
    fn is_fullscreen(&self, pid: i32) -> bool;
}

#[cfg(target_os = "macos")]
pub fn platform() -> Arc<dyn Platform> {
    Arc::new(macos::MacPlatform::new())
}

#[cfg(not(target_os = "macos"))]
pub fn platform() -> Arc<dyn Platform> {
    Arc::new(other::NullPlatform)
}

#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

const TOLERANCE: f64 = 1.0;

fn matches(a: &Rect, b: &Rect) -> bool {
    (a.x - b.x).abs() <= TOLERANCE
        && (a.y - b.y).abs() <= TOLERANCE
        && (a.w - b.w).abs() <= TOLERANCE
        && (a.h - b.h).abs() <= TOLERANCE
}

/// True if any window exactly covers any display (within 1.0 pt).
pub fn covers_display(windows: &[Rect], displays: &[Rect]) -> bool {
    windows.iter().any(|w| displays.iter().any(|d| matches(w, d)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn covers_display_cases() {
        let d = [
            Rect { x: 0., y: 0., w: 1512., h: 982. },
            Rect { x: 1512., y: 0., w: 1920., h: 1080. },
        ];
        // true fullscreen
        assert!(covers_display(&[Rect { x: 0., y: 0., w: 1512., h: 982. }], &d));
        // zoomed, below the menu bar
        assert!(!covers_display(&[Rect { x: 0., y: 33., w: 1512., h: 949. }], &d));
        // 2nd display, within tolerance
        assert!(covers_display(&[Rect { x: 1512., y: 0., w: 1920.5, h: 1080. }], &d));
        assert!(!covers_display(&[], &d));
    }
}
