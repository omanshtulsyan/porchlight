//! Pure helpers for the Windows detector. Compiled on every OS so they are unit-tested
//! everywhere; only `windows.rs` (Windows) uses them outside the tests.
#![cfg_attr(not(windows), allow(dead_code))]

// Window messages and codes the detector handles (plain numbers from winuser.h / wtsapi32.h).
pub const WM_QUERYENDSESSION: u32 = 0x0011;
pub const WM_ENDSESSION: u32 = 0x0016;
pub const WM_POWERBROADCAST: u32 = 0x0218;
pub const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
pub const PBT_APMSUSPEND: usize = 0x0004;
pub const PBT_APMRESUMESUSPEND: usize = 0x0007;
pub const PBT_APMRESUMEAUTOMATIC: usize = 0x0012;
pub const WTS_SESSION_LOCK: usize = 0x7;
pub const WTS_SESSION_UNLOCK: usize = 0x8;

/// Last path component, accepting both `\` and `/`.
fn last_component(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or("")
}

/// Lowercase exe file name of a full path: `C:\Program Files\Code.exe` -> `code.exe`.
pub fn exe_file_name(path: &str) -> String {
    last_component(path.trim()).to_lowercase()
}

/// File name without its extension, original case: `...\Code.exe` -> `Code`.
pub fn exe_stem(path: &str) -> String {
    let name = last_component(path.trim());
    match name.rfind('.') {
        Some(i) if i > 0 => name[..i].to_string(),
        _ => name.to_string(),
    }
}

/// Milliseconds since the last input. `GetTickCount` wraps every 49.7 days, so subtract wrapping.
pub fn idle_millis(tick_now: u32, last_input_tick: u32) -> u32 {
    tick_now.wrapping_sub(last_input_tick)
}

pub fn idle_secs(tick_now: u32, last_input_tick: u32) -> u64 {
    u64::from(idle_millis(tick_now, last_input_tick) / 1000)
}

/// `QUERY_USER_NOTIFICATION_STATE`: BUSY (2), RUNNING_D3D_FULL_SCREEN (3), PRESENTATION_MODE (4).
pub fn notification_state_is_fullscreen(state: i32) -> bool {
    matches!(state, 2..=4)
}

/// Whether a foreground change should be reported: a new pid that is not our own process.
pub fn should_report_foreground(last_pid: u32, pid: u32, own_pid: u32) -> bool {
    pid != 0 && pid != last_pid && pid != own_pid
}

/// Turns Windows' suspend/resume broadcasts into one `WillSleep` and one `DidWake` per cycle
/// (a resume is announced twice, `RESUMEAUTOMATIC` and `RESUMESUSPEND`).
#[derive(Debug, Default)]
pub struct SleepTracker {
    asleep: bool,
}

impl SleepTracker {
    pub const fn new() -> SleepTracker {
        SleepTracker { asleep: false }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum SleepStep {
    WillSleep,
    DidWake,
}

impl SleepTracker {
    pub fn on_power_event(&mut self, pbt: usize) -> Option<SleepStep> {
        match pbt {
            PBT_APMSUSPEND if !self.asleep => {
                self.asleep = true;
                Some(SleepStep::WillSleep)
            }
            PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND if self.asleep => {
                self.asleep = false;
                Some(SleepStep::DidWake)
            }
            // A resume with no suspend seen (we started while asleep, or missed it): still a wake.
            PBT_APMRESUMEAUTOMATIC => Some(SleepStep::DidWake),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exe_names_from_paths() {
        assert_eq!(exe_file_name(r"C:\Program Files\Microsoft VS Code\Code.exe"), "code.exe");
        assert_eq!(exe_file_name("C:/x/WindowsTerminal.exe"), "windowsterminal.exe");
        assert_eq!(exe_file_name("notepad.exe"), "notepad.exe");
        assert_eq!(exe_file_name(""), "");
        assert_eq!(exe_stem(r"C:\Apps\Discord.exe"), "Discord");
        assert_eq!(exe_stem(r"C:\Apps\my.app.exe"), "my.app");
        assert_eq!(exe_stem(r"C:\Apps\noext"), "noext");
    }

    #[test]
    fn idle_is_wrap_safe() {
        assert_eq!(idle_millis(10_000, 4_000), 6_000);
        assert_eq!(idle_secs(10_999, 10_000), 0);
        // tick counter wrapped after the last input
        assert_eq!(idle_millis(5_000, u32::MAX - 4_999), 10_000);
        assert_eq!(idle_secs(5_000, u32::MAX - 4_999), 10);
        assert_eq!(idle_millis(7, 7), 0);
    }

    #[test]
    fn fullscreen_states() {
        // 1 NOT_PRESENT, 2 BUSY, 3 D3D_FULL_SCREEN, 4 PRESENTATION, 5 ACCEPTS, 6 QUIET_TIME, 7 APP
        for (s, want) in [(1, false), (2, true), (3, true), (4, true), (5, false), (6, false), (7, false), (0, false)] {
            assert_eq!(notification_state_is_fullscreen(s), want, "state {s}");
        }
    }

    #[test]
    fn foreground_filter() {
        assert!(should_report_foreground(0, 100, 7));
        assert!(!should_report_foreground(100, 100, 7), "same pid repeats");
        assert!(!should_report_foreground(1, 7, 7), "our own process");
        assert!(!should_report_foreground(1, 0, 7), "no process");
    }

    #[test]
    fn sleep_cycle_emits_once_each() {
        let mut t = SleepTracker::default();
        assert_eq!(t.on_power_event(PBT_APMSUSPEND), Some(SleepStep::WillSleep));
        assert_eq!(t.on_power_event(PBT_APMSUSPEND), None);
        assert_eq!(t.on_power_event(PBT_APMRESUMEAUTOMATIC), Some(SleepStep::DidWake));
        assert_eq!(t.on_power_event(PBT_APMRESUMESUSPEND), None);
        assert_eq!(t.on_power_event(0x0A), None, "unrelated power event");
        // user-initiated resume only (no automatic one) still wakes
        assert_eq!(t.on_power_event(PBT_APMSUSPEND), Some(SleepStep::WillSleep));
        assert_eq!(t.on_power_event(PBT_APMRESUMESUSPEND), Some(SleepStep::DidWake));
    }
}
