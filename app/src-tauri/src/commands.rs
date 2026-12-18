//! Tauri commands: the dashboard's only way to reach the core. The webview never sees
//! the session token; every command builds its own `Api` from the saved session.

use crate::api::{Api, ApiError, AuthResp};
use crate::core::{CoreCmd, CoreHandle};
use crate::protocol::Visibility;
use crate::session::{self, Session};
use crate::settings::{LocalSettings, LocalSettingsPatch};
use crate::tray_model::UiState;
use crate::{crypto, window};
use serde::Serialize;
use serde_json::json;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_autostart::ManagerExt;

const MIN_PASSWORD_CHARS: usize = 10;
const MAX_DISPLAY_NAME_CHARS: usize = 32;
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
const DEVICE_NAME: &str = "Porchlight";

/// The error shape the UI receives from every failing command.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

impl CmdError {
    fn new(code: &str, message: &str) -> Self {
        CmdError { code: code.into(), message: message.into() }
    }

    pub fn invalid_input(message: &str) -> Self {
        CmdError::new("invalid_input", message)
    }

    fn not_signed_in() -> Self {
        CmdError::new("not_signed_in", "You're not signed in")
    }

    fn storage(e: impl std::fmt::Display) -> Self {
        CmdError { code: "storage".into(), message: format!("Couldn't save to disk: {e}") }
    }
}

impl From<ApiError> for CmdError {
    fn from(e: ApiError) -> Self {
        match e {
            ApiError::Http { code, message, .. } => CmdError { code, message },
            ApiError::Network(_) => CmdError::new("network", "Can't reach the server"),
        }
    }
}

type CmdResult<T> = Result<T, CmdError>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryResp {
    pub recovery_code: String,
}

#[derive(Debug, Serialize)]
pub struct StatusResp {
    pub status: String,
}

// ---- pure helpers ----------------------------------------------------------------

pub fn validate_password(password: &str) -> CmdResult<()> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(CmdError::invalid_input("Password must be at least 10 characters"));
    }
    Ok(())
}

/// Trim, drop control characters, require 1-32 characters (same rules as the server).
pub fn clean_display_name(name: &str) -> CmdResult<String> {
    let cleaned: String = name.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim().to_string();
    let n = cleaned.chars().count();
    if n == 0 || n > MAX_DISPLAY_NAME_CHARS {
        return Err(CmdError::invalid_input("Display name must be 1 to 32 characters"));
    }
    Ok(cleaned)
}

fn build_session(server: &str, resp: &AuthResp) -> Session {
    Session {
        server: server.trim().trim_end_matches('/').to_string(),
        username: resp.user.username.clone(),
        user_id: resp.user.id.clone(),
        token: resp.token.clone(),
    }
}

async fn check_server_impl(url: &str) -> CmdResult<()> {
    Api::new(url.trim(), None)
        .health(HEALTH_TIMEOUT)
        .await
        .map_err(|_| CmdError::new("network", "Can't reach that server"))
}

// ---- plumbing --------------------------------------------------------------------

fn config_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    app.path().app_config_dir().map_err(CmdError::storage)
}

fn current_session(app: &AppHandle) -> CmdResult<Session> {
    session::load(&config_dir(app)?).ok_or_else(CmdError::not_signed_in)
}

fn authed_api(s: &Session) -> Api {
    Api::new(&s.server, Some(s.token.clone()))
}

fn send(app: &AppHandle, cmd: CoreCmd) {
    let _ = app.state::<CoreHandle>().tx.send(cmd);
}

fn refresh(app: &AppHandle) {
    send(app, CoreCmd::RefreshGraph);
}

/// Argon2 with 64 MiB takes a noticeable moment, so it runs off the async workers.
async fn prehash(username: &str, password: &str) -> CmdResult<String> {
    let (u, p) = (username.to_string(), password.to_string());
    tauri::async_runtime::spawn_blocking(move || crypto::prehash(&u, &p))
        .await
        .map_err(|e| CmdError::new("internal", &format!("Hashing failed: {e}")))
}

/// Save the session and the server choice, then tell the core.
fn establish(app: &AppHandle, server: &str, resp: &AuthResp) -> CmdResult<Session> {
    let dir = config_dir(app)?;
    let s = build_session(server, resp);
    session::save(&dir, &s).map_err(CmdError::storage)?;
    let mut settings = LocalSettings::load(&dir);
    settings.apply(LocalSettingsPatch { server_url: Some(s.server.clone()), ..Default::default() });
    settings.save(&dir).map_err(CmdError::storage)?;
    send(app, CoreCmd::SettingsChanged(settings));
    send(app, CoreCmd::SignedIn(s.clone()));
    Ok(s)
}

fn recovery_of(resp: &AuthResp) -> CmdResult<RecoveryResp> {
    resp.recovery_code
        .clone()
        .map(|recovery_code| RecoveryResp { recovery_code })
        .ok_or_else(|| CmdError::new("bad_response", "The server did not return a recovery code"))
}

/// Read-modify-write of `settings.json` (the core also writes it), then tell the core.
fn edit_settings(app: &AppHandle, f: impl FnOnce(&mut LocalSettings)) -> CmdResult<LocalSettings> {
    let dir = config_dir(app)?;
    let mut s = LocalSettings::load(&dir);
    f(&mut s);
    s.save(&dir).map_err(CmdError::storage)?;
    send(app, CoreCmd::SettingsChanged(s.clone()));
    Ok(s)
}

// ---- state and server ------------------------------------------------------------

#[tauri::command]
pub fn get_state(core: State<'_, CoreHandle>) -> UiState {
    core.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn check_server(url: String) -> CmdResult<()> {
    check_server_impl(&url).await
}

// ---- account ---------------------------------------------------------------------

#[tauri::command]
pub async fn sign_up(app: AppHandle, server: String, username: String, password: String) -> CmdResult<RecoveryResp> {
    validate_password(&password)?;
    let hash = prehash(&username, &password).await?;
    let resp = Api::new(&server, None).signup(&username, &hash).await?;
    let recovery = recovery_of(&resp)?;
    establish(&app, &server, &resp)?;
    Ok(recovery)
}

#[tauri::command]
pub async fn log_in(app: AppHandle, server: String, username: String, password: String) -> CmdResult<()> {
    let hash = prehash(&username, &password).await?;
    let resp = Api::new(&server, None).login(&username, &hash, DEVICE_NAME).await?;
    establish(&app, &server, &resp)?;
    Ok(())
}

#[tauri::command]
pub async fn log_out(app: AppHandle) -> CmdResult<()> {
    if let Ok(s) = current_session(&app) {
        // Best effort: the local sign-out must not depend on the server being reachable.
        let _ = authed_api(&s).logout().await;
    }
    send(&app, CoreCmd::SignedOut);
    Ok(())
}

#[tauri::command]
pub async fn recover(
    app: AppHandle,
    server: String,
    username: String,
    recovery_code: String,
    new_password: String,
) -> CmdResult<RecoveryResp> {
    validate_password(&new_password)?;
    let hash = prehash(&username, &new_password).await?;
    let resp = Api::new(&server, None).recover(&username, &recovery_code, &hash).await?;
    let recovery = recovery_of(&resp)?;
    establish(&app, &server, &resp)?;
    Ok(recovery)
}

#[tauri::command]
pub async fn change_password(app: AppHandle, old_password: String, new_password: String) -> CmdResult<()> {
    validate_password(&new_password)?;
    let s = current_session(&app)?;
    let old = prehash(&s.username, &old_password).await?;
    let new = prehash(&s.username, &new_password).await?;
    let token = authed_api(&s).change_password(&old, &new).await?;
    // The server revoked every other session; keep this one by switching to the new token.
    let renewed = Session { token, ..s };
    session::save(&config_dir(&app)?, &renewed).map_err(CmdError::storage)?;
    send(&app, CoreCmd::SignedIn(renewed));
    Ok(())
}

#[tauri::command]
pub async fn regen_recovery_code(app: AppHandle, password: String) -> CmdResult<RecoveryResp> {
    let s = current_session(&app)?;
    let hash = prehash(&s.username, &password).await?;
    let recovery_code = authed_api(&s).regen_recovery_code(&hash).await?;
    Ok(RecoveryResp { recovery_code })
}

#[tauri::command]
pub async fn delete_account(app: AppHandle, password: String) -> CmdResult<()> {
    let s = current_session(&app)?;
    let hash = prehash(&s.username, &password).await?;
    authed_api(&s).delete_account(&hash).await?;
    send(&app, CoreCmd::SignedOut);
    Ok(())
}

// ---- friends and blocks ----------------------------------------------------------

#[tauri::command]
pub async fn send_friend_request(app: AppHandle, username: String) -> CmdResult<StatusResp> {
    let api = authed_api(&current_session(&app)?);
    let v = api.send_friend_request(username.trim()).await?;
    refresh(&app);
    let status = v.get("status").and_then(|s| s.as_str()).unwrap_or("sent").to_string();
    Ok(StatusResp { status })
}

#[tauri::command]
pub async fn accept_request(app: AppHandle, id: String) -> CmdResult<()> {
    authed_api(&current_session(&app)?).accept_request(&id).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn decline_request(app: AppHandle, id: String) -> CmdResult<()> {
    authed_api(&current_session(&app)?).decline_request(&id).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn remove_friend(app: AppHandle, user_id: String) -> CmdResult<()> {
    authed_api(&current_session(&app)?).remove_friend(&user_id).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn block_user(app: AppHandle, user_id: String) -> CmdResult<()> {
    authed_api(&current_session(&app)?).block(&user_id).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn unblock_user(app: AppHandle, user_id: String) -> CmdResult<()> {
    authed_api(&current_session(&app)?).unblock(&user_id).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn set_visibility(app: AppHandle, user_id: String, level: Visibility) -> CmdResult<()> {
    authed_api(&current_session(&app)?).set_visibility(&user_id, level).await?;
    refresh(&app);
    Ok(())
}

// ---- server-side settings --------------------------------------------------------

/// Invisible is a privacy control, so failures (signed out, network, server) reach the UI.
/// The refresh pulls the new flag into the core's state. The tray toggle uses `CoreCmd::SetInvisible`.
#[tauri::command]
pub async fn set_invisible(app: AppHandle, on: bool) -> CmdResult<()> {
    authed_api(&current_session(&app)?).update_settings(json!({ "invisible": on })).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn set_default_visibility(app: AppHandle, level: Visibility) -> CmdResult<()> {
    authed_api(&current_session(&app)?).update_settings(json!({ "defaultVisibility": level })).await?;
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub async fn set_display_name(app: AppHandle, name: String) -> CmdResult<()> {
    let name = clean_display_name(&name)?;
    authed_api(&current_session(&app)?).update_settings(json!({ "displayName": name })).await?;
    refresh(&app);
    Ok(())
}

// ---- local settings, autostart, window -------------------------------------------

#[tauri::command]
pub fn get_local_settings(app: AppHandle) -> CmdResult<LocalSettings> {
    Ok(LocalSettings::load(&config_dir(&app)?))
}

#[tauri::command]
pub fn update_local_settings(app: AppHandle, patch: LocalSettingsPatch) -> CmdResult<LocalSettings> {
    edit_settings(&app, |s| s.apply(patch))
}

#[tauri::command]
pub fn clear_recent_apps(app: AppHandle) -> CmdResult<()> {
    edit_settings(&app, |s| s.recent_apps.clear()).map(|_| ())
}

#[tauri::command]
pub fn get_autostart(app: AppHandle) -> CmdResult<bool> {
    app.autolaunch().is_enabled().map_err(|e| CmdError::new("autostart", &e.to_string()))
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, on: bool) -> CmdResult<()> {
    let launcher = app.autolaunch();
    let res = if on { launcher.enable() } else { launcher.disable() };
    res.map_err(|e| CmdError::new("autostart", &e.to_string()))
}

#[tauri::command]
pub fn close_dashboard(app: AppHandle) {
    window::close_dashboard(&app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::User;
    use std::time::{Duration, Instant};

    #[test]
    fn network_error_maps_to_fixed_message() {
        let e: CmdError = ApiError::Network("x".into()).into();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("network", "Can't reach the server"));
    }

    #[test]
    fn http_error_keeps_code_and_message() {
        let e: CmdError =
            ApiError::Http { status: 409, code: "username_taken".into(), message: "Username taken".into() }.into();
        assert_eq!(e.code, "username_taken");
        assert_eq!(e.message, "Username taken");
    }

    #[test]
    fn cmd_error_serializes_code_and_message() {
        let v = serde_json::to_value(CmdError::invalid_input("nope")).unwrap();
        assert_eq!(v, serde_json::json!({ "code": "invalid_input", "message": "nope" }));
    }

    #[test]
    fn short_password_is_rejected() {
        let e = validate_password("short").unwrap_err();
        assert_eq!(e.code, "invalid_input");
        assert_eq!(e.message, "Password must be at least 10 characters");
        assert!(validate_password("exactly-10").is_ok());
        assert!(validate_password("123456789").is_err());
    }

    #[test]
    fn display_name_is_trimmed_and_checked() {
        assert_eq!(clean_display_name("  Rahul \u{7}K ").unwrap(), "Rahul K");
        assert_eq!(clean_display_name("   ").unwrap_err().code, "invalid_input");
        assert_eq!(clean_display_name("\u{7}\u{8}").unwrap_err().code, "invalid_input");
        assert_eq!(clean_display_name(&"x".repeat(33)).unwrap_err().code, "invalid_input");
        assert!(clean_display_name(&"x".repeat(32)).is_ok());
    }

    #[test]
    fn session_comes_from_the_server_user_and_trims_the_url() {
        let resp = AuthResp {
            token: "tok".into(),
            user: User { id: "u1".into(), username: "rahul".into(), display_name: "Rahul".into() },
            recovery_code: None,
        };
        let s = build_session("  http://127.0.0.1:8787/ ", &resp);
        assert_eq!(
            s,
            Session { server: "http://127.0.0.1:8787".into(), username: "rahul".into(), user_id: "u1".into(), token: "tok".into() }
        );
    }

    #[tokio::test]
    async fn check_server_times_out_fast_with_a_network_error() {
        let t = Instant::now();
        let e = check_server_impl("http://10.255.255.1:9").await.unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("network", "Can't reach that server"));
        assert!(t.elapsed() < Duration::from_secs(6), "took {:?}", t.elapsed());
    }

    #[tokio::test]
    async fn check_server_rejects_a_refused_connection() {
        let e = check_server_impl("http://127.0.0.1:1").await.unwrap_err();
        assert_eq!(e.code, "network");
    }
}
