# Porchlight — design

*Working name. "Porchlight" is a placeholder (a porch light on = "I'm around"); rename before the first public release.*

Date: 2026-12-18 · Status: draft for approval

## 1. Intent

A tiny open-source desktop app that lets friends see each other's computer presence, the way Discord Rich Presence does for games, but for the whole computer. Each person shares only three things: whether they're **online, idle or offline**, **which app is in front** (Chrome, VS Code, Photoshop, Spotify, a game), and **how long they've been idle**.

The point is ambient togetherness: noticing that two of the group are in War Thunder at 1am, or that someone has been in VS Code for hours, and pinging them. It is not monitoring. Success means people keep it installed because they forget it's running, and it never feels like surveillance.

It lives in the macOS menu bar, the Windows system tray, and (later) the Linux top bar or tray. It is open source and distributed as unsigned builds on GitHub Releases that strangers download and install by hand. A default server is hosted by the project on Cloudflare's free tier. Anyone can deploy their own copy.

## 2. Goals, non-goals, anti-goals

**Goals (v1)**
- Live presence for friends: state, foreground app name, idle duration, last seen.
- Accounts (username + password), friends (exact username, or a personal invite link), private groups (invite links).
- Three surfaces: tray/menu-bar menu, dashboard window, floating widget.
- Privacy controls: invisible mode, pause sharing, app exclusions, per-person visibility, blocking.
- Optional start at login.
- macOS and Windows first. Linux follows (X11/KDE first, GNOME on Wayland last).
- Near-zero resource use (budget in §9).
- Self-updating releases. A one-command server deploy for self-hosters.

**Non-goals (v1)**
- Anything finer than the app name: window titles, track names, file names, URLs, game servers.
- Chat, voice, reactions, notifications about friends coming online.
- Mobile apps or a web client.
- Activity history, stats, or "time spent" analytics.
- Email, OAuth or social sign-in.
- Avatars and image uploads (stranger-facing uploads need moderation).
- Muting someone from your own view. Widget pins cover most of it, and block covers hostile cases. *(Builder-check call.)*
- Code signing and notarization. These can be added later with no code change.

**Anti-goals (a failure even if it technically works)**
- It feels like bossware. Never share anything the user wasn't told they share. Never request macOS Screen Recording, Accessibility or Input Monitoring permission.
- It is noticeable: fan spin, battery drain, frequent wake-ups, a Dock icon.
- The server stores what anyone was doing. Presence never touches the database (§6.4).
- Someone sees an app or status that the user hid from them.
- A modified client can see more than the official one. Every visibility rule is enforced on the server.

## 3. Constraints

- **Cloudflare Workers Free plan** (verified 2026-12-18):
  - Durable Objects: 100,000 requests/day, 13,000 GB-s duration/day, 5 M rows read/day, 100,000 rows written/day, 5 GB stored. Only SQLite-backed Durable Objects are allowed.
  - Incoming WebSocket messages are billed at 20 messages = 1 request. Outgoing messages and incoming protocol pings are free.
  - Going over a limit makes operations fail with errors. There is no charge.
  - Workers Paid is a $5/month minimum.
- **Durable Object duration** is billed at 128 MB. One Durable Object that stays awake around the clock uses about 11,060 GB-s/day, which is 85% of the free allowance. So there is **exactly one always-busy Durable Object** (the Hub, §6). Nothing else may stay awake.
- **Workers CPU limit** is 10 ms per request on the Free plan. Slow password hashing cannot run on the server, so it runs in the client (§6.5).
- **macOS:** reading the frontmost app and idle time needs no permission. Window titles would need Screen Recording permission, which is forbidden.
- **Unsigned builds:**
  - On macOS 15 and later the first launch needs System Settings → Privacy & Security → Open Anyway, or `xattr -dr com.apple.quarantine`. The old right-click → Open shortcut no longer works.
  - Windows SmartScreen needs More info → Run anyway.
  - Some antivirus heuristics will flag an unsigned app that watches the foreground window and starts at login. The README must say so.
- **Linux tray:** GNOME's top bar has no tray area without the AppIndicator extension (Ubuntu ships it, Fedora doesn't). Wayland has no standard way to find the focused app.
- **Toolchain:** Rust is not installed on the dev Mac. Node 26 and Go are. Only macOS can be run and tested here. Windows is built in CI and must be tested by a person on Windows.
- **Data protection:** whoever runs the default server holds strangers' account data (India's DPDP Act). Keep data minimal and give the README a plain-language privacy section.

## 4. Approaches considered

**Desktop client**

| Option | Verdict |
|---|---|
| **Tauri 2** (Rust core + system webview, React UI only in open windows) | **Picked.** One codebase. Native tray on all three OSes. Installers around 5–15 MB. With no window open, no webview runs at all. Mature plugins for autostart, updater, deep links and single instance. |
| Electron | Rejected. 150 MB+ RAM idle contradicts the core requirement. |
| Native per OS (Swift / C# / GTK) | Lightest, but three codebases for one person. Rejected. |
| Go + systray + webview | Go is already installed. Rejected because systray and webview both want the macOS main thread, and bundling, updates and autostart are all do-it-yourself. |

**Backend**

| Option | Verdict |
|---|---|
| **Cloudflare Workers + one Durable Object** | **Picked by the user.** Nothing to administer. Free tier covers roughly 2,000 daily users (§9), then $5/month. Outgoing fan-out is free. Self-hosters deploy to their own free account with one command. |
| Supabase | Rejected. Free tier allows 200 concurrent connections. Its 2 M messages/month are counted per recipient, which runs out at about 25 daily users. Pro is $25/month plus $2.50 per extra million messages. |
| Own Rust server on a VPS | Rejected. About $5/month flat, but the user would have to run and patch a Linux box. |

**Hosting model** (my call, from "strangers too" plus Cloudflare): the app defaults to the project's hosted server. The sign-in screen has a "Custom server" field for self-hosted copies. The server code is the same either way.

## 5. What the user sees

### 5.1 First run (dashboard window)
1. **Welcome screen.** A plain statement of what is shared and what isn't:
   - "Friends see: online/idle/offline, the app in front, how long you've been idle."
   - "Never: window titles, what you type, your screen. Nothing is stored about what you did."
2. **Server choice.** Defaults to the official server. A "Use a custom server" link reveals a URL field.
3. **Sign up or log in.** Username: 3–20 characters, `a-z 0-9 _`, case-insensitive. Password: at least 10 characters.
4. **Recovery code** (sign-up only). Shown once. The user must tick "I saved it" to continue.
5. **"Start Porchlight when I log in"** checkbox, ticked by default.
6. **Done.** The window closes and the app lives in the tray.

### 5.2 Tray / menu bar (native menu, no webview)

The icon:
- **macOS:** a monochrome template icon, with the number of friends online as the title beside it (e.g. `3`). Variants: online (filled), invisible (outline), paused (slashed).
- **Windows:** a coloured icon in the same three variants, plus a tooltip "Porchlight — 3 friends online". The menu opens on left click and on right click.

```
You — Online · VS Code
──────────────────────────
Close Friends
  ● rahul — VS Code · 2h
  ◐ aditi — Idle 12m
  ○ sam — 3h ago
Friends
  ● meera — Spotify · 5m
  Offline (7)            ▸
──────────────────────────
✓ Share what I'm using        (unticked = paused)
  Invisible
  Show widget
  Open Porchlight…
──────────────────────────
  Update available — restart (only when one is ready)
  Quit
```

- **Sections:** one per group the user is in, then "Friends" for friends not in any listed group. Someone in two groups appears in both.
- **Order within a section:** online, then idle, then offline. Offline people collapse into a submenu. At most 15 online/idle people show per section; the rest go into "More (N)".
- **Durations** are computed locally from timestamps and refreshed every 60 s.
- **Menu updates** change item text in place. The menu is rebuilt only when the set of people changes, so an open menu doesn't close under the cursor.
- Clicking a person opens the dashboard on that person.

**Windows and Linux use the same native menu.** The status dots are the Unicode glyphs ● ◐ ○ written into the item text, and the online count lives in the tooltip. Windows may not refresh a menu while it is open, so changes show the next time it opens. There is no webview popup on any platform. *(Builder-check call: keeps one tray implementation and the RAM budget.)*

### 5.3 Dashboard window (opened on demand, destroyed on close)

The window is about 420×640 and resizable. While it is open on macOS, the app temporarily switches to a regular app so it shows in Cmd-Tab, then switches back to menu-bar-only on close. Tabs:

- **People.** Everyone the user can see, grouped as in the menu, with richer rows. Per-person actions: set visibility, remove friend, block.
- **Groups.** Create, rename and delete (owner). Leave. Member list. Remove a member (owner). Create or revoke invite links (owner).
- **Add.**
  - Add by exact username, which sends a friend request.
  - Paste an invite link or code.
  - Create my personal friend link.
  - Incoming and outgoing requests, with accept and decline.
- **Privacy.**
  - **Invisible** toggle.
  - **Share what I'm using** (pause) toggle.
  - **App exclusions.** Pick from apps seen recently, or type a name.
  - **Never go idle in** list. Pre-seeded with common video players and games.
  - **Idle after** setting: 1–60 min, default 5.
  - **Default visibility for new people:** Full or Status only.
  - Per-person visibility list.
  - Blocked users.
- **Settings.**
  - Start at login.
  - Server URL (read-only once signed in).
  - Change password, regenerate recovery code, log out, delete account.
  - Version, check for updates, GitHub link.

### 5.4 Floating widget (webview, alive only while shown)

- A frameless, transparent window that stays on top of other windows. It is draggable, stays off the taskbar and Dock, and remembers its position per display.
- **Two modes:**
  - **Compact:** a horizontal strip of initials circles with status dots.
  - **List:** rows like `● rahul  VS Code · 2h`.
- **Who it shows:** up to 6 people. By default these are the most recently active online people. The user can pin specific people instead.
- Right-click offers: switch mode, pin people, opacity (40–100%), hide widget.
- Avatars are initials on a colour derived from the username. There are no images.

## 6. How it works

### 6.1 Client architecture

- **Process model:** a single Tauri 2 process.
  - No windows are configured at startup. The dashboard and widget windows are created on demand and destroyed on close.
  - Closing the last window doesn't quit the app: the ExitRequested event is cancelled.
  - On macOS the app runs as a background accessory app (`LSUIElement`), so there's no Dock icon.
- **The Rust core owns all state:** the connection, the session token, the presence store, the friend graph and local settings. Webviews never see the token.
  - The UI talks to the core through Tauri commands (`get_state`, `send_friend_request`, …).
  - The core pushes changes as events (`presence-changed`, `graph-changed`, `settings-changed`).
- **Modules:**
  - `detect` (per OS)
  - `presence` (state machine)
  - `net` (WebSocket + REST)
  - `tray`
  - `store` (local settings)
  - `names` (app-name normalisation)
- **Plugins:** autostart, single-instance (a second launch opens the dashboard), deep-link (`porchlight://`), updater, keychain (`keyring` crate). The token is stored in the OS keychain.
- **UI:** React + TypeScript + Vite, built as two HTML entry points (dashboard, widget). Few dependencies. Styling is left to the builder.

### 6.2 Detection (event-driven, never polling the foreground app)

**macOS**
- **Foreground app:** listen for the `NSWorkspace` app-activated notification. The display name comes from `NSRunningApplication.localizedName`, and the id from the bundle identifier.
- **Idle time:** `CGEventSourceSecondsSinceLastEventType(HIDSystemState, AnyInputEventType)`.
- **Screen lock:** the `com.apple.screenIsLocked` / `com.apple.screenIsUnlocked` notifications.
- **Sleep and wake:** the `NSWorkspace` will-sleep and did-wake notifications.
- **Fullscreen:** `CGWindowListCopyWindowInfo`. It counts as fullscreen only when one of the frontmost app's on-screen windows covers an entire display's bounds, including the menu-bar strip at y = 0. A maximised (zoomed) window starts below the menu bar, so it does not count. This needs no permission because titles are never read. *(Builder-check call.)*

**Windows**
- **Foreground app:** a `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` hook gives the window. From the window get the process id, then the image path (`QueryFullProcessImageNameW`). The display name is the exe's `FileDescription` from its version info, falling back to the exe name.
- **Idle time:** `GetLastInputInfo`.
- **Fullscreen:** `SHQueryUserNotificationState`, where `QUNS_BUSY`, `QUNS_RUNNING_D3D_FULL_SCREEN` and `QUNS_PRESENTATION_MODE` all count as fullscreen.
- **Screen lock:** `WTSRegisterSessionNotification`.
- **Sleep and wake:** `WM_POWERBROADCAST`.

**Linux (later milestone)**
- **X11:** watch the `_NET_ACTIVE_WINDOW` property, then `_NET_WM_PID`, then the `.desktop` name or `/proc/<pid>/comm`. Idle time from the XScreenSaver extension.
- **KDE on Wayland:** a KWin script.
- **GNOME on Wayland:** a small companion GNOME Shell extension that exposes the focused app over D-Bus. Idle time from `org.gnome.Mutter.IdleMonitor`.
- Tray via StatusNotifierItem/AppIndicator.

**Name normalisation (`names`)**
- A bundled JSON map from bundle id or exe name to a display name, e.g. `aces.exe → War Thunder`, `Code.exe → VS Code`, `com.microsoft.VSCode → VS Code`.
- Users can add their own overrides.
- The same file carries the pre-seeded "never go idle in" list.

**Idle is checked every 10 s.** That is one cheap system call; nothing else runs on a timer except the heartbeat (§6.3).

### 6.3 Presence rules (client)

**States**
- **Active:** there was input within the idle threshold, or the foreground app is fullscreen, or it is on the never-idle list.
- **Idle:** idle time ≥ the threshold, with none of those exemptions.
  - Locking the screen makes the user idle immediately.
  - `idleSince` is the time of the last input, not the moment the threshold was crossed.
- **Offline:** the server decides this (§6.4).

**What gets sent**
- The app must stay in front for **3 s** before it is sent, so alt-tabbing doesn't spam friends.
- Active↔idle transitions are sent immediately.
- The client sends `idleSeconds`, never absolute times. The server converts it to its own clock, so skewed clocks don't matter.

**Privacy controls**
- **Excluded app:** sent as `app: null`. Friends see "Online" with no app, and nothing reveals that an exclusion is active.
- **Pause** ("Share what I'm using" unticked): the user stays online, and `app: null` is always sent. It looks the same as an exclusion.
- **Exclusion and never-idle lists stay on the device.** They are never sent anywhere.
- **Recent apps** (used to pick exclusions): a local set of up to 50 app names, with no timestamps. The user can clear it.
- **Invisible** is a server-side flag set over REST. The client keeps sending updates so that turning invisible off is instant. The server withholds them.

**Connection lifecycle**
- **Sleep, quit or logout:** send `bye`, then close. The server marks the user offline immediately.
- **Wake:** reconnect.
- **Reconnect** uses exponential backoff with jitter: 1 s doubling up to 60 s. It also retries immediately on a network change or wake.
- **Heartbeat:** the text frame `ping` every 90 s, but only if no other message went out in the last 90 s. The server auto-replies `pong` without waking up. If no `pong` arrives within 20 s, the connection is treated as dead and reconnected.

### 6.4 Server (Cloudflare)

**Structure**
- **Worker** (TypeScript, stateless):
  - `/v1/*` (REST) and `/ws` (WebSocket upgrade) are forwarded to the Hub.
  - `GET /i/:code` returns a small static HTML page: an "Open in Porchlight" button (`porchlight://invite/<code>`), the code to copy, and a download link. This route never calls the Hub.
  - `GET /v1/health` reports health.
- **Hub:** a single SQLite-backed Durable Object (`idFromName("hub")`) that holds:
  - all accounts and the friend graph, in its SQLite storage;
  - all WebSocket connections, using the Hibernation API;
  - live presence, in memory only.

**Hub WebSocket handling**
- `ctx.acceptWebSocket(ws, [userId])` registers each connection, tagged with the user id.
- `ws.serializeAttachment({userId, deviceId, presence, lastMsgAt})` stores each connection's current presence on the connection itself. After the Hub hibernates and wakes, the in-memory presence map is rebuilt from `ctx.getWebSockets()`. **Presence is never written to SQLite.**
- `setWebSocketAutoResponse(ping → pong)` answers heartbeats without waking the Hub.
- **Staleness sweep:** while any connection exists, an alarm runs every 60 s. A connection whose newest timestamp (`lastMsgAt`, or `ctx.getWebSocketAutoResponseTimestamp(ws)`) is older than 200 s is closed and treated as gone. The alarm is not rescheduled once no connections are left.

**Offline**
- A user is offline when they have no live connections.
- After a clean `bye`, they go offline immediately.
- After an unclean close or the stale sweep, there is a **60 s grace period** before offline is broadcast. Reconnecting within it is invisible to friends.
- On going offline, write `users.last_seen` once.

**Several devices on one account:** the user is online if any device is connected. The shown app comes from the device with the most recent input. They are idle only if every device is idle, and then `idleSince` is the most recent input across devices.

**Fan-out**
- On any change to a user's merged presence, compute their viewers:
  - viewers = friends ∪ members of any group they share.
  - Remove anyone blocked in either direction.
  - Apply that user's per-viewer level and the invisible flag.
- Send each viewer the redacted view.
- The viewer adjacency list and visibility levels are cached in memory, rebuilt on wake and on any graph change.

**Redacted presence a viewer receives**

```json
{ "id": "...", "username": "rahul", "displayName": "Rahul",
  "state": "online" | "idle" | "offline",
  "app": "VS Code" | null, "appSince": 1766000000000 | null,
  "idleSince": 1766000000000 | null, "lastSeen": 1766000000000 | null }
```

**Visibility levels**, set per owner and viewer, with defaults taken from the owner's setting:
- **Full:** everything.
- **Status only:** `app`/`appSince` are always null.
- **Hidden:** always `offline` with `lastSeen: null`.

**Invisible:** every viewer gets `offline`, with `lastSeen` = `invisible_since`, the moment invisible was switched on. That makes it indistinguishable from really going offline.
- `users.last_seen` keeps being written on real disconnects, but it is never exposed while the flag is on.
- When invisible is switched off while connected, viewers simply see the user come online. When they later disconnect, the real `last_seen` applies.
- The flag persists across restarts until the user switches it off. *(Builder-check call.)*

**Graph changes** (friend added or removed, group joined, visibility changed, block): the Hub sends the affected users `{"t":"refresh"}`. Their client re-fetches `GET /v1/graph` and receives a new snapshot of presences.

### 6.5 Accounts and security

**Passwords are hashed in the client.** The client computes Argon2id(password, salt = `"porchlight:v1:" + lowercase(username)`), with m = 64 MiB, t = 3, p = 1, and sends the 32-byte result.
- **Usernames are permanent in v1.** Display names can change. The salt does not include the server host, so a self-hoster can move to a new domain without breaking passwords.
- The `v1` prefix allows a future scheme change. *(Builder-check call.)* The server stores SHA-256 of that value, which is fast and fits the 10 ms CPU limit. A leaked database still costs an attacker one Argon2id per guess. This is the same pattern Bitwarden uses.

**Recovery code:** 20 random characters (base32, grouped) shown once. Only its SHA-256 is stored. `POST /v1/recover` takes the username, the recovery code and a new password hash. It resets the password, revokes all sessions, and issues a new recovery code.

**Sessions**
- A token is 32 random bytes, and only its SHA-256 is stored.
- It is sent as an `Authorization: Bearer` header on REST calls and on the WebSocket upgrade, never in a URL.
- `last_used_at` is written at most once a day.
- Changing the password or recovering revokes all sessions.

**Rate limits** are kept in the Hub's memory and reset when it hibernates, which is acceptable:
- Login: 10 per 15 min per username and 30 per 15 min per IP (`CF-Connecting-IP`).
- Sign-up: 5 per hour per IP.
- Friend requests: 50 per day per user.
- Invite creation: 20 per day per user.

**Abuse surface**
- Users are found only by exact username. There is no search or listing endpoint.
- There are no images or other free-form media.
- Display name and group name are each 1–32 characters, with control characters stripped.

**Operator tools:** `/admin/*` endpoints, authorised by an `ADMIN_TOKEN` Worker secret, plus a tiny script in `tools/admin/`:
- `stats`: user count, connections now, today's estimated free-tier usage.
- `ban <username>`: deletes the account and reserves the username so it can't be registered again.

There is no in-app report button in v1, because nobody would be reviewing the reports. *(Builder-check call.)*

**Account deletion:** requires the password hash. It deletes every row that references the user, closes their sockets and sends `refresh` to their former viewers.

### 6.6 Friends, groups and invites

**Friends**
- A friend request goes to an exact username. The other person accepts or declines.
- If both people request each other, the friendship forms automatically.
- Either person can remove the friend.
- Blocking removes the friendship, pending requests and invites between the two, and stops all presence in both directions, even inside shared groups.

**Personal friend link**
- `https://<server>/i/<code>`, single-use, expires in 7 days, revocable.
- Accepting it makes the two people friends at once.

**Groups**
- A group has an owner and up to **50 members**. A user can be in at most **10 groups** and have at most **200 friends**. That bounds one user's viewers at about 650, so fan-out per update stays small. *(Builder-check call.)*
- Joining a group shares presence with every member, still subject to per-person visibility and blocks.
- Only the owner can create invite links, rename the group, remove members or delete the group.
- If the owner leaves, ownership passes to the longest-standing member. If no one is left, the group is deleted.

**Group link:** multi-use, expiry chosen at creation (1 day, 7 days or never; default 7 days), optional maximum uses, revocable.

**Opening a link**
- Opening `porchlight://invite/<code>` launches the app or brings it forward, and the dashboard shows "Join Close Friends?" or "Add rahul as a friend?" to confirm.
- Pasting the https link or the bare code works the same way.
- Invite codes are 16 random base32 characters, which is enough entropy to make guessing them pointless.

### 6.7 REST API (JSON, `/v1`)

**Account**
- `POST /signup` `{username, passwordHash}` → `{token, recoveryCode, user}`
- `POST /login` `{username, passwordHash, deviceName}` → `{token, user}`
- `POST /logout`
- `POST /recover` `{username, recoveryCode, newPasswordHash}` → `{token, recoveryCode, user}`
- `POST /password` `{oldHash, newHash}`
- `POST /recovery-code` `{passwordHash}` → `{recoveryCode}`
- `DELETE /me` `{passwordHash}`

**Graph:** `GET /graph` → `{me, settings, friends, incoming, outgoing, groups:[{id,name,ownerId,members}], blocks, visibility}`

**Friends**
- `POST /friends/requests` `{username}`
- `POST /friends/requests/:id/accept`
- `POST /friends/requests/:id/decline`
- `DELETE /friends/:userId`

**Blocks**
- `POST /blocks` `{userId}`
- `DELETE /blocks/:userId`

**Groups**
- `POST /groups` `{name}`
- `PATCH /groups/:id` `{name}`
- `DELETE /groups/:id`
- `DELETE /groups/:id/members/:userId` (remove a member, or leave)

**Invites**
- `POST /invites` `{kind:"friend"|"group", groupId?, expiresIn?, maxUses?}` → `{code, url, expiresAt}`
- `GET /invites/:code` → preview
- `POST /invites/:code/accept`
- `DELETE /invites/:code`

**Visibility and settings**
- `PUT /visibility/:userId` `{level}`
- `PUT /settings` `{invisible?, defaultVisibility?, displayName?}`

Errors use the shape `{error: {code, message}}` with the usual HTTP statuses.

### 6.8 WebSocket protocol (`/ws`, JSON text frames)

**Client → server**
- `{"t":"hello","v":1,"deviceId":"…","state":"active"|"idle","app":string|null,"idleSeconds":n,"appSeconds"?:n}`. `appSeconds` (optional, additive) is how long the app has been in front; the server uses it for `appSince` only when it has no earlier presence for that device, so a reconnect does not restart the timer.
- `{"t":"update","state":…,"app":…,"idleSeconds":n}`
- `{"t":"bye"}`
- `ping` (bare text, auto-answered)

**Server → client**
- `{"t":"snapshot","now":ms,"people":[Presence…]}`, sent after `hello` and after each `refresh`-triggered re-sync.
- `{"t":"presence","now":ms,"p":Presence}`
- `{"t":"refresh"}`
- `{"t":"error","code":…}`
- `pong`

**Rules**
- `now` lets the client correct for clock offset.
- Durations are always computed by the viewer locally; the server never sends per-minute updates.
- Close codes: 4000 upgrade required (terminal for the client), 4001 session revoked, 4002 stale, 4003 superseded by a newer socket of the same device, 4004 too many sockets for the user (oldest closed), 4005 no hello in time. A socket may send at most 20 hello/update messages per 10 s; the rest are dropped with `{"t":"error","code":"rate_limited"}`.
- Protocol version `v`: the server rejects versions it doesn't know with `{"t":"error","code":"upgrade_required"}`, and the client then shows "Update required".

### 6.9 Data model (Hub SQLite)

```
users(id TEXT PK, username TEXT UNIQUE, display_name TEXT, pw_hash BLOB, recovery_hash BLOB,
      invisible INT, invisible_since INT, default_visibility TEXT, created_at INT, last_seen INT)
sessions(token_hash BLOB PK, user_id, device_name, created_at, last_used_at)
friendships(user_a, user_b, created_at, PK(user_a,user_b))    -- user_a < user_b
friend_requests(id PK, from_id, to_id, created_at, UNIQUE(from_id,to_id))
blocks(blocker_id, blocked_id, created_at, PK(blocker_id,blocked_id))
groups(id PK, name, owner_id, created_at)
group_members(group_id, user_id, joined_at, PK(group_id,user_id))
invites(code PK, kind, creator_id, group_id NULL, expires_at NULL, max_uses NULL, uses INT, revoked INT, created_at)
visibility(owner_id, viewer_id, level, PK(owner_id,viewer_id))
```

IDs are ULIDs. No table holds app names, states or timestamps of activity, apart from `last_seen`.

### 6.10 Local client storage

- **`settings.json`** in the OS app-config directory holds:
  - server URL, username;
  - idle threshold, exclusions, never-idle list, name overrides;
  - widget mode, position and pins, recent apps;
  - pause state.
- **The session token** is stored as follows:
  - **Windows:** Credential Manager.
  - **Linux:** Secret Service.
  - **macOS:** a `0600` file in the app-config directory while builds are unsigned. The macOS Keychain ties access to the app's code signature, and an ad-hoc signature changes with every build, so a Keychain item would trigger an "allow access" prompt after every update. Switch to the Keychain once releases are signed with a Developer ID. *(Builder-check call.)*
  - The key is `porchlight` / `<server host>/<username>`.

## 7. Distribution and updates

- **Monorepo** on GitHub, MIT licence:
  - `app/`: Tauri app (`src-tauri/` Rust core, `ui/` React).
  - `server/`: Worker + Hub.
  - `protocol/fixtures/`: shared JSON examples, parsed by both test suites so the Rust and TypeScript sides can't drift.
  - `tools/fake-friend/`: a CLI that logs in as a test user and plays scripted presence, for development and demos.
  - `docs/`.
- **Releases:** a GitHub Actions workflow on tag `v*` builds:
  - macOS as a universal DMG, ad-hoc signed;
  - Windows x64 as an NSIS per-user installer that needs no admin rights and bootstraps WebView2 if it's missing;
  - later, Linux as an AppImage and a `.deb`.

  It uploads the builds to a draft release, together with the updater's `latest.json`.
- **Updates on unsigned macOS builds:** files the updater downloads itself don't carry the quarantine flag (only browsers set it), so swapping the bundle shouldn't bring back Gatekeeper's prompt. Milestone 2 must confirm this on a real update. If it fails, macOS falls back to an "Update available — download" item that opens the release page.
- **Updates:** the Tauri updater checks on launch and every 24 h. Updates are signed with the project's own updater key, stored in GitHub secrets, so Apple's developer account isn't needed. When an update is ready, the menu shows "Update available — restart". The app never restarts on its own.
- **README:**
  - per-OS install steps, including the macOS 15+ "Open Anyway" flow, the `xattr` alternative, the SmartScreen flow and the antivirus note;
  - what is shared and what is stored;
  - the self-host guide: `cd server && npx wrangler deploy`, then enter the URL in "Custom server".
- **The official server** is deployed by the owner from their Cloudflare account, initially on a `workers.dev` subdomain. A custom domain can come later. Development runs fully locally with `wrangler dev`.

## 8. Milestones

1. **Core on macOS.** Server (local), accounts, friends, presence, the tray menu, a basic dashboard, the privacy controls, start at login, and the fake-friend tool. Verified end to end on the dev Mac.
2. **Social and polish.** Groups and invite links with deep links, the widget, the updater, and the release workflow for macOS and Windows.
3. **Windows.** Detection code, tray specifics and installer, checked by a tester on real Windows 10/11.
4. **Linux.** X11 and KDE first. Then GNOME on Wayland with the companion extension.

## 9. Budgets and acceptance checks

**Client resources** (macOS, measured; Windows checked by the tester)
- Tray only, signed in, 10 friends live: physical footprint (`footprint <pid>`, what Activity Monitor shows as Memory) ≤ 35 MB, average CPU ≤ 0.1% over 10 min, no timer wake-ups more often than every 10 s.
- The dashboard or widget may add ≤ 80 MB each, only while open. Memory must drop back after closing.
- Installer ≤ 15 MB.

**Network:** each update is ≤ 1 KB. The heartbeat is at most one `ping` per 90 s.

**Server free-tier estimate**, per user per day at 8 h online, about 30 updates/h and 10 viewers:
- 240 updates → 12 requests
- 320 heartbeats → 16 requests
- about 5 connects → 5 requests
- about 5 REST calls → 5 requests

That totals about 38 Durable Object requests per user per day, so the free tier covers about **2,600 daily users**. Duration is about 11,060 GB-s/day with the Hub awake around the clock, inside the 13,000 GB-s allowance. A log line, `/v1/health` and `admin stats` report the day's estimated usage, so the owner can see when to move to the $5/month plan.

On the free plan, hitting a daily limit makes the server fail for everyone until 00:00 UTC. **Switch the official server to Workers Paid before any public launch post.** The code is identical on both plans. *(Builder-check call.)*

Inside the Hub, storage, the viewer graph and fan-out sit behind small interfaces, so the Hub can later be split per user or per group without touching the protocol. Splitting it is not v1 work.

**Behaviour**
- Switching apps shows on a friend's screen within 5 s (3 s hold plus delivery).
- Idle appears within 10 s of crossing the threshold.
- A clean quit shows offline at once. A killed process or lost network shows offline within about 4.5 minutes (200 s stale + 60 s grace).
- Hidden and Status-only rules hold against a hand-written WebSocket client, tested on the server.

## 10. Left to the builder

- Visual design: icons, colours, typography and layout within the structure above. Screenshots go to the user for review during milestone 1.
- Exact crates and npm packages within the stated stack.
- Internal module boundaries, error-message wording, logging.
- The exact pre-seeded name map and never-idle list.
- Test framework details: the server is tested inside the Workers runtime; the client's state machine and protocol by unit tests.
