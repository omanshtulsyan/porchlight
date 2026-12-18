# Porchlight M3 (Windows): build report

Branch `m3-windows`. Windows code was compiled, linted and unit-tested only in GitHub Actions; nothing here has run on a real Windows machine.

## What was built

**W0 CI and release**
- `.github/workflows/ci.yml`: `server` (ubuntu) and `app` (macos-latest, windows-latest): UI build, `cargo test`, `cargo clippy --all-targets -D warnings`, cargo cache.
- `.github/workflows/release.yml`: macOS universal `app,dmg` build, Windows `nsis` build, both with `PORCHLIGHT_DEFAULT_SERVER`. Installers are uploaded as workflow artifacts; a **draft** release is created only for `v*` tags.
- `tauri.conf.json`: `bundle.windows.nsis.installMode = currentUser`, `webviewInstallMode = downloadBootstrapper`.

**W1 detection** (`app/src-tauri/src/detect/windows.rs`, pure helpers in `winutil.rs`, tested on every OS)
- One thread, hidden window, `GetMessageW` loop. `SetWinEventHook(EVENT_SYSTEM_FOREGROUND, OUTOFCONTEXT)` -> pid -> `QueryFullProcessImageNameW`; id = lowercase exe name, name = `FileDescription` (cached per path), fallback exe stem. No `GetWindowText`. Own process and repeated pids skipped. Initial `AppChanged` emitted on start.
- Idle: `GetLastInputInfo` vs `GetTickCount`, wrap-safe. Fullscreen: `SHQueryUserNotificationState` (BUSY, D3D fullscreen, presentation).
- Lock/unlock: `WTSRegisterSessionNotification`. Sleep/wake: `WM_POWERBROADCAST`, one `WillSleep` and one `DidWake` per cycle (resume dedupe). Network: `NotifyIpInterfaceChange`, one `NetworkChanged` 2 s after the first of a burst.
- `names.json`: exe keys are lowercase, lookup of `.exe` ids is case-insensitive; added msedge, explorer, windowsterminal, vlc; chrome.exe is "Google Chrome" as the plan says (macOS still "Chrome").

**W2 platform specifics**
- Session token in Credential Manager (`keyring` 3, `windows-native`), service `porchlight`, user `<server host>/<username>`. `session.json` keeps the non-secret fields (token empty). Sign-out deletes the credential. A token already in the file (older build) is still accepted. macOS path unchanged (0600 file). Vault abstraction is unit-tested with an in-memory fake on all OSes, plus the key format.
- Tray: coloured 32x32 icons `tray-{online,invisible,paused}-win.png`, tooltip "Porchlight — N friends online" / "— offline" / "— not signed in" / "— update required" (pure `tray_model::tooltip`, tested), menu on left and right click, same glyph items. macOS tray code path untouched.
- Dashboard window: the non-mac branch of `window.rs` already worked as is; closing keeps the tray app alive via the existing exit-request logic. Quit sends `bye` through the core. Logoff/shutdown: `WM_ENDSESSION` calls a hook registered in `lib.rs` that flushes `bye` (waits up to 1.5 s). Autostart and single-instance plugins unchanged (per-user on Windows).

## Rulings
- **Hidden top-level window, not message-only.** Message-only windows do not receive broadcast messages (`WM_POWERBROADCAST`, `WM_ENDSESSION`), which sleep/wake and logoff need. The window is `WS_POPUP` + `WS_EX_TOOLWINDOW`, never shown, no taskbar button.
- **Tray variants follow spec §5.2** (online / invisible / paused), not the plan's "online / idle / offline": the model has no idle/offline icon and the spec is binding.
- **`workflow_dispatch` cannot be triggered** on a workflow that is not on the default branch (GitHub 404). To build before merge, `release.yml` also runs on pushes to `m3-windows` (marked temporary in the file; remove with the merge). `workflow_dispatch` stays for after the merge. Branch/manual runs upload artifacts; only tag runs create the draft release.
- Detect module file is `windows.rs` but declared `#[path] mod win;` so the name does not clash with the `windows` crate.
- Logoff hook only flushes `bye`; it does not stop the app (the OS is ending the process).

## CI runs
- W0 (`50378954082`): macOS and server green; Windows green too (W0 had no Windows-only code yet).
- W1 (`50379436902`): Windows failed to compile (missing `windows` crate features `Win32_NetworkManagement_Ndis`, `Win32_Graphics_Gdi`); macOS and server green.
- W1+W2 (`50380618764`): all three jobs green, including `cargo test` and clippy `-D warnings` on windows-latest.
- Release build on branch (`50381862613`, https://github.com/omanshtulsyan/porchlight/actions/runs/50381862613): macos and windows jobs green; artifacts `porchlight-windows` (NSIS `*-setup.exe`, 3.4 MB) and `porchlight-macos` (dmg, 9.9 MB).
- Final CI (`50381862942`): all green after one re-run. The first `server` attempt failed on `test/ws.test.ts:129` (an ordering assertion, app "Figma" vs "VS Code"); it passed on re-run and the server code is untouched by this branch, so it looks like a pre-existing flaky test. Worth fixing separately.

## Only a person on Windows 10/11 can verify
The hand-off list in the plan: install without admin (SmartScreen), tray icon and no taskbar button, sign in, app switching shows within ~5 s, Win+L idle within ~1 s, sleep/wake (including lid close on a Modern Standby laptop), fullscreen video/game stays active, Quit and Windows logoff show offline at once (WM_ENDSESSION path is the least certain), start at login, no firewall prompt, Task Manager memory with no window open. Also: the installer launches WebView2 bootstrap on a machine without it, the Credential Manager entry `porchlight` appears and disappears on sign-out, the coloured icons look right on light and dark taskbars, and the tooltip text appears on hover.

## Review fixes
Tests below are pure-logic unit tests that run on every OS (macOS locally, plus windows-latest in CI); the Win32 calls themselves compile and lint in CI only.
1. **UWP / shell hosts** (`windows.rs`, `winutil.rs`): `applicationframehost.exe` resolves the real app from the first child window owned by another process (`EnumChildWindows`); no child yet keeps the previous app. Skip-list `lockapp, logonui, searchhost, searchapp, startmenuexperiencehost, shellexperiencehost` keeps the previous app. Tests: `skip_list_and_frame_host`, `frame_host_child_pid`.
2. **Network** : `MibParameterNotification` is ignored; after the 2 s debounce `NetworkChanged` is sent only if the default-route interface (`GetBestInterfaceEx` to 1.1.1.1, IPv6 fallback) or connectivity differs from the last snapshot. Test: `network_change_decisions`. Limit: a drop and recovery to the same interface inside one 2 s window is not reported (the WebSocket's own ping catches a dead socket).
3. **`clear_with`**: the file is always removed, then the credential error is returned. Test: `clear_removes_the_file_even_when_the_vault_delete_fails`.
4. **Token migration**: a token found in `session.json` is moved to the vault and the file rewritten without it (failure is logged and the session still works); vault read errors are logged with `eprintln!`. Tests: `legacy_file_token_is_migrated_into_the_vault`, `failed_migration_keeps_the_file_token_and_the_session`, `vault_read_error_is_signed_out_not_a_panic`.
5. **WM_ENDSESSION / CLOSEAPP**: after the flush ack the hook in `lib.rs` calls `handle.exit(0)`, so a Restart Manager close ends the process. CI evidence only (compile); needs the Windows hand-off check.
6. **Modern Standby**: `RegisterPowerSettingNotification(GUID_CONSOLE_DISPLAY_STATE)`; display off = `WillSleep`, display on = `DidWake`, deduped with the PBT broadcasts through one flag. Test: `display_off_and_suspend_dedupe`. "Lid close on a Modern Standby laptop" added to the hand-off checklist (plan item 4 and the list above).
7. **Protected foreground process**: when `OpenProcess` fails the pid is stored and the app is reported as `unknown.exe` / "Unknown app" instead of leaving the stale app.
8. **`RegisterClassW` / `SetWinEventHook`** results are checked and logged with `eprintln!`; `RegisterPowerSettingNotification` failure too.
9. **Workflows**: `permissions: contents: read` at the top of `ci.yml` and `release.yml`; `contents: write` only on `draft-release`. All third-party actions are pinned by commit SHA with a version comment (`dtolnay/rust-toolchain` also gets `toolchain: stable`, since the action picks the toolchain from its ref). The temporary `m3-windows` push trigger stays.


CI evidence: CI run `50385289456` all green (server, app macos, app windows: cargo test + clippy `-D warnings`). Release run `50385289383` green on macos and windows; artifacts `porchlight-windows` (setup.exe, 3.4 MB) and `porchlight-macos`; draft-release skipped (branch push).
