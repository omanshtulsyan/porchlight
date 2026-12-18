#![allow(dead_code)] // consumed by later tasks (core)

//! Presence state machine: pure, clock-injected (no timers, no I/O).

use crate::constants::APP_HOLD_MS;
use crate::protocol::DeviceState;

pub struct MachineConfig {
    pub idle_threshold_secs: u64,
    pub exclusions: Vec<String>,
    pub never_idle: Vec<String>,
    pub paused: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Outgoing {
    pub state: DeviceState,
    pub app: Option<String>,
    pub idle_seconds: u64,
}

pub struct PresenceMachine {
    cfg: MachineConfig,
    committed: Option<String>,
    /// When `committed` became the committed app.
    committed_at: u64,
    /// (name, changed_at_ms) of an app waiting out the hold.
    pending: Option<(String, u64)>,
    locked_at: Option<u64>,
    os_idle: u64,
    fullscreen: bool,
    /// Last known clock, used to compute idle seconds while locked.
    now_ms: u64,
    last_emitted: (DeviceState, Option<String>),
}

fn contains_ci(list: &[String], name: &str) -> bool {
    list.iter().any(|x| x.to_lowercase() == name.to_lowercase())
}

impl PresenceMachine {
    pub fn new(cfg: MachineConfig) -> Self {
        let mut m = Self {
            cfg,
            committed: None,
            committed_at: 0,
            pending: None,
            locked_at: None,
            os_idle: 0,
            fullscreen: false,
            now_ms: 0,
            last_emitted: (DeviceState::Active, None),
        };
        m.last_emitted = (m.state(), m.effective_app());
        m
    }

    fn effective_app(&self) -> Option<String> {
        if self.cfg.paused {
            return None;
        }
        let app = self.committed.as_ref()?;
        if contains_ci(&self.cfg.exclusions, app) {
            None
        } else {
            Some(app.clone())
        }
    }

    fn state(&self) -> DeviceState {
        if self.locked_at.is_some() {
            return DeviceState::Idle;
        }
        let exempt = self.fullscreen
            || self.committed.as_deref().is_some_and(|a| contains_ci(&self.cfg.never_idle, a));
        if self.os_idle >= self.cfg.idle_threshold_secs && !exempt {
            DeviceState::Idle
        } else {
            DeviceState::Active
        }
    }

    fn idle_seconds(&self) -> u64 {
        match self.locked_at {
            Some(at) => self.os_idle.max(self.now_ms.saturating_sub(at) / 1000),
            None => self.os_idle,
        }
    }

    /// How long the shown app has been in front, for a hello after a reconnect.
    pub fn app_seconds(&self) -> Option<u64> {
        self.effective_app()?;
        Some(self.now_ms.saturating_sub(self.committed_at) / 1000)
    }

    /// Restart the in-front timer from `now`: after sleep, bye, lock or a long offline gap
    /// the app has not been watched, so a hello must not claim the earlier time.
    pub fn restart_app_timer(&mut self, now_ms: u64) {
        self.now_ms = self.now_ms.max(now_ms);
        self.committed_at = now_ms;
    }

    pub fn current(&self) -> Outgoing {
        Outgoing { state: self.state(), app: self.effective_app(), idle_seconds: self.idle_seconds() }
    }

    /// Emit only when (state, effective app) differs from the last emitted pair.
    fn emit_if_changed(&mut self) -> Option<Outgoing> {
        let cur = self.current();
        let key = (cur.state, cur.app.clone());
        if key == self.last_emitted {
            None
        } else {
            self.last_emitted = key;
            Some(cur)
        }
    }

    pub fn set_config(&mut self, cfg: MachineConfig) -> Option<Outgoing> {
        self.cfg = cfg;
        self.emit_if_changed()
    }

    pub fn app_changed(&mut self, name: String, now_ms: u64) {
        if self.committed.as_deref() == Some(name.as_str()) {
            self.pending = None;
        } else if self.pending.as_ref().map(|(n, _)| n) != Some(&name) {
            self.pending = Some((name, now_ms));
        }
    }

    pub fn screen_locked(&mut self, locked: bool, now_ms: u64) -> Option<Outgoing> {
        self.now_ms = self.now_ms.max(now_ms);
        if locked {
            if self.locked_at.is_none() {
                // Keep the pre-lock os_idle: idle_seconds = max(os_idle, lock duration).
                self.locked_at = Some(now_ms);
            }
            self.emit_if_changed()
        } else {
            self.locked_at = None;
            None
        }
    }

    pub fn tick(&mut self, now_ms: u64, os_idle_secs: u64, fullscreen: bool) -> Option<Outgoing> {
        self.now_ms = now_ms;
        self.os_idle = os_idle_secs;
        self.fullscreen = fullscreen;
        if let Some((name, at)) = &self.pending {
            if now_ms >= at + APP_HOLD_MS {
                self.committed = Some(name.clone());
                self.committed_at = at + APP_HOLD_MS;
                self.pending = None;
            }
        }
        self.emit_if_changed()
    }

    pub fn next_deadline(&self) -> Option<u64> {
        self.pending.as_ref().map(|(_, at)| at + APP_HOLD_MS)
    }

    pub fn committed_app(&self) -> Option<&str> {
        self.committed.as_deref()
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use DeviceState::{Active, Idle};

    fn cfg_default() -> MachineConfig {
        MachineConfig { idle_threshold_secs: 300, exclusions: vec![], never_idle: vec![], paused: false }
    }
    fn cfg_excl(e: &[&str]) -> MachineConfig {
        MachineConfig { exclusions: e.iter().map(|s| s.to_string()).collect(), ..cfg_default() }
    }
    fn cfg_paused() -> MachineConfig {
        MachineConfig { paused: true, ..cfg_default() }
    }
    fn out(state: DeviceState, app: Option<&str>, idle_seconds: u64) -> Outgoing {
        Outgoing { state, app: app.map(String::from), idle_seconds }
    }

    #[test]
    fn full_sequence() {
        let mut m = PresenceMachine::new(cfg_default());
        assert_eq!(m.next_deadline(), None);
        m.app_changed("VS Code".into(), 0);
        assert_eq!(m.next_deadline(), Some(3_000));
        assert_eq!(m.tick(2_999, 0, false), None);
        assert_eq!(m.tick(3_000, 0, false), Some(out(Active, Some("VS Code"), 0)));
        assert_eq!(m.next_deadline(), None);
        // quick switch: only the held app is sent
        m.app_changed("A".into(), 10_000);
        m.app_changed("B".into(), 11_000);
        assert_eq!(m.tick(13_500, 0, false), None);
        assert_eq!(m.tick(14_000, 0, false), Some(out(Active, Some("B"), 0)));
        // bouncing back to the committed app cancels
        m.app_changed("C".into(), 20_000);
        m.app_changed("B".into(), 21_000);
        assert_eq!(m.next_deadline(), None);
        assert_eq!(m.tick(30_000, 0, false), None);
        // idle and back
        assert_eq!(m.tick(40_000, 299, false), None);
        assert_eq!(m.tick(50_000, 300, false), Some(out(Idle, Some("B"), 300)));
        assert_eq!(m.tick(60_000, 310, false), None);
        assert_eq!(m.tick(70_000, 3, false), Some(out(Active, Some("B"), 3)));
        // fullscreen stays active
        assert_eq!(m.tick(80_000, 900, true), None);
        // lock: emits idle at once, carrying the pre-lock idle time (last tick had os_idle 900);
        // stays idle on stray input; unlock + tick -> active
        assert_eq!(m.screen_locked(true, 100_000), Some(out(Idle, Some("B"), 900)));
        assert_eq!(m.tick(110_000, 0, false), None);
        assert_eq!(m.screen_locked(false, 120_000), None);
        assert_eq!(m.tick(120_000, 0, false), Some(out(Active, Some("B"), 0)));
        // exclusions and pause hide the app; undoing them re-emits
        assert_eq!(m.set_config(cfg_excl(&["b"])), Some(out(Active, None, 0)));
        assert_eq!(m.set_config(cfg_default()), Some(out(Active, Some("B"), 0)));
        assert_eq!(m.set_config(cfg_paused()), Some(out(Active, None, 0)));
        m.app_changed("Z".into(), 200_000);
        assert_eq!(m.tick(203_000, 0, false), None);
        assert_eq!(m.committed_app(), Some("Z"));
    }

    #[test]
    fn app_seconds_counts_from_the_commit() {
        let mut m = PresenceMachine::new(cfg_default());
        assert_eq!(m.app_seconds(), None);
        m.app_changed("VS Code".into(), 10_000);
        m.tick(13_000, 0, false); // committed at 13 s
        assert_eq!(m.app_seconds(), Some(0));
        m.tick(73_000, 0, false);
        assert_eq!(m.app_seconds(), Some(60));
        // a new app restarts the count; a hidden app reports none
        m.app_changed("Figma".into(), 80_000);
        m.tick(83_000, 0, false);
        assert_eq!(m.app_seconds(), Some(0));
        m.set_config(cfg_excl(&["figma"]));
        assert_eq!(m.app_seconds(), None);
    }

    #[test]
    fn restart_app_timer_drops_the_earlier_time() {
        let mut m = PresenceMachine::new(cfg_default());
        m.app_changed("VS Code".into(), 10_000);
        m.tick(13_000, 0, false);
        m.tick(86_413_000, 0, false); // a day later
        assert_eq!(m.app_seconds(), Some(86_400));
        m.restart_app_timer(86_413_000);
        assert_eq!(m.app_seconds(), Some(0));
        m.tick(86_433_000, 0, false);
        assert_eq!(m.app_seconds(), Some(20));
    }

    #[test]
    fn never_idle_is_case_insensitive() {
        let mut m = PresenceMachine::new(MachineConfig { never_idle: vec!["vlc".into()], ..cfg_default() });
        m.app_changed("VLC".into(), 0);
        assert_eq!(m.tick(3_000, 0, false), Some(out(Active, Some("VLC"), 0)));
        assert_eq!(m.tick(13_000, 900, false), None);
        assert_eq!(m.current(), out(Active, Some("VLC"), 900));
    }

    #[test]
    fn locked_idle_seconds_grow_with_lock_time() {
        let mut m = PresenceMachine::new(cfg_default());
        m.screen_locked(true, 100_000);
        assert_eq!(m.current().idle_seconds, 0);
        m.tick(160_000, 5, false);
        assert_eq!(m.current().idle_seconds, 60);
    }

    #[test]
    fn lock_keeps_pre_lock_idle_time() {
        let mut m = PresenceMachine::new(cfg_default());
        // 120 s since last input (below threshold), then the screen auto-locks.
        assert_eq!(m.tick(100_000, 120, false), None);
        assert_eq!(m.screen_locked(true, 100_500), Some(out(Idle, None, 120)));
        // lock duration overtakes os_idle later
        m.tick(400_000, 5, false);
        assert_eq!(m.current().idle_seconds, 299);
        // already idle (past threshold) when locked: current() does not under-report
        let mut m = PresenceMachine::new(cfg_default());
        assert_eq!(m.tick(50_000, 400, false), Some(out(Idle, None, 400)));
        assert_eq!(m.screen_locked(true, 51_000), None);
        assert_eq!(m.current().idle_seconds, 400);
    }

    #[test]
    fn excluded_app_still_tracked_as_committed() {
        let mut m = PresenceMachine::new(cfg_excl(&["Secret"]));
        m.app_changed("Secret".into(), 0);
        assert_eq!(m.tick(3_000, 0, false), None);
        assert_eq!(m.committed_app(), Some("Secret"));
        assert_eq!(m.current().app, None);
    }
}
