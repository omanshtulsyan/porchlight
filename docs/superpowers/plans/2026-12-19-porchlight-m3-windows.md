# Porchlight M3 (Windows) Implementation Plan

**Goal:** the same app on Windows 10/11 x64: system-tray presence, detection with no permission prompts, a per-user NSIS installer built in GitHub Actions, and macOS release builds from the same workflow.

**Spec:** `docs/superpowers/specs/2026-12-18-porchlight-design.md` §5.2 (Windows tray), §6.2 Windows, §6.10 (Credential Manager), §7 (release workflow). The M1 plan's Global Constraints still bind (privacy: no window titles, no keystrokes, no screenshots; presence never stored; event-driven, idle sampled every 10 s).

**How it is built:** this Mac cannot compile or run Windows code reliably, so CI is the compiler and test runner for Windows. Work happens on branch `m3-windows`, pushed to `origin` (the user's private repo). Never push to `main`; never merge.

## Task W0: CI and release workflows (first, so Windows code has a compiler)

- `.github/workflows/ci.yml` on push and pull_request:
  - job `server` (ubuntu-latest): `cd server && npm ci && npm test`;
  - job `app` matrix `macos-latest`, `windows-latest`: Node 22+, stable Rust, `cd app && npm ci && npm run build` (UI), `mkdir -p app/dist` if needed, `cd app/src-tauri && cargo test` and `cargo clippy --all-targets -- -D warnings`; cache cargo.
- `.github/workflows/release.yml` on tag `v*` and `workflow_dispatch`:
  - macOS: `rustup target add x86_64-apple-darwin`, `npm run tauri build -- --target universal-apple-darwin --bundles app,dmg`;
  - Windows: `npm run tauri build -- --bundles nsis`;
  - both with env `PORCHLIGHT_DEFAULT_SERVER: https://porchlight.omanshtulsyan15.workers.dev`;
  - upload the `.dmg` and the NSIS `*-setup.exe` to a **draft** GitHub release for the tag (`softprops/action-gh-release` or `gh release`), never publish automatically.
- `tauri.conf.json`: `bundle.targets` stays usable on both OSes; `bundle.windows.nsis.installMode = "currentUser"`; `bundle.windows.webviewInstallMode = { "type": "downloadBootstrapper" }`.
- Verify: push the branch, `gh run watch` until CI is green on macOS (Windows may fail until W1 — record the failure).

## Task W1: Windows detection — `app/src-tauri/src/detect/windows.rs`

Implements the existing `Platform` trait (`detect/mod.rs`), selected with `#[cfg(target_os = "windows")]`; `other.rs` stays for remaining targets.
- One dedicated thread owns a message-only window and a `GetMessageW` loop. `start()` spawns it (it does not need the caller's thread) and immediately emits `AppChanged` for the current foreground app.
- **Foreground app:** `SetWinEventHook(EVENT_SYSTEM_FOREGROUND, …, WINEVENT_OUTOFCONTEXT)` → `GetWindowThreadProcessId` → `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` → `QueryFullProcessImageNameW`. `id` = lowercase exe file name (e.g. `code.exe`); `name` = the exe's `FileDescription` (`GetFileVersionInfoW` / `VerQueryValueW`, first translation), falling back to the exe stem. Never call `GetWindowText`. Skip events whose process is our own and repeat events for the same pid.
- **Idle:** `GetLastInputInfo` vs `GetTickCount` (wrap-safe), seconds.
- **Fullscreen:** `SHQueryUserNotificationState`; `QUNS_BUSY`, `QUNS_RUNNING_D3D_FULL_SCREEN`, `QUNS_PRESENTATION_MODE` → true (pid argument unused on Windows).
- **Lock:** `WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)`; `WM_WTSSESSION_CHANGE` with `WTS_SESSION_LOCK` / `WTS_SESSION_UNLOCK` → `ScreenLocked` / `ScreenUnlocked`.
- **Sleep/wake:** `WM_POWERBROADCAST` `PBT_APMSUSPEND` → `WillSleep`; `PBT_APMRESUMEAUTOMATIC` (dedupe with `PBT_APMRESUMESUSPEND`) → `DidWake`.
- **Network change:** `NotifyIpInterfaceChange` → `NetworkChanged` (debounce 2 s).
- Pure helpers get unit tests that run on every OS: exe file name / stem from a full path, wrap-safe idle maths, notification-state → bool mapping.
- `names.json`: make sure common Windows exes map (Code.exe → VS Code, chrome.exe → Google Chrome, msedge.exe → Microsoft Edge, Discord.exe, Spotify.exe, steam.exe, aces.exe → War Thunder, Photoshop.exe → Photoshop, explorer.exe → File Explorer, WindowsTerminal.exe → Terminal); never-idle includes vlc.exe and similar.
- Dependency: `windows` crate under `[target.'cfg(windows)'.dependencies]` with only the features used.

## Task W2: Windows platform specifics

- **Session token in Credential Manager** (spec §6.10): `keyring` crate (Windows native backend) under `cfg(windows)`, service `porchlight`, user `<server host>/<username>`; `session.json` keeps the non-secret fields. Sign-out deletes the credential. macOS keeps its 0600 file unchanged. Unit-test the key format on all OSes.
- **Tray (spec §5.2, §5.2 note):** coloured icons online / idle / offline (32×32 PNG, added under `icons/`), tooltip `Porchlight — N friends online` (`Porchlight — offline` when disconnected), menu on left and right click, the same ●◐○ glyph items as macOS. No Dock/LSUIElement logic on Windows.
- **Window and lifecycle:** dashboard window works on Windows (`window.rs` non-mac branch), closing it leaves the tray app running, Quit and Windows logoff/shutdown send `bye` (handle `WM_QUERYENDSESSION`/`WM_ENDSESSION` via the W1 message window or Tauri's exit events). Autostart (tauri-plugin-autostart) and single-instance work per-user.
- Verify in CI: `cargo test` and `clippy -D warnings` green on `windows-latest`; `release.yml` via `workflow_dispatch` on the branch produces a `*-setup.exe` (draft release named for the branch run, or an uploaded artifact).

## Hand-off: checks a person runs on Windows 10/11

1. Install the setup.exe without admin rights (SmartScreen: More info → Run anyway). Tray icon appears; no taskbar button.
2. Sign up / sign in. Switch between Chrome, VS Code, Explorer: a friend sees the app within about 5 s.
3. Lock (Win+L): friend sees idle within about 1 s. Unlock: active again.
4. Sleep and wake: offline at once, online after wake.
   Also close the lid on a Modern Standby laptop (no classic suspend broadcast): friend sees offline, and online again on lid open.
5. Fullscreen video / a game: stays active past the idle threshold. Leave the PC untouched with nothing fullscreen: idle.
6. Quit from the tray and sign out of Windows: friend sees offline at once.
7. Start at login on, reboot: app starts in the tray.
8. No Windows permission or firewall prompt beyond SmartScreen. Task Manager memory with no window open (report the number).
