# Milestone 1 verification

## Overall status: SIGNED OFF by the user (2026-12-18)

The user ran the hand-off checks on the dev Mac (a notched MacBook) with a fake friend watching and confirmed everything works: dashboard click-through (H1 to H5), menu Quit (H6), no permission prompts (H7), dashboard close (H8), lock, lid, fullscreen video on the built-in display (H12) and the idle threshold. Still not run: H9 (timer wake-ups, needs `sudo powermetrics`), H14 (exact 5 s timing), H15 (network change), H16 (update-required screen).

The memory budget was amended by the user to physical footprint (spec line 479, "10 friends live"). It has now been measured that way, with 10 live friends: see "Step 4: resource budget" (second run). Average CPU came out at the limit, with no margin.

Passed so far: build, `.dmg` size, item 8, the REST/settings-driven versions of items 2 to 6, the Apple-event quit, footprint with 10 friends live. Item 1 passed only to poll granularity (see its row); the 5 s bound is not demonstrated.

Run on the dev Mac (Apple Silicon, macOS 27), 2026-12-18. Release `.app` built with `npm run tauri build -- --bundles app,dmg`, run against `wrangler dev` on `http://127.0.0.1:8787`, with two fake friends (`fakea`, `fakeb`, `--script cycle --interval 20`) for the first run (items 1 to 8). Step 4 was re-run with 10 friends, see there.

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
| 1 | Switching apps shows on fake-friend within 5 s | PASS (<= 7 s, poll-bound). Opening Calculator showed `online · Calculator` on fakea within the 7 s poll, and Finder/Calculator switches showed on later polls (the 3 s hold applies). The poll was every 7 s, so what was shown is <= 7 s, not <= 5 s. The 5 s bound follows from the 3 s hold plus one send and one fan-out, but it has not been measured; to close it, timestamp the fake-friend output (or run H14 below). |
| 2 | "Status only" removes the app for that friend | PASS, verified via API (`PUT /v1/visibility/:id {"level":"status"}`), UI click-through pending (controller). fakea went from `online · Finder` to `online`; fakeb (still Full) kept seeing the app. |
| 3 | "Hidden" makes fake-friend print offline | PASS, verified via API, UI click-through pending (controller). fakea printed `offline (last seen never)`. |
| 4 | Invisible on: offline with frozen last seen; off: online | PASS, verified via API (`PUT /v1/settings {"invisible":…}`), UI click-through pending (controller). Both fakes printed `offline (last seen 15:10)`, and after switching off again `online · <app>`. |
| 5 | "Share what I'm using" off: online with no app | PASS, verified via settings file (`"paused": true`) and restart, UI click-through pending (controller). fakea saw `online` with no app while Finder was in front. |
| 6 | Excluding "Calculator", then switching to it: online with no app | PASS, verified via settings file (`"exclusions": ["Calculator"]`) and restart, UI click-through pending (controller). With Calculator in front fakea saw `online`; with Finder in front, `online · Finder`; back to Calculator, `online`. Frontmost app confirmed with System Events each time. |
| 7 | Quit from the menu: offline at once | PARTIAL. Quit by Apple event (same path as Cmd-Q and logout) re-run after the fix in fix round 1: fakea printed offline about 1 s after `tell application id "app.porchlight.desktop" to quit` (before the fix: only after the 60 s grace). The menu Quit click itself is PENDING (human); it uses the same `CoreCmd::Quit` path. |
| 8 | `kill -9`: offline after about 60 s | PASS. Killed at 15:13:09, fakea printed offline at about 15:14:10 (~60 s). |
| 9 | No macOS permission prompt at any point | PENDING (controller), cannot be observed without screen access. Static evidence: `Info.plist` has no `NS*UsageDescription` keys, only `LSUIElement`; code has no event taps, Accessibility or Input Monitoring calls. Fullscreen detection uses `CGWindowListCopyWindowInfo` for owner and bounds only, never window names (window names are what gate Screen Recording). |

## Step 4: resource budget

Budget (spec line 479, amended by the user): tray only, signed in, **10 friends live**: physical footprint (`footprint <pid>`) <= 35 MB, average CPU <= 0.1% over 10 min, no timer wake-ups more often than every 10 s.

### Second run: 10 friends live (fix round 2)

Release `.app` (`npm run tauri build -- --bundles app`) built from this branch after the fixes, run with `HOME` pointed at a scratch directory so the user's real `session.json` and `settings.json` were not touched. Server: `wrangler dev` on 127.0.0.1:8787 with state persisted in a scratch directory. Account `plverify` plus ten fake friends `ff1` to `ff10` (`--script cycle --interval 20`, every one befriended with `plverify` and streaming presence). The app was signed in with no windows open. All processes were stopped by PID afterwards.

| Metric | Budget | Measured | Result |
| --- | --- | --- | --- |
| Physical footprint (`footprint`) | <= 35 MB | **15 to 17 MB** over 21 samples (30 s apart, then a 10 min window) with 10 friends live | PASS |
| Average CPU | <= 0.1% | **0.100%**: 0.60 s CPU time (1.02 s to 1.62 s by `ps time`, 10 ms resolution) over a contiguous 600 s window | AT THE LIMIT, no margin. Earlier samples gave 0.11% over the first 5.5 min and about 0.05% over the whole run (which included a machine-sleep gap), so it is 0.05 to 0.11% depending on the window. Friends changing apps every 20 s each (about one presence frame per 2 s) is the main cost. |
| `ps` RSS, for information only | (no budget) | 77 MB at launch, settling to 28 to 41 MB | for information |
| Timer wake-ups | none more often than every 10 s | NOT MEASURED. Needs `powermetrics` (root) or Instruments, see H9. | open |

The first run (below) used 2 friends, which is not the budget's 10-friend condition. It is kept for the record only.

### First run: 2 friends (fix round 1), for the record

Tray only, no windows, signed in, two fake friends cycling (one update per friend every 20 s). PID sampled every 30 s for 10 minutes (21 samples) with `ps -o rss=,%cpu=` and `top -l 2 -s 1 -pid <pid> -stats pid,idlew`. This used the old RSS wording of the budget, so the RSS row failed: max `ps` RSS 74.9 MiB at launch (76688 KB), settled around 68 to 70 MiB. Physical footprint was 15 MB and average CPU 0.014%. Timer wake-ups were inconclusive (`top` IDLEW counts all idle wake-ups, events included).

Dashboard open and close (first run):

| Step | RSS | Footprint |
| --- | --- | --- |
| Before opening | 70.0 MB (ps, 68.3 MiB) | 15 MB |
| After opening (single-instance launch via `open -n`, 15 s and 30 s later) | 104.9 MB and 105.2 MB | 31 MB |
| After closing, back within about 10 MB of the pre-open value | PENDING (human, H8). There is no click-free way to close the window in a release build. | |

Opening the dashboard added about 16 MB of footprint, inside the "<= 80 MB while open" budget.

## Other findings

- **Quit by Apple event or Cmd-Q skipped `bye`. Fixed in fix round 1.** `RunEvent::ExitRequested` (no code) now routes through `CoreCmd::Quit`, which sends `bye` and waits up to 500 ms before `app.exit(0)`. A `RunEvent::Exit` fallback sends `CoreCmd::Flush` and waits up to 1 s for the same flush if the system ends the process anyway. Re-run: offline on the fake friend about 1 s after the Apple-event quit.
- A second launch (`open -n`) opens the dashboard through the single-instance plugin, as designed.

## Step 5: checks that need a person

- [x] Lock the screen: friends see idle within about 1 s. PASS (user, 2026-12-18)
- [x] Close the lid (sleep): friends see offline at once, and online again on wake. PASS (user, 2026-12-18)
- [x] Full-screen a video and stay idle past the threshold: stays active. PASS (user, 2026-12-18)
- [x] Leave the Mac untouched past the threshold: idle within 10 s. PASS (user, 2026-12-18)

## Decision on the memory budget (done)

The user amended the budget from RSS to physical footprint, with 10 friends live (spec line 479). RSS counts shared AppKit/WebKit/dyld-cache pages the app has touched; footprint is the app's own dirty memory. The amended budget is measured above and passes.

## Hand-off checklist (human; fill in Result)

Use the release `.app` (`npm run tauri build -- --bundles app,dmg`) against a running server with at least one other account watching. Mark PASS or FAIL with a note.

| # | Check | How | Result |
| --- | --- | --- | --- |
| H1 | UI: "Status only" for one friend | Dashboard, set that friend to Status only. The friend sees you online with no app name. | PASS (confirmed by the user, 2026-12-18) |
| H2 | UI: "Hidden" | Set a friend to Hidden. They see you offline. | PASS (confirmed by the user, 2026-12-18) |
| H3 | UI: Invisible on and off | Toggle Invisible. Friends see offline with a frozen last seen, then online again on toggling off. | PASS (confirmed by the user, 2026-12-18) |
| H4 | UI: "Share what I'm using" off | Toggle off. Friends see online with no app. | PASS (confirmed by the user, 2026-12-18) |
| H5 | UI: exclude an app | Add Calculator to exclusions, switch to it. Friends see online with no app. | PASS (confirmed by the user, 2026-12-18) |
| H6 | Item 7: tray menu Quit | Click Quit in the tray menu. Friends see offline at once (about 1 s, not 60 s). Also Cmd-Q and logout. | PASS (confirmed by the user, 2026-12-18) |
| H7 | Item 9: permission prompts | First run on a clean user or after `tccutil reset All app.porchlight.desktop`. Watch the whole run, including opening the dashboard. No macOS permission prompt may appear. | PASS (confirmed by the user, 2026-12-18) |
| H8 | Dashboard close | Open the dashboard, close it with the window button. App and tray icon stay alive, friends still see you online (no `bye`), and ps RSS returns to within about 10 MB of before (about 70 MB ps, 15 MB footprint) within 30 s. Then Cmd-Q with the dashboard open must still send `bye` and exit. | PASS (confirmed by the user, 2026-12-18) |
| H9 | Timer wake-ups | Tray only, signed in, `sudo powermetrics --samplers tasks -i 10000 -n 6` (or Instruments System Trace). No timer wake-up more often than every 10 s. `top` IDLEW is not sufficient because it counts event wake-ups. | |
| H10 | Lock screen | Friends see idle within about 1 s. | PASS (confirmed by the user, 2026-12-18) |
| H11 | Lid close | Friends see offline at once, online again on wake. | PASS (confirmed by the user, 2026-12-18) |
| H12 | Full-screen video | Stays active past the idle threshold. Run it on the built-in display of a notched MacBook (the dev Mac is one), in native fullscreen (Safari or QuickTime), not just a zoomed window. Native fullscreen sits below the camera housing, so the window is not exactly the display rectangle; detection now also accepts a window that fills the display below the notch when no menu bar is showing. That geometry is inferred and covered by unit tests, but it has not been seen on a device. If it fails, note the window rect (`cargo run --example probe`). | PASS (confirmed by the user, 2026-12-18) |
| H13 | Idle threshold | Leave the Mac untouched past the threshold. Idle within 10 s. | PASS (confirmed by the user, 2026-12-18) |
| H14 | Item 1 timing | Switch apps while a fake friend prints with timestamps (or watch another account's tray). The new app shows within 5 s of the switch (3 s hold plus one hop). | |
| H15 | Network change | With the app online, change Wi-Fi network (or toggle the VPN). The tray goes Online again within a few seconds without waiting for the heartbeat. | |
| H16 | Update required | Run the app against a server built with `PROTOCOL_VERSION = 2`. The tray header reads "Update required", the dashboard shows the notice, and the server sees one connection, not one per second. | |

Background for H8: closing the dashboard must not quit the app. It is routed past the quit path by `window::exit_caused_by_dashboard_close`, and event order was confirmed from the tauri-runtime-wry source (window listeners run before the last-window `ExitRequested`). It has not been exercised live.
