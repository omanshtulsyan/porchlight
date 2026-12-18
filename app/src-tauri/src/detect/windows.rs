//! Windows detection. One thread owns a hidden window and a message loop; the foreground app
//! comes from a WinEvent hook, lock from WTS session notifications, sleep/wake from
//! WM_POWERBROADCAST, the network from NotifyIpInterfaceChange. Idle and fullscreen are polled
//! by the caller. No permission prompts: window titles are never read (no `GetWindowText`).
//!
//! The window is a hidden top-level tool window, not message-only: message-only windows do not
//! receive broadcast messages (WM_POWERBROADCAST, WM_ENDSESSION).

use super::winutil::*;
use super::{DetectEvent, Platform};
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use tokio::sync::mpsc::UnboundedSender;
use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::NetworkManagement::IpHelper::{NotifyIpInterfaceChange, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE};
use windows::Win32::Networking::WinSock::AF_UNSPEC;
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::{WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::Shell::SHQueryUserNotificationState;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId,
    RegisterClassW, TranslateMessage, EVENT_SYSTEM_FOREGROUND, MSG, WINEVENT_OUTOFCONTEXT, WNDCLASSW, WS_EX_TOOLWINDOW,
    WS_POPUP,
};

const NETWORK_DEBOUNCE: std::time::Duration = std::time::Duration::from_secs(2);

static TX: OnceLock<UnboundedSender<DetectEvent>> = OnceLock::new();
static LAST_PID: AtomicU32 = AtomicU32::new(0);
static SLEEP: Mutex<SleepTracker> = Mutex::new(SleepTracker::new());
static NET_PENDING: AtomicBool = AtomicBool::new(false);
static DESCRIPTIONS: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);
static SESSION_END: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Registers what to do when Windows is logging off or shutting down (WM_ENDSESSION): it must
/// flush `bye` and return quickly, the process may be killed right after.
pub fn set_session_end_hook(f: impl Fn() + Send + Sync + 'static) {
    let _ = SESSION_END.set(Box::new(f));
}

fn send(ev: DetectEvent) {
    if let Some(tx) = TX.get() {
        let _ = tx.send(ev);
    }
}

pub struct WinPlatform;

impl WinPlatform {
    pub fn new() -> Self {
        WinPlatform
    }
}

impl Platform for WinPlatform {
    fn start(&self, tx: UnboundedSender<DetectEvent>) {
        if TX.set(tx).is_err() {
            return; // already started
        }
        if let Err(e) = std::thread::Builder::new().name("porchlight-detect".into()).spawn(run_thread) {
            eprintln!("[detect] could not start the detection thread: {e}");
        }
    }

    fn idle_seconds(&self) -> u64 {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        // SAFETY: `info` is a valid LASTINPUTINFO with cbSize set.
        if unsafe { GetLastInputInfo(&mut info) }.as_bool() {
            // SAFETY: plain call, no arguments.
            idle_secs(unsafe { GetTickCount() }, info.dwTime)
        } else {
            0
        }
    }

    fn is_fullscreen(&self, _pid: i32) -> bool {
        // SAFETY: plain call; the state is reported for the current user session.
        unsafe { SHQueryUserNotificationState() }.map(|s| notification_state_is_fullscreen(s.0)).unwrap_or(false)
    }
}

fn run_thread() {
    // SAFETY: standard window-class / window / hook setup on this thread, which then pumps messages.
    unsafe {
        let hinst = match GetModuleHandleW(None) {
            Ok(h) => h,
            Err(e) => return eprintln!("[detect] GetModuleHandle failed: {e}"),
        };
        let class = w!("PorchlightDetect");
        let wc = WNDCLASSW { lpfnWndProc: Some(wnd_proc), hInstance: hinst.into(), lpszClassName: class, ..Default::default() };
        RegisterClassW(&wc);
        let hwnd = match CreateWindowExW(WS_EX_TOOLWINDOW, class, w!("Porchlight"), WS_POPUP, 0, 0, 0, 0, None, None, Some(hinst.into()), None) {
            Ok(h) => h,
            Err(e) => return eprintln!("[detect] could not create the detection window: {e}"),
        };
        if let Err(e) = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) {
            eprintln!("[detect] lock notifications unavailable: {e}");
        }
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(foreground_proc), 0, 0, WINEVENT_OUTOFCONTEXT);

        let mut handle = windows::Win32::Foundation::HANDLE::default();
        let rc = NotifyIpInterfaceChange(AF_UNSPEC, Some(network_proc), None, false, &mut handle);
        if rc.0 != 0 {
            eprintln!("[detect] network notifications unavailable: {rc:?}");
        }

        report_foreground(GetForegroundWindow());

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_WTSSESSION_CHANGE => {
            match wp.0 {
                WTS_SESSION_LOCK => send(DetectEvent::ScreenLocked),
                WTS_SESSION_UNLOCK => send(DetectEvent::ScreenUnlocked),
                _ => {}
            }
            LRESULT(0)
        }
        WM_POWERBROADCAST => {
            let step = SLEEP.lock().unwrap_or_else(|e| e.into_inner()).on_power_event(wp.0);
            match step {
                Some(SleepStep::WillSleep) => send(DetectEvent::WillSleep),
                Some(SleepStep::DidWake) => send(DetectEvent::DidWake),
                None => {}
            }
            LRESULT(1) // TRUE: request granted
        }
        WM_QUERYENDSESSION => LRESULT(1), // never block logoff or shutdown
        WM_ENDSESSION => {
            if wp.0 != 0 {
                if let Some(f) = SESSION_END.get() {
                    f();
                }
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

unsafe extern "system" fn foreground_proc(_hook: HWINEVENTHOOK, _event: u32, hwnd: HWND, id_object: i32, _id_child: i32, _thread: u32, _time: u32) {
    if id_object == 0 {
        report_foreground(hwnd);
    }
}

unsafe extern "system" fn network_proc(_ctx: *const c_void, _row: *const MIB_IPINTERFACE_ROW, _kind: MIB_NOTIFICATION_TYPE) {
    // A network change arrives as a burst of notifications: send one event, 2 s after the first.
    if !NET_PENDING.swap(true, Ordering::SeqCst) {
        std::thread::spawn(|| {
            std::thread::sleep(NETWORK_DEBOUNCE);
            NET_PENDING.store(false, Ordering::SeqCst);
            send(DetectEvent::NetworkChanged);
        });
    }
}

fn report_foreground(hwnd: HWND) {
    if hwnd.0.is_null() {
        return;
    }
    let mut pid = 0u32;
    // SAFETY: `pid` is a valid out-pointer.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    // SAFETY: plain call.
    let own = unsafe { GetCurrentProcessId() };
    if !should_report_foreground(LAST_PID.load(Ordering::SeqCst), pid, own) {
        return;
    }
    let Some(path) = process_path(pid) else { return };
    LAST_PID.store(pid, Ordering::SeqCst);
    let id = exe_file_name(&path);
    let name = description_of(&path).unwrap_or_else(|| exe_stem(&path));
    send(DetectEvent::AppChanged { id, name, pid: pid as i32 });
}

/// Full image path of a process, or `None` (protected or gone).
fn process_path(pid: u32) -> Option<String> {
    // SAFETY: the handle is closed below; the buffer length is passed in/out as documented.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let res = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        res.ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// The exe's `FileDescription` (first translation), cached per path.
fn description_of(path: &str) -> Option<String> {
    let mut cache = DESCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
    let map = cache.get_or_insert_with(HashMap::new);
    if let Some(hit) = map.get(path) {
        return hit.clone();
    }
    let found = read_file_description(path);
    map.insert(path.to_string(), found.clone());
    found
}

fn read_file_description(path: &str) -> Option<String> {
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let file = PCWSTR(wide.as_ptr());
    // SAFETY: all pointers come from live local buffers; sizes are those the API reported.
    unsafe {
        let size = GetFileVersionInfoSizeW(file, None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(file, None, size, data.as_mut_ptr() as *mut c_void).ok()?;

        let mut p: *mut c_void = std::ptr::null_mut();
        let mut len = 0u32;
        if !VerQueryValueW(data.as_ptr() as *const c_void, w!("\\VarFileInfo\\Translation"), &mut p, &mut len).as_bool() || len < 4 {
            return None;
        }
        let t = p as *const u16;
        let (lang, codepage) = (*t, *t.add(1));
        let sub: Vec<u16> = format!("\\StringFileInfo\\{lang:04x}{codepage:04x}\\FileDescription").encode_utf16().chain(std::iter::once(0)).collect();
        if !VerQueryValueW(data.as_ptr() as *const c_void, PCWSTR(sub.as_ptr()), &mut p, &mut len).as_bool() || len == 0 || p.is_null() {
            return None;
        }
        let text = std::slice::from_raw_parts(p as *const u16, len as usize);
        let s = String::from_utf16_lossy(text);
        let s = s.trim_end_matches('\0').trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
}
