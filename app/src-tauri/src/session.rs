#![allow(dead_code)] // consumed by later tasks (core, commands)
//! The signed-in session, stored as `session.json` in the app data dir. On macOS the file is
//! mode 0600 and holds the token. On Windows the token lives in Credential Manager (service
//! `porchlight`, user `<server host>/<username>`) and the file keeps only the non-secret fields.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

const FILE: &str = "session.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub server: String,
    pub username: String,
    pub user_id: String,
    pub token: String,
}

/// Where the secret token is kept when it is not in `session.json`.
pub(crate) trait Vault {
    fn put(&self, key: &str, token: &str) -> Result<(), String>;
    /// `Ok(None)` when there is no such credential.
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    /// A missing credential is not an error.
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// Host (and port) of a server URL, lowercase: `https://Porchlight.example.dev/x` -> `porchlight.example.dev`.
pub(crate) fn server_host(url: &str) -> String {
    let rest = url.trim().split_once("://").map_or(url.trim(), |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    host.to_lowercase()
}

/// Credential user name: `<server host>/<username>`.
pub(crate) fn credential_user(server: &str, username: &str) -> String {
    format!("{}/{}", server_host(server), username.to_lowercase())
}

#[cfg(windows)]
struct CredentialManager;

#[cfg(windows)]
impl CredentialManager {
    fn entry(key: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new("porchlight", key).map_err(|e| e.to_string())
    }
}

#[cfg(windows)]
impl Vault for CredentialManager {
    fn put(&self, key: &str, token: &str) -> Result<(), String> {
        Self::entry(key)?.set_password(token).map_err(|e| e.to_string())
    }
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        match Self::entry(key)?.get_password() {
            Ok(t) => Ok(Some(t)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(windows)]
fn vault() -> Option<&'static dyn Vault> {
    Some(&CredentialManager)
}

#[cfg(not(windows))]
fn vault() -> Option<&'static dyn Vault> {
    None
}

/// Returns `None` when the file is missing or unreadable as a session.
pub fn load(dir: &Path) -> Option<Session> {
    load_with(vault(), dir)
}

/// Atomic write (temp file + rename), readable only by the owner.
pub fn save(dir: &Path, s: &Session) -> io::Result<()> {
    save_with(vault(), dir, s)
}

/// Removes the session file (and the stored credential); a missing file is not an error.
pub fn clear(dir: &Path) -> io::Result<()> {
    clear_with(vault(), dir)
}

fn load_with(vault: Option<&dyn Vault>, dir: &Path) -> Option<Session> {
    let text = fs::read_to_string(dir.join(FILE)).ok()?;
    let mut s: Session = serde_json::from_str(&text).ok()?;
    if let Some(v) = vault {
        if s.token.is_empty() {
            // The token is not in the file: it is in the vault, or the session is gone.
            s.token = match v.get(&credential_user(&s.server, &s.username)) {
                Ok(t) => t.filter(|t| !t.is_empty())?,
                Err(e) => {
                    eprintln!("[session] could not read the stored credential: {e}");
                    return None;
                }
            };
        } else if let Err(e) = save_with(Some(v), dir, &s) {
            // A token left in the file by an older build: move it into the vault and rewrite the
            // file without it. If that fails the session still works; it is retried next launch.
            eprintln!("[session] could not move the token into the credential vault: {e}");
        }
    }
    Some(s)
}

fn save_with(vault: Option<&dyn Vault>, dir: &Path, s: &Session) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let on_disk = match vault {
        Some(v) => {
            v.put(&credential_user(&s.server, &s.username), &s.token).map_err(io::Error::other)?;
            Session { token: String::new(), ..s.clone() }
        }
        None => s.clone(),
    };
    let json = serde_json::to_vec_pretty(&on_disk).map_err(io::Error::other)?;
    atomic_write(&dir.join(FILE), &json, true)
}

fn clear_with(vault: Option<&dyn Vault>, dir: &Path) -> io::Result<()> {
    // Delete the credential first but never let its failure keep session.json: a leftover file
    // would sign the user straight back in. The file always goes; the credential error follows.
    let credential = match vault {
        // Read the file raw: the credential's key comes from its server and username.
        Some(v) => fs::read_to_string(dir.join(FILE))
            .ok()
            .and_then(|t| serde_json::from_str::<Session>(&t).ok())
            .map_or(Ok(()), |s| v.delete(&credential_user(&s.server, &s.username))),
        None => Ok(()),
    };
    let file = match fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    };
    credential.map_err(io::Error::other).and(file)
}

/// Write `bytes` to `path` via a sibling temp file and rename. When `private`,
/// the file is created with mode 0600 (unix) so it is never briefly world-readable.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8], private: bool) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let _ = fs::remove_file(&tmp); // a stale temp file must not keep its old mode
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut f = opts.open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Session {
        Session {
            server: "http://127.0.0.1:8787".into(),
            username: "rahul".into(),
            user_id: "01HX".into(),
            token: "tok".into(),
        }
    }

    use std::cell::RefCell;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MemVault(RefCell<HashMap<String, String>>);
    impl Vault for MemVault {
        fn put(&self, key: &str, token: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(key.into(), token.into());
            Ok(())
        }
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            Ok(self.0.borrow().get(key).cloned())
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            self.0.borrow_mut().remove(key);
            Ok(())
        }
    }

    #[test]
    fn credential_key_format() {
        assert_eq!(server_host("https://Porchlight.Example.workers.dev/api/x"), "porchlight.example.workers.dev");
        assert_eq!(server_host("http://127.0.0.1:8787"), "127.0.0.1:8787");
        assert_eq!(server_host("http://user:pw@host.example:9/a?b#c"), "host.example:9");
        assert_eq!(server_host("host.example"), "host.example");
        assert_eq!(credential_user("https://porchlight.example.dev", "Rahul"), "porchlight.example.dev/rahul");
    }

    #[test]
    fn with_a_vault_the_file_holds_no_token() {
        let d = tempfile::tempdir().unwrap();
        let v = MemVault::default();
        save_with(Some(&v), d.path(), &sample()).unwrap();
        let raw = fs::read_to_string(d.path().join(FILE)).unwrap();
        assert!(!raw.contains("\"tok\""), "token leaked into session.json: {raw}");
        assert_eq!(v.get("127.0.0.1:8787/rahul").unwrap().as_deref(), Some("tok"));
        assert_eq!(load_with(Some(&v), d.path()), Some(sample()));
    }

    #[test]
    fn missing_credential_means_signed_out_and_legacy_file_token_still_loads() {
        let d = tempfile::tempdir().unwrap();
        let v = MemVault::default();
        save_with(Some(&v), d.path(), &sample()).unwrap();
        v.delete("127.0.0.1:8787/rahul").unwrap();
        assert_eq!(load_with(Some(&v), d.path()), None);
        save_with(None, d.path(), &sample()).unwrap(); // token in the file
        assert_eq!(load_with(Some(&v), d.path()), Some(sample()));
    }

    #[test]
    fn clear_deletes_the_credential_too() {
        let d = tempfile::tempdir().unwrap();
        let v = MemVault::default();
        save_with(Some(&v), d.path(), &sample()).unwrap();
        clear_with(Some(&v), d.path()).unwrap();
        assert!(v.0.borrow().is_empty());
        assert_eq!(load_with(Some(&v), d.path()), None);
        clear_with(Some(&v), d.path()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn save_is_private_and_roundtrips() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let s = sample();
        save(d.path(), &s).unwrap();
        let mode = fs::metadata(d.path().join(FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(load(d.path()), Some(s));
        assert!(!d.path().join("session.tmp").exists());
    }

    #[test]
    fn overwrite_keeps_private_mode_and_new_content() {
        let d = tempfile::tempdir().unwrap();
        save(d.path(), &sample()).unwrap();
        let mut s2 = sample();
        s2.token = "other".into();
        save(d.path(), &s2).unwrap();
        assert_eq!(load(d.path()), Some(s2));
    }

    #[test]
    fn corrupt_or_missing_loads_none() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(load(d.path()), None);
        fs::write(d.path().join(FILE), "{oops").unwrap();
        assert_eq!(load(d.path()), None);
    }

    #[test]
    fn clear_removes_and_tolerates_missing() {
        let d = tempfile::tempdir().unwrap();
        save(d.path(), &sample()).unwrap();
        clear(d.path()).unwrap();
        assert_eq!(load(d.path()), None);
        clear(d.path()).unwrap();
    }

    struct BrokenVault;
    impl Vault for BrokenVault {
        fn put(&self, _: &str, _: &str) -> Result<(), String> {
            Err("locked".into())
        }
        fn get(&self, _: &str) -> Result<Option<String>, String> {
            Err("locked".into())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Err("locked".into())
        }
    }

    #[test]
    fn clear_removes_the_file_even_when_the_vault_delete_fails() {
        let d = tempfile::tempdir().unwrap();
        save_with(None, d.path(), &sample()).unwrap();
        let err = clear_with(Some(&BrokenVault), d.path()).unwrap_err();
        assert!(err.to_string().contains("locked"), "credential error is returned: {err}");
        assert!(!d.path().join(FILE).exists(), "session.json must be gone");
    }

    #[test]
    fn legacy_file_token_is_migrated_into_the_vault() {
        let d = tempfile::tempdir().unwrap();
        let v = MemVault::default();
        save_with(None, d.path(), &sample()).unwrap(); // older build: token in the file
        assert_eq!(load_with(Some(&v), d.path()), Some(sample()));
        let raw = fs::read_to_string(d.path().join(FILE)).unwrap();
        assert!(!raw.contains("\"tok\""), "token still in session.json: {raw}");
        assert_eq!(v.get("127.0.0.1:8787/rahul").unwrap().as_deref(), Some("tok"));
        assert_eq!(load_with(Some(&v), d.path()), Some(sample()), "loads from the vault now");
    }

    #[test]
    fn failed_migration_keeps_the_file_token_and_the_session() {
        let d = tempfile::tempdir().unwrap();
        save_with(None, d.path(), &sample()).unwrap();
        assert_eq!(load_with(Some(&BrokenVault), d.path()), Some(sample()));
        assert!(fs::read_to_string(d.path().join(FILE)).unwrap().contains("\"tok\""));
    }

    #[test]
    fn vault_read_error_is_signed_out_not_a_panic() {
        let d = tempfile::tempdir().unwrap();
        let v = MemVault::default();
        save_with(Some(&v), d.path(), &sample()).unwrap();
        assert_eq!(load_with(Some(&BrokenVault), d.path()), None);
    }
}
