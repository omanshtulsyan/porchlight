//! Platform detection: frontmost app, lock/sleep events, idle time, fullscreen.
//! Event-driven where the OS allows; no window titles, no permission prompts.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(not(any(target_os = "macos", windows)))]
mod other;
// Not named `windows`: that would clash with the `windows` crate in paths.
#[cfg(windows)]
#[path = "windows.rs"]
mod win;
mod winutil;

#[cfg(windows)]
pub use win::set_session_end_hook;

use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub enum DetectEvent {
    AppChanged { id: String, name: String, pid: i32 },
    ScreenLocked,
    ScreenUnlocked,
    WillSleep,
    DidWake,
    /// The network path changed (Wi-Fi switch, VPN, cable): the old connection may be dead.
    NetworkChanged,
}

impl DetectEvent {
    /// Whether the connection should be redone right away.
    pub fn wants_reconnect(&self) -> bool {
        matches!(self, DetectEvent::DidWake | DetectEvent::NetworkChanged)
    }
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

#[cfg(windows)]
pub fn platform() -> Arc<dyn Platform> {
    Arc::new(win::WinPlatform::new())
}

#[cfg(not(any(target_os = "macos", windows)))]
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

/// How far below the top of a display a native-fullscreen window may start. On a display with
/// a camera housing macOS puts fullscreen content under the notch (about 32 to 38 pt), not at 0.
const MAX_NOTCH_INSET: f64 = 64.0;

fn matches(a: &Rect, b: &Rect) -> bool {
    (a.x - b.x).abs() <= TOLERANCE
        && (a.y - b.y).abs() <= TOLERANCE
        && (a.w - b.w).abs() <= TOLERANCE
        && (a.h - b.h).abs() <= TOLERANCE
}

/// A window that fills the display below a top band (the notch area).
fn fills_below_notch(w: &Rect, d: &Rect) -> bool {
    let inset = w.y - d.y;
    (w.x - d.x).abs() <= TOLERANCE
        && (w.w - d.w).abs() <= TOLERANCE
        && inset > TOLERANCE
        && inset <= MAX_NOTCH_INSET
        && ((w.y + w.h) - (d.y + d.h)).abs() <= TOLERANCE
}

/// Whether the menu bar is showing along the top of this display.
fn has_menubar(d: &Rect, menubars: &[Rect]) -> bool {
    menubars.iter().any(|m| (m.x - d.x).abs() <= TOLERANCE && (m.w - d.w).abs() <= TOLERANCE && (m.y - d.y).abs() <= TOLERANCE)
}

/// True if a window of the app is fullscreen on any display: it exactly covers the display, or
/// (notched displays) fills it below the notch while the menu bar is hidden. A zoomed window has
/// almost the same rectangle there, but it sits under a visible menu bar, so the menu bar is
/// what tells them apart. `menubars` holds the menu-bar windows (layer 24) that are on screen.
pub fn covers_display(windows: &[Rect], displays: &[Rect], menubars: &[Rect]) -> bool {
    displays.iter().any(|d| {
        windows.iter().any(|w| matches(w, d))
            || (!has_menubar(d, menubars) && windows.iter().any(|w| fills_below_notch(w, d)))
    })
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
        let bar = [Rect { x: 0., y: 0., w: 1512., h: 33. }];
        // true fullscreen
        assert!(covers_display(&[Rect { x: 0., y: 0., w: 1512., h: 982. }], &d, &[]));
        // zoomed, below the menu bar
        assert!(!covers_display(&[Rect { x: 0., y: 33., w: 1512., h: 949. }], &d, &bar));
        // 2nd display, within tolerance
        assert!(covers_display(&[Rect { x: 1512., y: 0., w: 1920.5, h: 1080. }], &d, &[]));
        assert!(!covers_display(&[], &d, &[]));
    }

    // The built-in display of a notched MacBook Pro 14": 1512 x 982, notch band about 38 pt.
    const NOTCHED: [Rect; 1] = [Rect { x: 0., y: 0., w: 1512., h: 982. }];

    #[test]
    fn notched_native_fullscreen_sits_under_the_notch() {
        // Fullscreen content starts below the camera housing; the menu bar is hidden.
        let fullscreen = [Rect { x: 0., y: 38., w: 1512., h: 944. }];
        assert!(covers_display(&fullscreen, &NOTCHED, &[]));
        // A menu bar that slid off the top is not "showing".
        let hidden_bar = [Rect { x: 0., y: -38., w: 1512., h: 38. }];
        assert!(covers_display(&fullscreen, &NOTCHED, &hidden_bar));
    }

    #[test]
    fn notched_zoomed_window_is_not_fullscreen() {
        // Zoomed: nearly the same rectangle, but the menu bar is visible above it.
        let zoomed = [Rect { x: 0., y: 38., w: 1512., h: 944. }];
        let bar = [Rect { x: 0., y: 0., w: 1512., h: 38. }];
        assert!(!covers_display(&zoomed, &NOTCHED, &bar));
    }

    #[test]
    fn ordinary_windows_are_not_fullscreen_on_a_notched_display() {
        let bar = [Rect { x: 0., y: 0., w: 1512., h: 38. }];
        // narrower, too short, or starting far down: none of these fill the display below the notch
        for w in [
            Rect { x: 0., y: 38., w: 1200., h: 944. },
            Rect { x: 0., y: 38., w: 1512., h: 700. },
            Rect { x: 0., y: 200., w: 1512., h: 782. },
            Rect { x: 40., y: 38., w: 1512., h: 944. },
        ] {
            assert!(!covers_display(&[w], &NOTCHED, &[]), "{w:?}");
            assert!(!covers_display(&[w], &NOTCHED, &bar), "{w:?}");
        }
    }

    #[test]
    fn reconnect_events() {
        assert!(DetectEvent::DidWake.wants_reconnect());
        assert!(DetectEvent::NetworkChanged.wants_reconnect());
        assert!(!DetectEvent::WillSleep.wants_reconnect());
        assert!(!DetectEvent::ScreenUnlocked.wants_reconnect());
    }
}
