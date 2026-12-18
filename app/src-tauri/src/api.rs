//! REST client for the Porchlight server (`/v1`, spec section 6.7).
//! Consumed by later tasks (core, commands), hence the dead-code allowance.
#![allow(dead_code)]

use crate::protocol::{Graph, ServerSettings, User, Visibility};
use serde::de::{DeserializeOwned, IgnoredAny};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    /// The server answered with a non-2xx status.
    Http { status: u16, code: String, message: String },
    /// No usable answer: DNS, refused, TLS, timeout, or an unreadable body.
    Network(String),
}

/// Reads the server's `{error: {code, message}}` body; any other body (HTML from a
/// proxy, empty) becomes `http_<status>`.
pub fn parse_error(status: u16, body: &str) -> ApiError {
    #[derive(Deserialize)]
    struct Envelope {
        error: Inner,
    }
    #[derive(Deserialize)]
    struct Inner {
        code: String,
        #[serde(default)]
        message: String,
    }
    match serde_json::from_str::<Envelope>(body) {
        Ok(Envelope { error }) => ApiError::Http { status, code: error.code, message: error.message },
        Err(_) => ApiError::Http {
            status,
            code: format!("http_{status}"),
            message: format!("Server returned HTTP {status}"),
        },
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResp {
    pub token: String,
    pub user: User,
    #[serde(default)]
    pub recovery_code: Option<String>,
}

pub struct Api {
    base: String,
    token: Option<String>,
    client: reqwest::Client,
}

impl Api {
    pub fn new(base: &str, token: Option<String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client builds with static config");
        Self { base: base.trim_end_matches('/').to_string(), token, client }
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        timeout: Option<Duration>,
    ) -> Result<T, ApiError> {
        let mut req = self.client.request(method, format!("{}/v1{}", self.base, path));
        if let Some(t) = &self.token {
            req = req.bearer_auth(t);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        let resp = req.send().await.map_err(|e| ApiError::Network(e.to_string()))?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
        if !status.is_success() {
            return Err(parse_error(status.as_u16(), &text));
        }
        let value: Value = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).map_err(|e| ApiError::Network(format!("bad response: {e}")))?
        };
        serde_json::from_value(value).map_err(|e| ApiError::Network(format!("bad response: {e}")))
    }

    async fn post<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T, ApiError> {
        self.call(reqwest::Method::POST, path, Some(body), None).await
    }

    async fn post_empty<T: DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        self.call(reqwest::Method::POST, path, None, None).await
    }

    async fn delete<T: DeserializeOwned>(&self, path: &str, body: Option<Value>) -> Result<T, ApiError> {
        self.call(reqwest::Method::DELETE, path, body, None).await
    }

    pub async fn health(&self, timeout: Duration) -> Result<(), ApiError> {
        self.call::<Value>(reqwest::Method::GET, "/health", None, Some(timeout)).await.map(|_| ())
    }

    pub async fn signup(&self, username: &str, password_hash: &str) -> Result<AuthResp, ApiError> {
        self.post("/signup", json!({ "username": username, "passwordHash": password_hash })).await
    }

    pub async fn login(&self, username: &str, password_hash: &str, device_name: &str) -> Result<AuthResp, ApiError> {
        self.post(
            "/login",
            json!({ "username": username, "passwordHash": password_hash, "deviceName": device_name }),
        )
        .await
    }

    pub async fn logout(&self) -> Result<(), ApiError> {
        self.post_empty::<IgnoredAny>("/logout").await.map(|_| ())
    }

    /// The signed-in user. There is no dedicated endpoint; `GET /graph` carries `me`.
    pub async fn me(&self) -> Result<User, ApiError> {
        Ok(self.graph().await?.me)
    }

    /// `POST /recover` answers `{token, recoveryCode, user}` in one go, so the new recovery
    /// code can never be lost to a failed follow-up request.
    pub async fn recover(&self, username: &str, code: &str, new_hash: &str) -> Result<AuthResp, ApiError> {
        self.post(
            "/recover",
            json!({ "username": username, "recoveryCode": code, "newPasswordHash": new_hash }),
        )
        .await
    }

    /// Returns the new session token (all other sessions are revoked server-side).
    pub async fn change_password(&self, old_hash: &str, new_hash: &str) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        struct Raw {
            token: String,
        }
        let raw: Raw = self.post("/password", json!({ "oldHash": old_hash, "newHash": new_hash })).await?;
        Ok(raw.token)
    }

    pub async fn regen_recovery_code(&self, password_hash: &str) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            recovery_code: String,
        }
        let raw: Raw = self.post("/recovery-code", json!({ "passwordHash": password_hash })).await?;
        Ok(raw.recovery_code)
    }

    pub async fn delete_account(&self, password_hash: &str) -> Result<(), ApiError> {
        self.delete::<IgnoredAny>("/me", Some(json!({ "passwordHash": password_hash }))).await.map(|_| ())
    }

    pub async fn graph(&self) -> Result<Graph, ApiError> {
        self.call(reqwest::Method::GET, "/graph", None, None).await
    }

    pub async fn send_friend_request(&self, username: &str) -> Result<Value, ApiError> {
        self.post("/friends/requests", json!({ "username": username })).await
    }

    pub async fn accept_request(&self, id: &str) -> Result<(), ApiError> {
        self.post_empty::<IgnoredAny>(&format!("/friends/requests/{id}/accept")).await.map(|_| ())
    }

    pub async fn decline_request(&self, id: &str) -> Result<(), ApiError> {
        self.post_empty::<IgnoredAny>(&format!("/friends/requests/{id}/decline")).await.map(|_| ())
    }

    pub async fn remove_friend(&self, user_id: &str) -> Result<(), ApiError> {
        self.delete::<IgnoredAny>(&format!("/friends/{user_id}"), None).await.map(|_| ())
    }

    pub async fn block(&self, user_id: &str) -> Result<(), ApiError> {
        self.post::<IgnoredAny>("/blocks", json!({ "userId": user_id })).await.map(|_| ())
    }

    pub async fn unblock(&self, user_id: &str) -> Result<(), ApiError> {
        self.delete::<IgnoredAny>(&format!("/blocks/{user_id}"), None).await.map(|_| ())
    }

    pub async fn set_visibility(&self, user_id: &str, level: Visibility) -> Result<(), ApiError> {
        self.call::<IgnoredAny>(
            reqwest::Method::PUT,
            &format!("/visibility/{user_id}"),
            Some(json!({ "level": level })),
            None,
        )
        .await
        .map(|_| ())
    }

    /// `patch` may hold `invisible`, `defaultVisibility` and `displayName`.
    pub async fn update_settings(&self, patch: Value) -> Result<(ServerSettings, User), ApiError> {
        #[derive(Deserialize)]
        struct Raw {
            settings: ServerSettings,
            /// The server names the signed-in user `me`.
            #[serde(alias = "user")]
            me: User,
        }
        let raw: Raw = self.call(reqwest::Method::PUT, "/settings", Some(patch), None).await?;
        Ok((raw.settings, raw.me))
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_error_reads_server_shape() {
        assert!(matches!(parse_error(409, r#"{"error":{"code":"username_taken","message":"…"}}"#),
                         ApiError::Http { status: 409, ref code, .. } if code == "username_taken"));
    }

    #[test]
    fn parse_error_falls_back_for_non_json() {
        assert!(matches!(parse_error(502, "<html>"), ApiError::Http { status: 502, ref code, .. } if code == "http_502"));
    }
}

#[cfg(test)]
mod decode {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// One-shot HTTP server answering any request with `200` and `body`.
    async fn serve(body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 1024];
                    // Read until the header block ends; request bodies here are tiny and sent with it.
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        base
    }

    const OK: &str = r#"{"ok":true}"#;
    const USER: &str = r#"{"id":"01JFQ3Z5K8X9N2M4P6R7S8T9V0","username":"rahul","displayName":"Rahul"}"#;

    #[tokio::test]
    async fn unit_endpoints_accept_the_ok_body() {
        let api = Api::new(&serve(OK).await, Some("t".into()));
        api.logout().await.unwrap();
        api.delete_account("h").await.unwrap();
        api.decline_request("r1").await.unwrap();
        api.remove_friend("u1").await.unwrap();
        api.block("u1").await.unwrap();
        api.unblock("u1").await.unwrap();
        api.set_visibility("u1", Visibility::Hidden).await.unwrap();
    }

    #[tokio::test]
    async fn accept_request_accepts_the_friend_body() {
        let body: &'static str = Box::leak(format!(r#"{{"friend":{USER}}}"#).into_boxed_str());
        Api::new(&serve(body).await, Some("t".into())).accept_request("r1").await.unwrap();
    }

    #[tokio::test]
    async fn unit_endpoints_accept_an_empty_body() {
        Api::new(&serve("").await, Some("t".into())).logout().await.unwrap();
    }

    #[tokio::test]
    async fn recover_needs_one_request_and_keeps_the_new_code() {
        // The server answers every request with this body; a second call (the old GET /graph)
        // would fail to parse it, losing the recovery code.
        let body: &'static str =
            Box::leak(format!(r#"{{"token":"tok","recoveryCode":"AAAAA-BBBBB-CCCCC-DDDDD","user":{USER}}}"#).into_boxed_str());
        let resp = Api::new(&serve(body).await, None).recover("rahul", "old", "hash").await.unwrap();
        assert_eq!(resp.token, "tok");
        assert_eq!(resp.recovery_code.as_deref(), Some("AAAAA-BBBBB-CCCCC-DDDDD"));
        assert_eq!(resp.user.username, "rahul");
    }

    #[tokio::test]
    async fn update_settings_reads_me() {
        let body: &'static str = Box::leak(
            format!(r#"{{"settings":{{"invisible":true,"defaultVisibility":"hidden"}},"me":{USER}}}"#).into_boxed_str(),
        );
        let (settings, me) =
            Api::new(&serve(body).await, Some("t".into())).update_settings(json!({ "invisible": true })).await.unwrap();
        assert_eq!(me.username, "rahul");
        assert!(settings.invisible);
    }
}

#[cfg(test)]
mod live {
    use super::*;
    use crate::crypto::prehash;

    /// Needs `wrangler dev` on 127.0.0.1:8787 (or PORCHLIGHT_TEST_SERVER).
    /// Run: cargo test -- --ignored api_roundtrip_local
    #[tokio::test]
    #[ignore = "needs a local server"]
    async fn api_roundtrip_local() {
        let base = std::env::var("PORCHLIGHT_TEST_SERVER").unwrap_or_else(|_| "http://127.0.0.1:8787".into());
        let suffix = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let (a_name, b_name) = (format!("ana_{suffix}"), format!("ben_{suffix}"));
        let pw = "correct horse battery";

        Api::new(&base, None).health(Duration::from_secs(5)).await.unwrap();
        let a = Api::new(&base, None).signup(&a_name, &prehash(&a_name, pw)).await.unwrap();
        let b = Api::new(&base, None).signup(&b_name, &prehash(&b_name, pw)).await.unwrap();
        let (a_api, b_api) = (Api::new(&base, Some(a.token)), Api::new(&base, Some(b.token)));

        a_api.send_friend_request(&b_name).await.unwrap();
        let incoming = b_api.graph().await.unwrap().incoming;
        assert_eq!(incoming.len(), 1);
        b_api.accept_request(&incoming[0].id).await.unwrap();

        let (ga, gb) = (a_api.graph().await.unwrap(), b_api.graph().await.unwrap());
        assert!(ga.friends.iter().any(|u| u.username == b_name));
        assert!(gb.friends.iter().any(|u| u.username == a_name));

        // The remaining success bodies, as the real server sends them.
        let (settings, me) = a_api.update_settings(json!({ "invisible": true })).await.unwrap();
        assert!(settings.invisible);
        assert_eq!(me.username, a_name);
        a_api.set_visibility(&gb.me.id, Visibility::Status).await.unwrap();
        b_api.remove_friend(&ga.me.id).await.unwrap();
        a_api.block(&gb.me.id).await.unwrap();
        a_api.unblock(&gb.me.id).await.unwrap();
        a_api.logout().await.unwrap();
    }
}
