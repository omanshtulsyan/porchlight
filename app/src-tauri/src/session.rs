#![allow(dead_code)] // consumed by later tasks (core, commands)
//! The signed-in session, stored as `session.json` (mode 0600) in the app data dir.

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

/// Returns `None` when the file is missing or unreadable as a session.
pub fn load(dir: &Path) -> Option<Session> {
    let text = fs::read_to_string(dir.join(FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Atomic write (temp file + rename), readable only by the owner.
pub fn save(dir: &Path, s: &Session) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let json = serde_json::to_vec_pretty(s).map_err(io::Error::other)?;
    atomic_write(&dir.join(FILE), &json, true)
}

/// Removes the session file; a missing file is not an error.
pub fn clear(dir: &Path) -> io::Result<()> {
    match fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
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
}
