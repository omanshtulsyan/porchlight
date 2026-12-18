# Milestone 1 verification

Run on the dev Mac (Apple Silicon, macOS 27), 2026-12-18. Release `.app` built with `npm run tauri build -- --bundles app,dmg`, run against `wrangler dev` on `http://127.0.0.1:8787`, with two fake friends (`fakea`, `fakeb`, `--script cycle --interval 20`).

Method note: this run had no screen access, so nothing was clicked. The release build has no sign-in shortcut, so the test account (`plverify`) was created through the REST API and its token written to the app's `session.json`. Items 2 to 4 were driven through the server REST API with that token, exactly what the dashboard calls. Items 5 and 6 were driven by editing the app's `settings.json` and restarting the app. Apps were switched with `open -a`. Everything marked "UI click-through pending" still needs a person to click it once.

## Build

| Check | Result |
| --- | --- |
| Release build | Passes. The first attempt failed with "failed to find main binary ... `default-run`" because `src/bin/probe.rs` added a second binary. Fixed by `default-run = "porchlight"` in `app/src-tauri/Cargo.toml`. |
| `.dmg` size | **4.85 MiB** (`Porchlight_0.1.0_aarch64.dmg`), budget 15 MB. Pass. |
| `.app` size | 15.77 MiB on disk. |
| Build warnings | none |

## Step 3: end-to-end items

| # | Item | Result |
| --- | --- | --- |
| 1 | Switching apps shows on fake-friend within 5 s | PASS. Opening Calculator showed `online · Calculator` on fakea within the 7 s poll, and Finder/Calculator switches showed on later polls (the 3 s hold applies). Measured to the poll interval, not to the second. |
| 2 | "Status only" removes the app for that friend | PASS, verified via API (`PUT /v1/visibility/:id {"level":"status"}`), UI click-through pending (controller). fakea went from `online · Finder` to `online`; fakeb (still Full) kept seeing the app. |
| 3 | "Hidden" makes fake-friend print offline | PASS, verified via API, UI click-through pending (controller). fakea printed `offline (last seen never)`. |
| 4 | Invisible on: offline with frozen last seen; off: online | PASS, verified via API (`PUT /v1/settings {"invisible":…}`), UI click-through pending (controller). Both fakes printed `offline (last seen 15:10)`, and after switching off again `online · <app>`. |
| 5 | "Share what I'm using" off: online with no app | PASS, verified via settings file (`"paused": true`) and restart, UI click-through pending (controller). fakea saw `online` with no app while Finder was in front. |
| 6 | Excluding "Calculator", then switching to it: online with no app | PASS, verified via settings file (`"exclusions": ["Calculator"]`) and restart, UI click-through pending (controller). With Calculator in front fakea saw `online`; with Finder in front, `online · Finder`; back to Calculator, `online`. Frontmost app confirmed with System Events each time. |
| 7 | Quit from the menu: offline at once | PARTIAL. Quit by Apple event (same path as Cmd-Q and logout) re-run after the fix in fix round 1: fakea printed offline about 1 s after `tell application id "app.porchlight.desktop" to quit` (before the fix: only after the 60 s grace). The menu Quit click itself is PENDING (human); it uses the same `CoreCmd::Quit` path. |
| 8 | `kill -9`: offline after about 60 s | PASS. Killed at 15:13:09, fakea printed offline at about 15:14:10 (~60 s). |
| 9 | No macOS permission prompt at any point | PENDING (controller), cannot be observed without screen access. Static evidence: `Info.plist` has no `NS*UsageDescription` keys, only `LSUIElement`; code has no event taps, Accessibility or Input Monitoring calls. Fullscreen detection uses `CGWindowListCopyWindowInfo` for owner and bounds only, never window names (window names are what gate Screen Recording). |

## Step 4: resource budget

Tray only, no windows, signed in, two fake friends cycling (one update per friend every 20 s). PID sampled every 30 s for 10 minutes (21 samples) with `ps -o rss=,%cpu=` and `top -l 2 -s 1 -pid <pid> -stats pid,idlew`.

| Metric | Budget | Measured | Result |
| --- | --- | --- | --- |
| Max RSS (`ps`) | ≤ 35 MB | **74.9 MiB** at launch (76688 KB), settled around 68 to 70 MiB | **OVER BUDGET** |
| Physical footprint (`footprint`) | (not in the plan) | **15 MB** | for information |
| Average CPU (`ps %cpu`) | ≤ 0.1% | 0.014% (total CPU time 0.49 s after about 12 min) | PASS |
| Timer wake-ups | none more often than every 10 s | INCONCLUSIVE. `top` IDLEW read 1 to 6 per sample and `top -l 2 -s 10` read 6 over a 10 s window. `top` counts all idle wake-ups (network and detection events, not only timers), so this does not separate timers from events. Needs `powermetrics` (root) or Instruments. | not proven |

RSS finding: `ps` RSS counts shared system-framework pages (AppKit, WebKit, dyld cache) the process has touched. The part that is actually the app's own memory is the 15 MB footprint, which is under the 35 MB target. But measured the way the plan specifies, RSS is about twice the budget, so it is reported as a finding and the budget in the plan or spec probably needs to say footprint instead of RSS. Not hidden and not fixed here.

Dashboard open and close:

| Step | RSS | Footprint |
| --- | --- | --- |
| Before opening | 70.0 MB (ps, 68.3 MiB) | 15 MB |
| After opening (single-instance launch via `open -n`, 15 s and 30 s later) | 104.9 MB and 105.2 MB | 31 MB |
| After closing, back within about 10 MB of the pre-open value | PENDING (controller). There is no click-free way to close the window in a release build (the debug-only `PORCHLIGHT_DEV_LOGIN` only signs in), so the close was not tested. | |

Opening the dashboard added about 35 MB RSS and 16 MB footprint, inside the "≤ 80 MB while open" budget.

## Other findings

- **Quit by Apple event or Cmd-Q skipped `bye`. Fixed in fix round 1.** `RunEvent::ExitRequested` (no code) now routes through `CoreCmd::Quit`, which sends `bye` and waits up to 500 ms before `app.exit(0)`. A `RunEvent::Exit` fallback sends `CoreCmd::Flush` and waits up to 1 s for the same flush if the system ends the process anyway. Re-run: offline on the fake friend about 1 s after the Apple-event quit.
- A second launch (`open -n`) opens the dashboard through the single-instance plugin, as designed.

## Step 5: checks that need a person (not attempted)

- [ ] Lock the screen: friends see idle within about 1 s. PENDING (human)
- [ ] Close the lid (sleep): friends see offline at once, and online again on wake. PENDING (human)
- [ ] Full-screen a video and stay idle past the threshold: stays active. PENDING (human)
- [ ] Leave the Mac untouched past the threshold: idle within 10 s. PENDING (human)

## Open decisions and hand-offs (need the controller or user)

These are not resolved by code and must not be treated as passed.

1. **RSS budget decision (user).** Spec line 478 and the plan's Global Constraints say RSS <= 35 MB. Measured `ps` RSS is 68 to 75 MiB, footprint is 15 MB. Nothing was changed. The user decides one of: (a) amend the spec and plan to "physical footprint <= 35 MB" (current result passes at 15 MB), or (b) open a task to cut RSS. Until then this item is OPEN, not passed.
2. **UI click-through (human).** Items 2 to 6 were verified through the REST API and `settings.json`, not through the dashboard UI. Click each once in the release `.app`: Status only, Hidden, Invisible, "Share what I'm using", exclude an app.
3. **Menu Quit (human).** Click Quit in the tray menu and confirm friends see offline at once. Also confirm Cmd-Q and logout.
4. **Item 9 (human).** Watch a first run for any macOS permission prompt.
5. **Dashboard close and RSS recovery (human).** Open the dashboard, close it with the window button, confirm the app and tray icon stay alive (no `bye` is sent, friends still see you online) and RSS returns to within about 10 MB of before (70 MB ps, 15 MB footprint). Closing the dashboard must not quit the app: it is routed past the quit path by `window::exit_caused_by_dashboard_close`. Not exercised live (the agent had no UI access); event order confirmed from the tauri-runtime-wry source (window listeners run before the last-window `ExitRequested`). Then Cmd-Q with the dashboard open must still send `bye` and exit.
6. **Timer wake-ups (human, root).** Run `sudo powermetrics --samplers tasks -i 10000 -n 6` or Instruments (System Trace) on the tray-only app to separate timer wake-ups from event wake-ups.
7. **Step 5 checks (human).** Lock screen, lid close, full-screen video, idle threshold, as listed above.
