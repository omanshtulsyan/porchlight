mod api;
mod commands;
mod constants;
mod core;
pub mod detect;
mod crypto;
mod names;
mod presence;
mod protocol;
mod session;
mod settings;
mod tray;
mod tray_model;
mod window;
mod ws;

use crate::core::{CoreCmd, CoreHandle};
use crate::settings::LocalSettings;
use crate::tray::{Tray, TrayAction};
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;

/// Debug builds only: `PORCHLIGHT_DEV_LOGIN=user:password` signs in (or signs up) at startup.
#[cfg(debug_assertions)]
fn dev_login(server: &str, dir: &std::path::Path) -> Option<session::Session> {
    use crate::api::{Api, ApiError};
    let raw = std::env::var("PORCHLIGHT_DEV_LOGIN").ok()?;
    let (user, pass) = raw.split_once(':')?;
    let hash = crypto::prehash(user, pass);
    let api = Api::new(server, None);
    let resp = tauri::async_runtime::block_on(async {
        match api.login(user, &hash, "Porchlight dev").await {
            Err(ApiError::Http { code, .. }) if code == "invalid_credentials" => api.signup(user, &hash).await,
            other => other,
        }
    });
    match resp {
        Ok(r) => {
            let s = session::Session { server: server.to_string(), username: r.user.username, user_id: r.user.id, token: r.token };
            if let Err(e) = session::save(dir, &s) {
                eprintln!("[dev-login] could not save session: {e}");
            }
            Some(s)
        }
        Err(e) => {
            eprintln!("[dev-login] failed: {e:?}");
            None
        }
    }
}

/// Flip "Share what I'm using". Settings on disk are the source of truth: the core
/// saves recent apps there too, so read-modify-write keeps both in step.
fn toggle_share(app: &AppHandle) {
    let dir = app.path().app_config_dir().unwrap_or_default();
    let mut s = LocalSettings::load(&dir);
    s.paused = !s.paused;
    if let Err(e) = s.save(&dir) {
        eprintln!("[settings] could not save: {e}");
    }
    let _ = app.state::<CoreHandle>().tx.send(CoreCmd::SettingsChanged(s));
}

fn on_tray_action(app: &AppHandle, action: TrayAction) {
    let core = app.state::<CoreHandle>();
    match action {
        TrayAction::ToggleShare => toggle_share(app),
        TrayAction::ToggleInvisible => {
            let on = core.state.lock().map(|s| s.own.invisible).unwrap_or(false);
            let _ = core.tx.send(CoreCmd::SetInvisible(!on));
        }
        TrayAction::Open => window::open_dashboard(app, "#/people"),
        TrayAction::OpenPerson(id) => window::open_dashboard(app, &format!("#/people/{id}")),
        TrayAction::Quit => {
            let _ = core.tx.send(CoreCmd::Quit);
        }
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| window::open_dashboard(app, "#/people")))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let dir = app.path().app_config_dir()?;
            let settings = LocalSettings::load(&dir);
            #[allow(unused_mut)]
            let mut session = session::load(&dir);
            #[cfg(debug_assertions)]
            if session.is_none() {
                session = dev_login(&settings.server_url, &dir);
            }

            // The tray goes first: the core renders into it, and menu clicks reach the
            // core through the managed handle, so neither needs the other at construction.
            let handle = app.handle().clone();
            let tray = Tray::new(app.handle(), move |a| on_tray_action(&handle, a))?;
            app.manage(tray);

            // `setup` runs on the main thread, which the platform's `start` requires.
            let core = core::start(app.handle().clone(), detect::platform(), settings, session);
            app.manage(core);

            // Windows logoff / shutdown (WM_ENDSESSION): send `bye` before the process is ended.
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                detect::set_session_end_hook(move || {
                    let (ack, done) = std::sync::mpsc::channel();
                    if handle.state::<CoreHandle>().tx.send(CoreCmd::Flush(ack)).is_ok() {
                        let _ = done.recv_timeout(std::time::Duration::from_millis(1500));
                    }
                    // ENDSESSION_CLOSEAPP (Restart Manager, an installer update) leaves the process
                    // alive after the core loop has ended: exit it.
                    handle.exit(0);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::check_server,
            commands::sign_up,
            commands::log_in,
            commands::log_out,
            commands::recover,
            commands::change_password,
            commands::regen_recovery_code,
            commands::delete_account,
            commands::send_friend_request,
            commands::accept_request,
            commands::decline_request,
            commands::remove_friend,
            commands::block_user,
            commands::unblock_user,
            commands::set_visibility,
            commands::set_invisible,
            commands::set_default_visibility,
            commands::set_display_name,
            commands::get_local_settings,
            commands::update_local_settings,
            commands::clear_recent_apps,
            commands::get_autostart,
            commands::set_autostart,
            commands::close_dashboard,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Porchlight");

    app.run(|app, event| match event {
        // Keep running with no windows. Closing the dashboard also lands here (the last
        // window went), and that must only keep the tray app alive. A user quit (Cmd-Q,
        // Apple event, logout) has no such window close before it: hold it and route it
        // through the core so `bye` goes out first; the core then calls app.exit(0),
        // which arrives with a code and passes.
        RunEvent::ExitRequested { code: None, api, .. } => {
            api.prevent_exit();
            if !window::exit_caused_by_dashboard_close() {
                let _ = app.state::<CoreHandle>().tx.send(CoreCmd::Quit);
            }
        }
        // Last chance if the system ends the process anyway: flush `bye` and wait for it.
        RunEvent::Exit => {
            if let Some(core) = app.try_state::<CoreHandle>() {
                let (ack, done) = std::sync::mpsc::channel();
                if core.tx.send(CoreCmd::Flush(ack)).is_ok() {
                    let _ = done.recv_timeout(std::time::Duration::from_millis(1000));
                }
            }
        }
        _ => {}
    });
}
