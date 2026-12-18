# Milestone 1 verification

## Overall status: NOT SIGNED OFF

M1 verification is incomplete. Two things block sign-off and neither can be closed by an agent:

1. **Resource budget fails as specified.** Max `ps` RSS is 74.9 MiB against the spec's RSS <= 35 MB. Only the user can amend the budget or ask for an RSS-reduction task. See "Decision needed: RSS budget".
2. **Human-only checks are open.** UI click-through, menu Quit, permission prompts, dashboard close and RSS recovery, timer wake-ups (needs root) and the four Step 5 checks. See "Hand-off checklist" at the end, where each check has a Result column to fill in. A check with no result there is not passed.

Passed so far: build, `.dmg` size, items 1 and 8, CPU average, and the REST/settings-driven versions of items 2 to 6 and the Apple-event quit.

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

## Decision needed: RSS budget (user)

Spec line 478 (`docs/superpowers/specs/2026-12-18-porchlight-design.md`) and the plan's Global Constraints say "RSS <= 35 MB". Measured: `ps` RSS 68 to 75 MiB, physical footprint 15 MB. Nothing in the spec or plan has been changed, because a binding budget is the user's call. Until the user decides, this item is OPEN and counts as failed.

Choose one:

- (a) Amend to footprint. Proposed wording, not applied: "Tray only, signed in, 10 friends live: physical footprint (`footprint <pid>`) <= 35 MB, average CPU <= 0.1% over 10 min, no timer wake-ups more often than every 10 s." Apply the same change to the plan's Global Constraints and Task 15 step. The current result (15 MB) then passes. Rationale for the user to weigh: `ps` RSS counts shared AppKit/WebKit/dyld-cache pages the app has touched and cannot be reduced by app code much; footprint is the app's own dirty memory.
- (b) Keep RSS <= 35 MB. Open a task to cut RSS. Expect this to be hard with a WebView-based tray app, since the shared framework pages dominate.

Decision: ______ (a / b), by ______, date ______

## Hand-off checklist (human; fill in Result)

Use the release `.app` (`npm run tauri build -- --bundles app,dmg`) against a running server with at least one other account watching. Mark PASS or FAIL with a note.

| # | Check | How | Result |
| --- | --- | --- | --- |
| H1 | UI: "Status only" for one friend | Dashboard, set that friend to Status only. The friend sees you online with no app name. | |
| H2 | UI: "Hidden" | Set a friend to Hidden. They see you offline. | |
| H3 | UI: Invisible on and off | Toggle Invisible. Friends see offline with a frozen last seen, then online again on toggling off. | |
| H4 | UI: "Share what I'm using" off | Toggle off. Friends see online with no app. | |
| H5 | UI: exclude an app | Add Calculator to exclusions, switch to it. Friends see online with no app. | |
| H6 | Item 7: tray menu Quit | Click Quit in the tray menu. Friends see offline at once (about 1 s, not 60 s). Also Cmd-Q and logout. | |
| H7 | Item 9: permission prompts | First run on a clean user or after `tccutil reset All app.porchlight.desktop`. Watch the whole run, including opening the dashboard. No macOS permission prompt may appear. | |
| H8 | Dashboard close | Open the dashboard, close it with the window button. App and tray icon stay alive, friends still see you online (no `bye`), and ps RSS returns to within about 10 MB of before (about 70 MB ps, 15 MB footprint) within 30 s. Then Cmd-Q with the dashboard open must still send `bye` and exit. | |
| H9 | Timer wake-ups | Tray only, signed in, `sudo powermetrics --samplers tasks -i 10000 -n 6` (or Instruments System Trace). No timer wake-up more often than every 10 s. `top` IDLEW is not sufficient because it counts event wake-ups. | |
| H10 | Lock screen | Friends see idle within about 1 s. | |
| H11 | Lid close | Friends see offline at once, online again on wake. | |
| H12 | Full-screen video | Stays active past the idle threshold. | |
| H13 | Idle threshold | Leave the Mac untouched past the threshold. Idle within 10 s. | |

Background for H8: closing the dashboard must not quit the app. It is routed past the quit path by `window::exit_caused_by_dashboard_close`, and event order was confirmed from the tauri-runtime-wry source (window listeners run before the last-window `ExitRequested`). It has not been exercised live.
