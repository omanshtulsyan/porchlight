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
use windows::core::{w, BOOL, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::NetworkManagement::IpHelper::{GetBestInterfaceEx, NotifyIpInterfaceChange, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE};
use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, IN6_ADDR, IN6_ADDR_0, IN_ADDR, IN_ADDR_0, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6};
use windows::Win32::System::Power::RegisterPowerSettingNotification;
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
    CreateWindowExW, DefWindowProcW, DispatchMessageW, EnumChildWindows, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId,
    RegisterClassW, TranslateMessage, DEVICE_NOTIFY_WINDOW_HANDLE, EVENT_SYSTEM_FOREGROUND, MSG, WINEVENT_OUTOFCONTEXT, WNDCLASSW, WS_EX_TOOLWINDOW,
    WS_POPUP,
};

const NETWORK_DEBOUNCE: std::time::Duration = std::time::Duration::from_secs(2);

static TX: OnceLock<UnboundedSender<DetectEvent>> = OnceLock::new();
static LAST_PID: AtomicU32 = AtomicU32::new(0);
static SLEEP: Mutex<SleepTracker> = Mutex::new(SleepTracker::new());
static NET_PENDING: AtomicBool = AtomicBool::new(false);
/// The default-route interface (`None` = offline) the last time the network was checked.
static NET_ROUTE: Mutex<Option<Option<u32>>> = Mutex::new(None);
/// `GUID_CONSOLE_DISPLAY_STATE`: display off / on / dimmed, delivered as WM_POWERBROADCAST.
const GUID_CONSOLE_DISPLAY_STATE: GUID = GUID::from_u128(0x6fe69556_704a_47a0_8f24_c28d936fda47);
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
        if RegisterClassW(&wc) == 0 {
            eprintln!("[detect] RegisterClassW failed: {}", std::io::Error::last_os_error());
        }
        let hwnd = match CreateWindowExW(WS_EX_TOOLWINDOW, class, w!("Porchlight"), WS_POPUP, 0, 0, 0, 0, None, None, Some(hinst.into()), None) {
            Ok(h) => h,
            Err(e) => return eprintln!("[detect] could not create the detection window: {e}"),
        };
        if let Err(e) = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) {
            eprintln!("[detect] lock notifications unavailable: {e}");
        }
        if let Err(e) = RegisterPowerSettingNotification(HANDLE(hwnd.0), &GUID_CONSOLE_DISPLAY_STATE, DEVICE_NOTIFY_WINDOW_HANDLE) {
            eprintln!("[detect] display-state notifications unavailable (Modern Standby sleep may be missed): {e}");
        }
        let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(foreground_proc), 0, 0, WINEVENT_OUTOFCONTEXT);
        if hook.0.is_null() {
            eprintln!("[detect] SetWinEventHook failed: {}", std::io::Error::last_os_error());
        }

        *NET_ROUTE.lock().unwrap_or_else(|e| e.into_inner()) = Some(default_route_interface());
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
            let step = if wp.0 == PBT_POWERSETTINGCHANGE {
                match display_state(lp) {
                    Some(state) => SLEEP.lock().unwrap_or_else(|e| e.into_inner()).on_display_state(state),
                    None => None,
                }
            } else {
                SLEEP.lock().unwrap_or_else(|e| e.into_inner()).on_power_event(wp.0)
            };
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

/// The display state byte of a `POWERBROADCAST_SETTING` (GUID, u32 length, data), if it is ours.
unsafe fn display_state(lp: LPARAM) -> Option<u8> {
    let p = lp.0 as *const u8;
    if p.is_null() {
        return None;
    }
    // SAFETY: for PBT_POWERSETTINGCHANGE, lParam points to a POWERBROADCAST_SETTING:
    // a 16-byte GUID, a u32 data length, then the data.
    if *(p as *const GUID) != GUID_CONSOLE_DISPLAY_STATE || *(p.add(16) as *const u32) < 1 {
        return None;
    }
    Some(*p.add(20))
}

unsafe extern "system" fn foreground_proc(_hook: HWINEVENTHOOK, _event: u32, hwnd: HWND, id_object: i32, _id_child: i32, _thread: u32, _time: u32) {
    if id_object == 0 {
        report_foreground(hwnd);
    }
}

unsafe extern "system" fn network_proc(_ctx: *const c_void, _row: *const MIB_IPINTERFACE_ROW, kind: MIB_NOTIFICATION_TYPE) {
    // Property refreshes (vEthernet, VPN adapters, IPv6) are not a network change.
    if !notification_may_change_route(kind.0) {
        return;
    }
    // A change arrives as a burst of notifications: look once, 2 s after the first, and only
    // report it when the default-route interface (or connectivity) really differs.
    if !NET_PENDING.swap(true, Ordering::SeqCst) {
        std::thread::spawn(|| {
            std::thread::sleep(NETWORK_DEBOUNCE);
            NET_PENDING.store(false, Ordering::SeqCst);
            let now = default_route_interface();
            let prev = NET_ROUTE.lock().unwrap_or_else(|e| e.into_inner()).replace(now);
            if matches!(prev, Some(p) if route_changed(p, now)) {
                send(DetectEvent::NetworkChanged);
            }
        });
    }
}

/// Index of the interface Windows would use to reach the public internet; `None` when there is
/// no route. Asks for 1.1.1.1 (IPv4) and falls back to Cloudflare's IPv6 address.
fn default_route_interface() -> Option<u32> {
    let v4 = SOCKADDR_IN { sin_family: AF_INET, sin_addr: IN_ADDR { S_un: IN_ADDR_0 { S_addr: u32::from_ne_bytes([1, 1, 1, 1]) } }, ..Default::default() };
    let v6 = SOCKADDR_IN6 {
        sin6_family: AF_INET6,
        sin6_addr: IN6_ADDR { u: IN6_ADDR_0 { Byte: [0x26, 0x06, 0x47, 0x00, 0x47, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11] } },
        ..Default::default()
    };
    let mut index = 0u32;
    // SAFETY: the addresses are valid for the call; `index` is a valid out-pointer.
    unsafe {
        if GetBestInterfaceEx(&v4 as *const SOCKADDR_IN as *const SOCKADDR, &mut index) == 0 {
            return Some(index);
        }
        if GetBestInterfaceEx(&v6 as *const SOCKADDR_IN6 as *const SOCKADDR, &mut index) == 0 {
            return Some(index);
        }
    }
    None
}

unsafe extern "system" fn collect_child_pid(child: HWND, lp: LPARAM) -> BOOL {
    // SAFETY: `lp` is the `&mut Vec<u32>` passed by `child_app_pid`, alive for the enumeration.
    let pids = &mut *(lp.0 as *mut Vec<u32>);
    let mut pid = 0u32;
    GetWindowThreadProcessId(child, Some(&mut pid));
    pids.push(pid);
    BOOL(1)
}

/// The process behind a UWP frame window: the first child window owned by another process.
fn child_app_pid(hwnd: HWND, host: u32) -> Option<u32> {
    let mut pids: Vec<u32> = Vec::new();
    // SAFETY: the callback only touches the Vec behind the pointer, which outlives the call.
    unsafe {
        let _ = EnumChildWindows(Some(hwnd), Some(collect_child_pid), LPARAM(&mut pids as *mut Vec<u32> as isize));
    }
    first_other_pid(host, &pids)
}

fn report_foreground(hwnd: HWND) {
    if hwnd.0.is_null() {
        return;
    }
    let mut pid = 0u32;
    // SAFETY: `pid` is a valid out-pointer.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let mut path = process_path(pid);
    if path.as_deref().is_some_and(|p| is_frame_host(&exe_file_name(p))) {
        // A UWP app: its real process is a child window's. No child yet: keep the previous app.
        let Some(real) = child_app_pid(hwnd, pid) else { return };
        pid = real;
        path = process_path(real);
    }
    if path.as_deref().is_some_and(|p| is_skipped_host(&exe_file_name(p))) {
        return; // lock screen, Start, Search...: the previous app stays
    }
    // SAFETY: plain call.
    let own = unsafe { GetCurrentProcessId() };
    if !should_report_foreground(LAST_PID.load(Ordering::SeqCst), pid, own) {
        return;
    }
    LAST_PID.store(pid, Ordering::SeqCst);
    match path {
        Some(path) => {
            let id = exe_file_name(&path);
            let name = description_of(&path).unwrap_or_else(|| exe_stem(&path));
            send(DetectEvent::AppChanged { id, name, pid: pid as i32 });
        }
        // Protected / anti-cheat process: never leave the previous app showing.
        None => send(DetectEvent::AppChanged { id: UNKNOWN_APP_ID.into(), name: UNKNOWN_APP_NAME.into(), pid: pid as i32 }),
    }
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
