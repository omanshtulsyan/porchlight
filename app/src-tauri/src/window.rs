//! The dashboard window: created on demand, destroyed on close. While it exists the
//! app is a regular (Dock-visible) app so the window can take focus; once it is gone
//! the app goes back to being a tray-only accessory.

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const LABEL: &str = "dashboard";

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
