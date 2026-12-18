//! The webview holds password fields and can call account-changing commands, and it renders
//! strings from other users, so it must run under a restrictive CSP.

fn config() -> serde_json::Value {
    serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses")
}

#[test]
fn production_csp_is_restrictive() {
    let cfg = config();
    let csp = cfg["app"]["security"]["csp"].as_str().expect("a CSP string, not null");
    assert!(csp.contains("default-src 'self'"), "{csp}");
    assert!(csp.contains("connect-src ipc: http://ipc.localhost"), "{csp}");
    // no inline or eval script and no wildcards in production
    let script = csp.split(';').find(|d| d.trim().starts_with("script-src")).expect("script-src");
    assert!(!script.contains("unsafe-inline") && !script.contains("unsafe-eval") && !script.contains('*'), "{csp}");
    assert!(!csp.contains('*'), "{csp}");
}
