//! Debug tool: prints detection events, plus idle and fullscreen every 5 s, for 60 s.

#[cfg(target_os = "macos")]
fn main() {
    use porchlight_lib::detect::{platform, DetectEvent};
    use std::time::Duration;

    let p = platform();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    p.start(tx);

    // Print every event as it arrives, and remember the frontmost pid for the fullscreen check.
    let front_pid = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
    let front = front_pid.clone();
    std::thread::spawn(move || {
        while let Some(ev) = rx.blocking_recv() {
            println!("{ev:?}");
            if let DetectEvent::AppChanged { pid, .. } = ev {
                front.store(pid, std::sync::atomic::Ordering::Relaxed);
            }
        }
    });

    let p2 = p.clone();
    std::thread::spawn(move || {
        for _ in 0..=12 {
            let pid = front_pid.load(std::sync::atomic::Ordering::Relaxed);
            println!("idle={}s fullscreen={}", p2.idle_seconds(), p2.is_fullscreen(pid));
            std::thread::sleep(Duration::from_secs(5));
        }
        std::process::exit(0);
    });

    // SAFETY: runs the main thread's run loop so notifications are delivered.
    unsafe { core_foundation_run() };
}

#[cfg(target_os = "macos")]
unsafe fn core_foundation_run() {
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRunLoopRun();
    }
    CFRunLoopRun();
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("probe is macOS only");
}
