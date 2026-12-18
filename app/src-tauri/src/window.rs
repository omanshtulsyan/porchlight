//! The dashboard window: created on demand, destroyed on close. While it exists the
//! app is a regular (Dock-visible) app so the window can take focus; once it is gone
//! the app goes back to being a tray-only accessory.

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const LABEL: &str = "dashboard";

/// How long after the dashboard is destroyed an exit request still counts as the
/// side effect of that close (the runtime asks to exit when the last window goes).
const CLOSE_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);

static LAST_DESTROYED: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// True if `destroyed` is within `CLOSE_WINDOW` of `now`.
fn is_recent(destroyed: Option<std::time::Instant>, now: std::time::Instant) -> bool {
    destroyed.is_some_and(|t| now.saturating_duration_since(t) <= CLOSE_WINDOW)
}

/// Whether an exit request that arrives now was caused by the dashboard closing (so the
/// tray app must stay alive) rather than by a real quit. Consumes the mark.
pub fn exit_caused_by_dashboard_close() -> bool {
    let mut last = LAST_DESTROYED.lock().unwrap_or_else(|e| e.into_inner());
    is_recent(last.take(), std::time::Instant::now())
}

/// Show the dashboard at `route` (e.g. `"#/people"`). An existing window is shown,
/// focused and told to navigate; otherwise a new one is created. Safe to call from
/// any thread: the work hops to the main thread.
pub fn open_dashboard(app: &AppHandle, route: &str) {
    let handle = app.clone();
    let route = route.to_string();
    if let Err(e) = app.run_on_main_thread(move || open_on_main(&handle, &route)) {
        eprintln!("[window] could not schedule dashboard: {e}");
    }
}

fn open_on_main(app: &AppHandle, route: &str) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        let _ = win.emit("navigate", route);
        return;
    }
    set_policy(app, true);
    match build(app, route) {
        Ok(win) => {
            let handle = app.clone();
            win.on_window_event(move |ev| {
                if matches!(ev, WindowEvent::Destroyed) {
                    *LAST_DESTROYED.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
                    set_policy(&handle, false);
                }
            });
            let _ = win.set_focus();
        }
        Err(e) => {
            eprintln!("[window] could not create dashboard: {e}");
            set_policy(app, false);
        }
    }
}

fn build(app: &AppHandle, route: &str) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App(format!("dashboard.html{route}").into()))
        .title("Porchlight")
        .inner_size(420.0, 640.0)
        .min_inner_size(380.0, 520.0)
        .build()
}

/// Regular while the window is open, Accessory (no Dock icon) otherwise.
#[cfg(target_os = "macos")]
fn set_policy(app: &AppHandle, regular: bool) {
    let policy = if regular { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
    if let Err(e) = app.set_activation_policy(policy) {
        eprintln!("[window] could not set activation policy: {e}");
    }
}

#[cfg(not(target_os = "macos"))]
fn set_policy(_app: &AppHandle, _regular: bool) {}

/// Close (destroy) the dashboard if it is open.
pub fn close_dashboard(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn exit_right_after_destroy_is_a_dashboard_close() {
        let t = Instant::now();
        assert!(is_recent(Some(t), t + Duration::from_millis(50)));
    }

    #[test]
    fn exit_long_after_destroy_is_a_real_quit() {
        let t = Instant::now();
        assert!(!is_recent(Some(t), t + CLOSE_WINDOW + Duration::from_millis(1)));
    }

    #[test]
    fn exit_with_no_destroy_is_a_real_quit() {
        assert!(!is_recent(None, Instant::now()));
    }
}
