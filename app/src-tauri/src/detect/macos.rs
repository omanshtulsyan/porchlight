//! macOS detection. Event-driven via NSWorkspace and distributed notifications; idle and
//! fullscreen are polled by the caller. Needs no Screen Recording, Accessibility or Input
//! Monitoring permission: window titles (`kCGWindowName`) are never read.

use super::{covers_display, DetectEvent, Platform, Rect};
use block2::{Block, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{
    NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
    NSWorkspaceDidActivateApplicationNotification, NSWorkspaceDidWakeNotification,
    NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{
    NSArray, NSDistributedNotificationCenter, NSDictionary, NSNotification, NSNotificationCenter,
    NSNumber, NSString,
};
use std::ffi::{c_char, c_void};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::mpsc::UnboundedSender;

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

const HID_SYSTEM_STATE: i32 = 1; // kCGEventSourceStateHIDSystemState
const ANY_INPUT_EVENT: u32 = 0xFFFF_FFFF; // kCGAnyInputEventType
const WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1 << 0; // kCGWindowListOptionOnScreenOnly
const WINDOW_LIST_EXCLUDE_DESKTOP: u32 = 1 << 4; // kCGWindowListExcludeDesktopElements
const MAX_DISPLAYS: u32 = 16;
const MAIN_MENU_WINDOW_LEVEL: f64 = 24.0; // kCGMainMenuWindowLevel

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *const NSArray<NSDictionary<NSString, AnyObject>>;
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

#[link(name = "Network", kind = "framework")]
extern "C" {
    fn nw_path_monitor_create() -> *mut c_void;
    fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *mut c_void);
    fn nw_path_monitor_set_update_handler(monitor: *mut c_void, handler: &Block<dyn Fn(*mut c_void)>);
    fn nw_path_monitor_start(monitor: *mut c_void);
}

extern "C" {
    fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut c_void;
}

/// Reports every change of the network path (Wi-Fi switch, VPN, cable). Needs no permission.
/// The monitor lives for the whole process, so it is never released.
fn watch_network(tx: UnboundedSender<DetectEvent>) {
    let first = AtomicBool::new(true);
    let handler = RcBlock::new(move |_path: *mut c_void| {
        // The monitor reports the current path once as soon as it starts: that is no change.
        if !first.swap(false, Ordering::SeqCst) {
            let _ = tx.send(DetectEvent::NetworkChanged);
        }
    });
    // SAFETY: plain C calls with a valid serial queue and a 'static block; the monitor is leaked on purpose.
    unsafe {
        let monitor = nw_path_monitor_create();
        if monitor.is_null() {
            return;
        }
        let queue = dispatch_queue_create(c"porchlight.network".as_ptr(), std::ptr::null());
        nw_path_monitor_set_queue(monitor, queue);
        nw_path_monitor_set_update_handler(monitor, &handler);
        nw_path_monitor_start(monitor);
    }
    std::mem::forget(handler);
}

pub struct MacPlatform;

impl MacPlatform {
    pub fn new() -> Self {
        MacPlatform
    }
}

fn app_event(app: &NSRunningApplication) -> DetectEvent {
    DetectEvent::AppChanged {
        id: app.bundleIdentifier().map(|s| s.to_string()).unwrap_or_default(),
        name: app.localizedName().map(|s| s.to_string()).unwrap_or_default(),
        pid: app.processIdentifier(),
    }
}

/// Registers a notification observer for the life of the process (the token is leaked on purpose).
fn observe(
    center: &NSNotificationCenter,
    name: &NSString,
    tx: UnboundedSender<DetectEvent>,
    map: impl Fn(&NSNotification) -> Option<DetectEvent> + 'static,
) {
    let block = RcBlock::new(move |note: NonNull<NSNotification>| {
        // SAFETY: the notification centre passes a valid notification for the block's duration.
        if let Some(ev) = map(unsafe { note.as_ref() }) {
            let _ = tx.send(ev);
        }
    });
    // SAFETY: the block is `'static` and only touches Send data.
    let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block) };
    std::mem::forget(token);
}

fn display_rects() -> Vec<Rect> {
    let mut ids = [0u32; MAX_DISPLAYS as usize];
    let mut count = 0u32;
    // SAFETY: buffers are sized per `MAX_DISPLAYS`.
    let err = unsafe { CGGetActiveDisplayList(MAX_DISPLAYS, ids.as_mut_ptr(), &mut count) };
    if err != 0 {
        return vec![];
    }
    ids[..count as usize]
        .iter()
        .map(|&id| {
            // SAFETY: id came from CGGetActiveDisplayList.
            let r = unsafe { CGDisplayBounds(id) };
            Rect { x: r.origin.x, y: r.origin.y, w: r.size.width, h: r.size.height }
        })
        .collect()
}

fn number(dict: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<f64> {
    let v = dict.objectForKey(&NSString::from_str(key))?;
    let n = v.downcast_ref::<NSNumber>()?;
    Some(n.as_f64())
}

fn window_rects(pid: i32) -> Vec<Rect> {
    // SAFETY: returns a +1 retained CFArray (toll-free bridged to NSArray) or null.
    let raw = unsafe { CGWindowListCopyWindowInfo(WINDOW_LIST_ON_SCREEN_ONLY | WINDOW_LIST_EXCLUDE_DESKTOP, 0) };
    if raw.is_null() {
        return vec![];
    }
    // SAFETY: non-null, owned (+1) per the "Copy" rule.
    let list: Retained<NSArray<NSDictionary<NSString, AnyObject>>> =
        unsafe { Retained::from_raw(raw as *mut _) }.expect("non-null");
    let mut out = Vec::new();
    for w in list.iter() {
        if number(&w, "kCGWindowOwnerPID") != Some(f64::from(pid)) || number(&w, "kCGWindowLayer") != Some(0.0) {
            continue;
        }
        let Some(b) = w.objectForKey(&NSString::from_str("kCGWindowBounds")) else { continue };
        let Some(b) = b.downcast_ref::<NSDictionary>() else { continue };
        // SAFETY: CGWindowBounds is a string-keyed dictionary of numbers.
        let b: &NSDictionary<NSString, AnyObject> = unsafe { &*(b as *const NSDictionary as *const _) };
        if let (Some(x), Some(y), Some(w), Some(h)) =
            (number(b, "X"), number(b, "Y"), number(b, "Width"), number(b, "Height"))
        {
            out.push(Rect { x, y, w, h });
        }
    }
    out
}

/// Bounds of the menu-bar windows on screen. Only geometry and layer are read, never a title.
fn menubar_rects() -> Vec<Rect> {
    // SAFETY: returns a +1 retained CFArray (toll-free bridged to NSArray) or null.
    let raw = unsafe { CGWindowListCopyWindowInfo(WINDOW_LIST_ON_SCREEN_ONLY | WINDOW_LIST_EXCLUDE_DESKTOP, 0) };
    if raw.is_null() {
        return vec![];
    }
    // SAFETY: non-null, owned (+1) per the "Copy" rule.
    let list: Retained<NSArray<NSDictionary<NSString, AnyObject>>> =
        unsafe { Retained::from_raw(raw as *mut _) }.expect("non-null");
    let mut out = Vec::new();
    for w in list.iter() {
        if number(&w, "kCGWindowLayer") != Some(MAIN_MENU_WINDOW_LEVEL) {
            continue;
        }
        let Some(b) = w.objectForKey(&NSString::from_str("kCGWindowBounds")) else { continue };
        let Some(b) = b.downcast_ref::<NSDictionary>() else { continue };
        // SAFETY: CGWindowBounds is a string-keyed dictionary of numbers.
        let b: &NSDictionary<NSString, AnyObject> = unsafe { &*(b as *const NSDictionary as *const _) };
        if let (Some(x), Some(y), Some(w), Some(h)) =
            (number(b, "X"), number(b, "Y"), number(b, "Width"), number(b, "Height"))
        {
            out.push(Rect { x, y, w, h });
        }
    }
    out
}

impl Platform for MacPlatform {
    fn start(&self, tx: UnboundedSender<DetectEvent>) {
        let workspace = NSWorkspace::sharedWorkspace();
        if let Some(app) = workspace.frontmostApplication() {
            let _ = tx.send(app_event(&app));
        }

        let center = workspace.notificationCenter();
        // SAFETY: these are valid, immutable notification-name constants.
        let (activate, sleep, wake) = unsafe {
            (
                NSWorkspaceDidActivateApplicationNotification,
                NSWorkspaceWillSleepNotification,
                NSWorkspaceDidWakeNotification,
            )
        };
        observe(&center, activate, tx.clone(), |note| {
            let info = note.userInfo()?;
            // SAFETY: valid constant key.
            let key = unsafe { NSWorkspaceApplicationKey };
            let obj = info.objectForKey(key)?;
            let app = obj.downcast_ref::<NSRunningApplication>()?;
            Some(app_event(app))
        });
        observe(&center, sleep, tx.clone(), |_| Some(DetectEvent::WillSleep));
        observe(&center, wake, tx.clone(), |_| Some(DetectEvent::DidWake));

        let dist = NSDistributedNotificationCenter::defaultCenter();
        observe(&dist, &NSString::from_str("com.apple.screenIsLocked"), tx.clone(), |_| {
            Some(DetectEvent::ScreenLocked)
        });
        observe(&dist, &NSString::from_str("com.apple.screenIsUnlocked"), tx.clone(), |_| {
            Some(DetectEvent::ScreenUnlocked)
        });
        watch_network(tx);
    }

    fn idle_seconds(&self) -> u64 {
        // SAFETY: plain C call with constant arguments.
        let s = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
        if s.is_finite() && s > 0.0 {
            s as u64
        } else {
            0
        }
    }

    fn is_fullscreen(&self, pid: i32) -> bool {
        covers_display(&window_rects(pid), &display_rects(), &menubar_rects())
    }
}
