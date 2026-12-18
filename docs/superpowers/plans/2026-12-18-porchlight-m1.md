# Porchlight Milestone 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local Cloudflare server and a macOS menu-bar app that work end to end on the dev Mac. That covers accounts, friends, live presence (state, app, idle time), the tray menu, a dashboard with onboarding and privacy controls, start at login, and a fake-friend tool for testing.

**Architecture:**
- **Server:** a stateless Worker forwards everything to one SQLite-backed Durable Object, the Hub. The Hub stores accounts and the friend graph in SQLite. It keeps live presence only in memory and on the WebSocket attachments, and fans out a redacted view to each viewer.
- **Desktop app:** a Tauri 2 app with no windows at startup. A Rust core turns macOS app-switch, idle, lock and sleep events into presence updates over one WebSocket, and renders a native tray menu. React windows (the dashboard) are created on demand and talk only to the Rust core.

**Tech Stack:**
- Server: Cloudflare Workers + Durable Objects (TypeScript, wrangler 4, `@cloudflare/vitest-pool-workers`).
- Client: Tauri 2 (Rust stable, tokio, tokio-tungstenite, reqwest with rustls, argon2, objc2 / objc2-app-kit) and React 18+ / TypeScript / Vite / Vitest.
- Fake-friend tool: Node ≥ 22 with `ws` and `hash-wasm`.

**Spec:** `docs/superpowers/specs/2026-12-18-porchlight-design.md` (read it before starting any task). This plan covers spec §8 milestone 1 only. Groups, invites, deep links, the widget, the updater, CI, admin tools, Windows and Linux are later plans.

## Global Constraints

- **macOS permissions:** never request Screen Recording, Accessibility or Input Monitoring. Never read window titles. The app shows no Dock icon (`LSUIElement` = true) and opens no window at startup.
- **No presence on disk:** presence (app, state, idle) is never written to SQLite. The only connection-related writes are `users.last_seen` and `pending_offline(user_id, deadline, disconnected_at)`.
- **Server-side enforcement:** every visibility rule (Full / Status only / Hidden, invisible, blocks) is enforced on the server.
- **Tokens:** session tokens travel only in `Authorization: Bearer <token>`, never in a URL.
- **Client-side password hashing:** Argon2id with m = 65536 KiB, t = 3, p = 1, version 0x13 and 32-byte output. Salt = UTF-8 of `"porchlight:v1:" + lowercase(username)`. The result is sent as standard base64 (44 chars). The server stores SHA-256 of the decoded 32 bytes.
- **Usernames:** must match `^[a-z0-9_]{3,20}$` after lowercasing. They are case-insensitive everywhere and never change. The display name defaults to the username exactly as typed.
- **Names:** display names are 1–32 chars after trimming and stripping control characters. App names are trimmed, stripped of control characters, cut to 64 chars, and an empty name becomes `null`.
- **Passwords:** at least 10 characters, checked in the client.
- **Timing (client):**
  - app hold 3 s;
  - idle sampled every 10 s;
  - idle threshold default 300 s (allowed 60–3600 s);
  - heartbeat: the text `ping` every 90 s, only if nothing else was sent in the last 90 s;
  - pong timeout 20 s;
  - reconnect backoff 1 s doubling to 60 s, with ×0.8–1.2 jitter.
- **Timing (server):** stale connection 200 s, sweep every 60 s, offline grace 60 s.
- **Caps and rate limits:**
  - 200 friends per user;
  - login 10 per 15 min per username and 30 per 15 min per IP (`CF-Connecting-IP`, `"unknown"` if absent);
  - signup 5 per hour per IP;
  - friend requests 50 per day per user.
- **Protocol version** `v` = 1. Any other version gets `{"t":"error","code":"upgrade_required"}` and the socket is closed with code 4000.
- **Server URL:** the client's default server comes from the build-time env `PORCHLIGHT_DEFAULT_SERVER`, falling back to `http://127.0.0.1:8787` (wrangler dev).
- **Resource budget** (macOS release build, tray only, signed in, 2+ friends live):
  - physical footprint (`footprint <pid>`) ≤ 35 MB (amended 2026-12-18 by the user: `ps` RSS counts shared system-framework pages);
  - average CPU ≤ 0.1% over 10 min;
  - no timer wake-ups more often than every 10 s.
- **Exact copy** (from spec §5):
  - "Friends see: online/idle/offline, the app in front, how long you've been idle."
  - "Never: window titles, what you type, your screen. Nothing is stored about what you did."
  - "Start Porchlight when I log in"
  - "Share what I'm using"
  - "Open Porchlight…"
  - "Offline (N)"
  - "More (N)"
  - "You — Online · VS Code"
- **Repo layout:** `server/`, `app/` (with `app/src-tauri/` and `app/ui/`), `protocol/fixtures/`, `tools/fake-friend/`, `docs/`. Licence MIT, "Copyright (c) 2026 Porchlight contributors".
- **Commits:** every commit message ends with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Commit by path (`git add -- <paths>`).

## Review Focus

1. **Username case.** "Rahul" signs up, then logs in or is added as "rahul" or "RAHUL", and it must just work. This includes the Argon2 salt: `prehash("Rahul", pw) == prehash("rahul", pw)`. → tests in Task 1 (login with a different case), Task 3 (friend request in a different case) and Task 6/8 (fixture pair).
2. **Sleep/wake or a Wi-Fi drop.** The app must reconnect by itself, and a dead connection must not keep the user "online" forever. → Task 5 (unclean close → grace → offline; stale sweep) and Task 11 (no pong → reconnect; backoff resets after a good connect).
3. **Hub hibernation or restart while users are connected.** Presence must be rebuilt from socket attachments, and pending offline deadlines must survive. → Task 5 (`dropMemory()` + `restore()` test).
4. **Wrong or unreachable custom server URL in onboarding.** Show a clear error within 5 s, never hang. → Task 13 (`check_server` timeout test) and Task 14 (UI shows "Can't reach that server").
5. **Odd app names:** empty `localizedName`, control characters, 200-char names. Fall back or cut, and never send junk or crash. → Task 4 (`applyUpdate` sanitising) and Task 8 (`display_name` fallback to bundle id, `None` when empty).

---

## File Structure

```
porchlight/
  .gitignore  LICENSE  README.md
  protocol/fixtures/          shared JSON examples, read by server, Rust and Node tests
    client_hello.json client_update.json client_bye.json
    server_snapshot.json server_presence.json server_refresh.json server_error.json
    graph.json argon2.json
  server/
    package.json tsconfig.json wrangler.jsonc vitest.config.ts
    src/index.ts        Worker: forwards /v1/* and /ws to the Hub
    src/hub.ts          Hub Durable Object: routing, auth, WebSocket handlers, alarm, fan-out
    src/constants.ts    all server limits and timings
    src/util.ts         json/error responses, HttpError, newId (ULID), readJson
    src/auth.ts         tokens, sha256, recovery codes, username/name validation
    src/db.ts           migrations + Store (all SQL lives here)
    src/ratelimit.ts    in-memory sliding-window limiter
    src/graph.ts        ViewerGraph: who sees whom, at what level
    src/presence.ts     pure: applyUpdate, mergeDevices, redact
    src/protocol.ts     message types + parseClientMsg
    src/routes/account.ts  src/routes/social.ts
    test/helpers.ts + *.test.ts
  tools/fake-friend/
    package.json index.mjs lib.mjs test/prehash.test.mjs
  app/
    package.json vite.config.ts tsconfig.json vitest.config.ts
    ui/dashboard.html ui/src/{main.tsx,App.tsx,styles.css}
    ui/src/lib/{api.ts,types.ts,route.ts}
    ui/src/onboarding/{Welcome,Server,Auth,Recovery,Startup}.tsx
    ui/src/tabs/{People,Add,Privacy,Settings}.tsx
    ui/src/**/*.test.tsx
    src-tauri/
      Cargo.toml build.rs tauri.conf.json Info.plist capabilities/default.json icons/
      src/main.rs lib.rs constants.rs protocol.rs crypto.rs session.rs settings.rs
      src/names.rs names.json presence.rs api.rs ws.rs core.rs tray_model.rs tray.rs
      src/window.rs commands.rs
      src/detect/{mod.rs,macos.rs,other.rs}
      src/bin/probe.rs    debug tool: prints detection events
```

---

### Task 1: Server scaffold, accounts and auth

**Files:**
- Create: `.gitignore`, `LICENSE`, `server/package.json`, `server/tsconfig.json`, `server/wrangler.jsonc`, `server/vitest.config.ts`, `server/src/{index.ts,hub.ts,constants.ts,util.ts,auth.ts,db.ts,ratelimit.ts,routes/account.ts}`
- Test: `server/test/helpers.ts`, `server/test/accounts.test.ts`, `server/test/ratelimit.test.ts`

**Interfaces:**
- Produces:
  - **Worker routing:** `GET /v1/health` → `200 {"ok":true,"protocol":1}`, answered by the Worker without calling the Hub. All other `/v1/*` paths and `/ws` go to `env.HUB.get(env.HUB.idFromName("hub")).fetch(request)`.
  - `export class Hub extends DurableObject<Env>`, with:
    - `clock: () => number` (default `Date.now`, public so tests can replace it);
    - `now(): number`;
    - `store: Store`;
    - `authenticate(req: Request): Promise<{ user: UserRow, tokenHash: string }>` (throws `HttpError(401,"unauthorized")`).
  - `util.ts`:
    - `class HttpError extends Error { status: number; code: string }`
    - `json(body: unknown, status = 200): Response`
    - `errorResponse(e: unknown): Response`, which returns `{"error":{"code","message"}}` and maps unknown errors to `500 internal`
    - `newId(): string` (26-char ULID)
    - `readJson<T>(req: Request, maxBytes = 8192): Promise<T>` (throws `400 invalid_input`)
  - `auth.ts`:
    - `newToken(): string` (32 random bytes, base64url without padding, 43 chars)
    - `sha256Hex(input: string | Uint8Array): Promise<string>`
    - `newRecoveryCode(): string`, in the format `XXXXX-XXXXX-XXXXX-XXXXX`, alphabet `A-Z2-7`
    - `normalizeRecoveryCode(s: string): string` (uppercase, strip non-alphanumerics)
    - `decodePasswordHash(b64: string): Uint8Array` (throws `400 invalid_input` unless it decodes to exactly 32 bytes)
    - `normalizeUsername(s: string): string` (throws `400 invalid_input`)
    - `cleanName(s: string, max = 32): string` (throws `400 invalid_input` if empty or too long after cleaning)
  - `ratelimit.ts`: `class RateLimiter { constructor(limit: number, windowMs: number); allow(key: string, now: number): boolean }`
  - `db.ts`:
    - `migrate(sql: SqlStorage): void`, driven by `PRAGMA user_version`. Version 1 creates `users`, `sessions`, `friendships`, `friend_requests`, `blocks`, `visibility` and `pending_offline(user_id TEXT PK, deadline INT, disconnected_at INT)` with the spec §6.9 columns. Hashes are stored as hex TEXT.
    - `class Store`, whose methods hold all SQL. Each task adds the methods it needs.
  - `UserRow = { id, username, display_name, pw_hash, recovery_hash, invisible: 0|1, invisible_since: number|null, default_visibility: "full"|"status", created_at, last_seen: number|null }`
  - **Public user JSON:** `{ "id", "username", "displayName" }`
  - **Routes (`routes/account.ts`):**
    - `POST /v1/signup` → `{token, recoveryCode, user}`
    - `POST /v1/login` `{username, passwordHash, deviceName?}` → `{token, user}`
    - `POST /v1/logout`
    - `GET /v1/me` → `{user}`
  - **Test helpers (`test/helpers.ts`):**
    - `api(path, init?)`, which sets a random `CF-Connecting-IP` unless one is given
    - `uname(): string` (unique valid username)
    - `ph(seed: string): string` (deterministic valid passwordHash)
    - `signup(username?) → { token, user, recoveryCode, passwordHash }`
    - `login(username, passwordHash) → Response`
    - `bearer(token) → { headers }`
    - `post` / `put` / `del(path, body, token?) → Response`
    - `hub()` → the Hub stub
    - `setClock(ms)`, which sets `hub.clock` via `runInDurableObject`
    - Task 3 adds `req(user, username)` (send a friend request), `graph(user)` (parsed `GET /v1/graph`) and `befriend(a, b)`. Task 4 adds `connect(token)` and `hello(user, {app?, idleSeconds?, deviceId?})`, which connects, sends hello and returns `{ ...conn, first }` where `first` is the snapshot. It also adds `pending()`, the count of unread messages.

- [ ] **Step 1: Scaffold.**
  - `npm init` in `server/`. Dev deps: `wrangler@^4`, `@cloudflare/vitest-pool-workers`, the `vitest` version that pool's peer range requires, `typescript`, `@cloudflare/workers-types`.
  - `wrangler.jsonc`: name `porchlight`, main `src/index.ts`, `compatibility_date` `"2026-12-01"`, DO binding `HUB` → class `Hub`, migrations `[{ "tag": "v1", "new_sqlite_classes": ["Hub"] }]`.
  - Root `.gitignore`: `node_modules`, `.wrangler`, `target`, `dist`, `.DS_Store`.
  - `LICENSE`: MIT.
- [ ] **Step 2: Write failing tests** in `accounts.test.ts` and `ratelimit.test.ts`:

```ts
// health
expect(await (await api("/v1/health")).json()).toEqual({ ok: true, protocol: 1 });
// signup
const r = await api("/v1/signup", post({ username: "Alice_" + n, passwordHash: ph("a") }));
expect(r.status).toBe(200);
const b = await r.json();
expect(b.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
expect(b.recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
expect(b.user).toEqual({ id: expect.any(String), username: "alice_" + n, displayName: "Alice_" + n });
// duplicates are case-insensitive
expect((await api("/v1/signup", post({ username: ("ALICE_" + n), passwordHash: ph("x") }))).status).toBe(409); // code username_taken
// validation
for (const u of ["al", "has space", "x".repeat(21), "émile"]) expect(status(u)).toBe(400);            // invalid_input
expect((await api("/v1/signup", post({ username: uname(), passwordHash: "AAAA" }))).status).toBe(400);
// login (case-insensitive), wrong hash, unknown user
expect((await login("ALICE_" + n, ph("a"))).status).toBe(200);
expect((await login("alice_" + n, ph("wrong"))).status).toBe(401);  // invalid_credentials
expect((await login(uname(), ph("a"))).status).toBe(401);           // invalid_credentials
// me / logout
expect((await api("/v1/me", bearer(b.token))).status).toBe(200);
expect((await api("/v1/me")).status).toBe(401);                      // unauthorized
expect((await api("/v1/me", bearer("garbage"))).status).toBe(401);
await api("/v1/logout", { method: "POST", ...bearer(b.token) });
expect((await api("/v1/me", bearer(b.token))).status).toBe(401);
// hashes, not secrets, are stored
await runInDurableObject(hub(), (h: Hub) => {
  const row = h.ctx.storage.sql.exec("SELECT token_hash FROM sessions LIMIT 1").one();
  expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
});
// rate limits
// 6th signup from IP "9.9.9.9" within an hour → 429 rate_limited
// 11th failed login for one username within 15 min → 429 rate_limited
// RateLimiter: new RateLimiter(2, 1000): allow("k",0)=true, allow("k",1)=true, allow("k",2)=false, allow("k",1001)=true
```

- [ ] **Step 3: Run** `cd server && npx vitest run`. Expected: FAIL (modules missing).
- [ ] **Step 4: Implement** the Worker, Hub, util, auth, db and ratelimit, and the routes `signup`, `login`, `logout` and `me`.
  - The Hub constructor runs `migrate` inside `ctx.blockConcurrencyWhile`.
  - Password check: `sha256Hex(decodePasswordHash(b64))` compared to `pw_hash` in constant time.
  - Sessions: insert `token_hash`, `device_name` (≤ 64 chars) and timestamps from `now()`.
  - Rate limiters are Hub fields, keyed `"login:u:<username>"`, `"login:ip:<ip>"` and `"signup:<ip>"`. Only *failed* logins count toward the per-username limit.
  - If WebSocket tests later clash with `isolatedStorage`, set it to `false` in `vitest.config.ts` and rely on `uname()`.
- [ ] **Step 5: Run** `npx vitest run`. Expected: all PASS.
- [ ] **Step 6: Commit:** `feat(server): scaffold Worker + Hub with accounts and auth`.

---

### Task 2: Recovery, password change, account deletion

**Files:**
- Modify: `server/src/routes/account.ts`, `server/src/db.ts`
- Test: `server/test/recovery.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers and `Store`.
- Produces:
  - `POST /v1/recover` `{username, recoveryCode, newPasswordHash}` → `{token, recoveryCode}`
  - `POST /v1/password` `{oldHash, newHash}` → `{token}` (new session; all others revoked)
  - `POST /v1/recovery-code` `{passwordHash}` → `{recoveryCode}`
  - `DELETE /v1/me` `{passwordHash}` → `{ok:true}`
  - `Store.revokeSessions(userId: string, exceptTokenHash?: string): string[]`, which returns the revoked hashes. Task 4 uses them to close sockets.
  - `Hub.closeSessions(tokenHashes: string[]): void`, a no-op here that Task 4 implements.
  - `Store.deleteUser(userId): void`, which removes every row referencing the user (Task 3 extends it to the social tables).

- [ ] **Step 1: Write failing tests:**

```ts
const a = await signup();
// recover: case- and dash-insensitive code
const r = await post("/v1/recover", { username: a.user.username.toUpperCase(),
  recoveryCode: a.recoveryCode.replaceAll("-", "").toLowerCase(), newPasswordHash: ph("new") });
expect(r.status).toBe(200);
const rb = await r.json();
expect(rb.recoveryCode).not.toBe(a.recoveryCode);
expect((await api("/v1/me", bearer(a.token))).status).toBe(401);           // old session revoked
expect((await login(a.user.username, ph("new"))).status).toBe(200);
expect((await post("/v1/recover", { username: a.user.username, recoveryCode: a.recoveryCode,
  newPasswordHash: ph("z") })).status).toBe(401);                            // old code dead
// password change
const t2 = (await (await login(a.user.username, ph("new"))).json()).token;
expect((await post("/v1/password", { oldHash: ph("bad"), newHash: ph("n2") }, t2)).status).toBe(401);
const pc = await (await post("/v1/password", { oldHash: ph("new"), newHash: ph("n2") }, t2)).json();
expect((await api("/v1/me", bearer(rb.token))).status).toBe(401);          // other sessions revoked
expect((await api("/v1/me", bearer(pc.token))).status).toBe(200);
// regenerate recovery code
const rc = await (await post("/v1/recovery-code", { passwordHash: ph("n2") }, pc.token)).json();
expect(rc.recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
// delete
expect((await del("/v1/me", { passwordHash: ph("wrong") }, pc.token)).status).toBe(401);
expect((await del("/v1/me", { passwordHash: ph("n2") }, pc.token)).status).toBe(200);
expect((await login(a.user.username, ph("n2"))).status).toBe(401);
expect((await post("/v1/signup", { username: a.user.username, passwordHash: ph("q") })).status).toBe(200); // name is free again
// wrong recovery codes count toward the login limit: the 11th → 429
```

- [ ] **Step 2: Run** `npx vitest run test/recovery.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the four routes.
  - Recovery and password change call `revokeSessions`, then `closeSessions` (a no-op for now), then create a new session.
  - Recovery replaces `recovery_hash` with a fresh code.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all PASS.
- [ ] **Step 5: Commit:** `feat(server): recovery, password change, account deletion`.

---

### Task 3: Friends, blocks, visibility, settings, graph

**Files:**
- Create: `server/src/routes/social.ts`, `server/src/graph.ts`, `protocol/fixtures/graph.json`
- Modify: `server/src/db.ts`, `server/src/hub.ts`
- Test: `server/test/social.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `type Level = "full" | "status" | "hidden"`
  - `class ViewerGraph`:
    - `constructor(store: Store)`
    - `peopleOf(userId: string): Set<string>` (M1: friends, minus blocks in either direction)
    - `level(ownerId: string, viewerId: string): Level` (explicit row, else the owner's `default_visibility`)
    - `invalidate(): void`

    Results are cached in memory until `invalidate()` is called.
  - **Hub hooks** (no-ops here, implemented in Task 4), which routes call after every write:
    - `notifyGraphChanged(userIds: string[]): void`
    - `broadcastPresence(ownerId: string, onlyViewer?: string): void`
  - **Routes:**
    - `GET /v1/graph` → shape exactly like `protocol/fixtures/graph.json`:

      ```json
      { "me": {"id":"01J…","username":"rahul","displayName":"Rahul"},
        "settings": {"invisible": false, "defaultVisibility": "full"},
        "friends": [{"id":"…","username":"aditi","displayName":"Aditi"}],
        "incoming": [{"id":"<requestId>","user":{…},"createdAt":1766000000000}],
        "outgoing": [],
        "groups": [],
        "blocks": [],
        "visibility": {"<userId>": "status"} }
      ```
    - `POST /v1/friends/requests` `{username}` → `{status:"sent"}` | `{status:"accepted", friend:User}`
    - `POST /v1/friends/requests/:id/accept` → `{friend:User}`
    - `POST /v1/friends/requests/:id/decline` → `{ok:true}`
    - `DELETE /v1/friends/:userId`
    - `POST /v1/blocks` `{userId}`
    - `DELETE /v1/blocks/:userId`
    - `PUT /v1/visibility/:userId` `{level}`
    - `PUT /v1/settings` `{invisible?, defaultVisibility?, displayName?}` → `{settings, me}`. Turning `invisible` on sets `invisible_since = now()`. Turning it off sets it to null.

- [ ] **Step 1: Write failing tests:**

```ts
const [a, b, c] = [await signup(), await signup(), await signup()];
expect((await req(a, "nobody_" + n)).status).toBe(404);                    // not_found
expect((await req(a, a.user.username)).status).toBe(400);                  // invalid_input (self)
expect(await (await req(a, b.user.username.toUpperCase())).json()).toEqual({ status: "sent" });
expect(await (await req(a, b.user.username)).json()).toEqual({ status: "sent" }); // idempotent
expect((await graph(b)).incoming.map(r => r.user.id)).toEqual([a.user.id]);
expect((await graph(a)).outgoing.map(r => r.user.id)).toEqual([b.user.id]);
// mutual request auto-accepts
const m = await (await req(b, a.user.username)).json();
expect(m).toEqual({ status: "accepted", friend: a.user });
expect((await graph(a)).friends.map(f => f.id)).toEqual([b.user.id]);
expect((await graph(a)).outgoing).toEqual([]);
expect((await req(a, b.user.username)).status).toBe(409);                  // already_friends
// only the recipient can accept; decline lets them re-request
const rq = (await req(c, a.user.username), (await graph(a)).incoming[0]);
expect((await post(`/v1/friends/requests/${rq.id}/accept`, {}, c.token)).status).toBe(404);
await post(`/v1/friends/requests/${rq.id}/decline`, {}, a.token);
expect((await graph(a)).incoming).toEqual([]);
expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" });
// remove friend
await del(`/v1/friends/${b.user.id}`, {}, a.token);
expect((await graph(b)).friends).toEqual([]);
// block
await post("/v1/blocks", { userId: c.user.id }, a.token);                   // also drops c's pending request
expect((await graph(a)).incoming).toEqual([]);
expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" }); // silent…
expect((await graph(a)).incoming).toEqual([]);                              // …and nothing created
expect((await req(a, c.user.username)).status).toBe(409);                  // blocked_by_you
await del(`/v1/blocks/${c.user.id}`, {}, a.token);
expect((await graph(a)).blocks).toEqual([]);
// visibility (must be someone in peopleOf, else 404)
await befriend(a, b);
expect((await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token)).status).toBe(200);
expect((await graph(a)).visibility).toEqual({ [b.user.id]: "status" });
expect((await put(`/v1/visibility/${b.user.id}`, { level: "nope" }, a.token)).status).toBe(400);
expect((await put(`/v1/visibility/${c.user.id}`, { level: "full" }, a.token)).status).toBe(404);
// settings
const s = await (await put("/v1/settings", { invisible: true, defaultVisibility: "status",
  displayName: "  Ra\u0007hul " }, a.token)).json();
expect(s.settings).toEqual({ invisible: true, defaultVisibility: "status" });
expect(s.me.displayName).toBe("Rahul");
expect((await put("/v1/settings", { displayName: "x".repeat(33) }, a.token)).status).toBe(400);
// friend cap: insert 200 friendships for a fresh user via runInDurableObject, then the accept → 409 limit_reached
// request rate limit: the 51st request from one user in 24 h → 429
// delete cascades: after b deletes, a.graph has no b and no row in friendships/friend_requests/blocks/visibility/sessions mentions b.user.id
```

- [ ] **Step 2: Run** `npx vitest run test/social.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `graph.ts`, `routes/social.ts`, the Store methods, the hook stubs, and the `deleteUser` cascade for the new tables.
  - Friendships are stored with `user_a < user_b`.
  - A request to a user who blocked the sender returns `{status:"sent"}` and writes nothing.
  - Blocking removes the friendship, requests in both directions, and visibility rows in both directions.
  - **Hook calls:**

    | Change | Calls |
    |---|---|
    | request sent, declined, accepted or removed; block / unblock | `notifyGraphChanged([x, y])` |
    | visibility | `broadcastPresence(owner, viewer)` and `notifyGraphChanged([owner])` |
    | `invisible` or `defaultVisibility` | `broadcastPresence(owner)` and `notifyGraphChanged([owner])` |
    | `displayName` | `notifyGraphChanged([owner, ...peopleOf(owner)])` |
    | delete account | `notifyGraphChanged(formerPeople)` |

    Every graph write calls `graph.invalidate()`.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all PASS.
- [ ] **Step 5: Commit:** `feat(server): friends, blocks, visibility, settings, graph`.

---

### Task 4: WebSocket presence and redacted fan-out

**Files:**
- Create: `server/src/protocol.ts`, `server/src/presence.ts`, `protocol/fixtures/{client_hello,client_update,client_bye,server_snapshot,server_presence,server_refresh,server_error}.json`
- Modify: `server/src/hub.ts`, `server/src/index.ts`
- Test: `server/test/presence.test.ts`, `server/test/ws.test.ts`

**Interfaces:**
- Consumes: Task 3 `ViewerGraph`, the hooks, and `Store.revokeSessions`.
- Produces:
  - **Protocol types** (spec §6.8):
    - `ClientMsg = Hello | Update | Bye`
    - `Hello = {t:"hello", v:number, deviceId:string, state:"active"|"idle", app:string|null, idleSeconds:number}`
    - `ServerMsg = {t:"snapshot",now,people:PresenceView[]} | {t:"presence",now,p:PresenceView} | {t:"refresh"} | {t:"error",code}`
    - `PublicUser = {id, username, displayName}`
    - `PresenceView = PublicUser & {state:"online"|"idle"|"offline", app:string|null, appSince:number|null, idleSince:number|null, lastSeen:number|null}`
    - `parseClientMsg(text: string): ClientMsg`, which throws `HttpError(400,"invalid_message")`.
  - **`presence.ts`:**
    - `interface DevicePresence { deviceId: string; state: "active"|"idle"; app: string|null; appSince: number|null; lastInputAt: number }`
    - `applyUpdate(prev: DevicePresence|null, msg: {deviceId,state,app,idleSeconds}, now: number): DevicePresence`
    - `mergeDevices(devs: DevicePresence[]): Merged | null`, where `Merged = {state:"online"|"idle", app, appSince, idleSince}`
    - `redact(user: PublicUser, merged: Merged|null, o: {level: Level, invisibleSince: number|null, lastSeen: number|null}): PresenceView`
  - **WebSocket attachment:** `{ userId, tokenHash, deviceId: string|null, presence: DevicePresence|null, lastMsgAt: number, clean: boolean }`
  - **Hub:**
    - implements `notifyGraphChanged`, `broadcastPresence` and `closeSessions(tokenHashes)` (closes matching sockets with code 4001);
    - adds `snapshotFor(viewerId): PresenceView[]`;
    - adds `mergedOf(userId): Merged|null`, computed from `ctx.getWebSockets(userId)` attachments;
    - the `ping`→`pong` auto-response is set in the constructor via `setWebSocketAutoResponse`.

- [ ] **Step 1: Write failing unit tests (`presence.test.ts`):**

```ts
const d = applyUpdate(null, { deviceId: "d1", state: "active", app: "VS Code", idleSeconds: 2 }, 10_000);
expect(d).toEqual({ deviceId: "d1", state: "active", app: "VS Code", appSince: 10_000, lastInputAt: 8_000 });
expect(applyUpdate(d, { deviceId: "d1", state: "active", app: "VS Code", idleSeconds: 0 }, 20_000).appSince).toBe(10_000);
expect(applyUpdate(d, { deviceId: "d1", state: "active", app: "Chrome", idleSeconds: 0 }, 20_000).appSince).toBe(20_000);
expect(applyUpdate(null, { deviceId: "d", state: "active", app: " \u0007 ", idleSeconds: 0 }, 0).app).toBeNull();
expect(applyUpdate(null, { deviceId: "d", state: "active", app: "x".repeat(200), idleSeconds: 0 }, 0).app).toHaveLength(64);
// merge: any active device → online, app from the active device with the latest input; all idle → idle, app null, idleSince = latest input
expect(mergeDevices([])).toBeNull();
expect(mergeDevices([act("VS Code", 100), idl("Spotify", 50)])).toEqual({ state: "online", app: "VS Code", appSince: expect.any(Number), idleSince: null });
expect(mergeDevices([idl("A", 100), idl("B", 300)])).toEqual({ state: "idle", app: null, appSince: null, idleSince: 300 });
// redact
expect(redact(u, online, { level: "status", invisibleSince: null, lastSeen: null }).app).toBeNull();
expect(redact(u, online, { level: "hidden", invisibleSince: null, lastSeen: 5 })).toMatchObject({ state: "offline", lastSeen: null, app: null });
expect(redact(u, online, { level: "full", invisibleSince: 777, lastSeen: 5 })).toMatchObject({ state: "offline", lastSeen: 777 });
expect(redact(u, null, { level: "full", invisibleSince: null, lastSeen: 5 })).toMatchObject({ state: "offline", lastSeen: 5 });
// fixtures: every client fixture parses; redact(fixture input) deep-equals server_presence.json "p"
```

- [ ] **Step 2: Write failing integration tests (`ws.test.ts`).** Use the helper `connect(token) → { ws, next(): Promise<ServerMsg>, send(obj), closed: Promise<number> }`, built on `SELF.fetch("https://p.test/ws", {headers:{Upgrade:"websocket", Authorization:`Bearer ${t}`}})`.

```ts
expect((await SELF.fetch("https://p.test/ws", { headers: { Upgrade: "websocket" } })).status).toBe(401);
const x = await connect(a.token); x.send({ t: "hello", v: 2, deviceId: "d", state: "active", app: null, idleSeconds: 0 });
expect(await x.next()).toEqual({ t: "error", code: "upgrade_required" }); expect(await x.closed).toBe(4000);
const y = await connect(a.token); y.send({ t: "update", state: "active", app: null, idleSeconds: 0 });
expect(await y.next()).toEqual({ t: "error", code: "hello_required" });
// a and b are friends, c is a stranger
const B = await hello(b);                                   // first message is a snapshot
expect(B.first).toMatchObject({ t: "snapshot", people: [{ id: a.user.id, state: "offline", lastSeen: null }] });
const A = await hello(a, { app: "VS Code", idleSeconds: 2 });
expect(await B.next()).toMatchObject({ t: "presence", p: { id: a.user.id, state: "online", app: "VS Code" } });
A.send({ t: "update", state: "idle", app: "Chrome", idleSeconds: 400 });
const p = (await B.next()).p; expect(p.state).toBe("idle"); expect(p.app).toBeNull();
expect(Math.abs(p.idleSince - (Date.now() - 400_000))).toBeLessThan(5_000);
// visibility changes reach b immediately
await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token);   // b sees app null
await put(`/v1/visibility/${b.user.id}`, { level: "hidden" }, a.token);   // b sees offline, lastSeen null
await put(`/v1/visibility/${b.user.id}`, { level: "full" }, a.token);     // b sees online again
// invisible: b sees offline with lastSeen == invisibleSince; a's updates while invisible send b nothing new
// two devices: d1 active "VS Code" + d2 idle 900s "Spotify" → b sees online VS Code;
//   then d1 goes idle with idleSeconds 30 → b sees idle, idleSince ≈ now-30s
// the stranger c: its snapshot is [] and it never receives a's presence
// graph change: a sends c a request → c receives {t:"refresh"} then a snapshot;
//   c accepts → both a and c get refresh + a snapshot that contains the other
// session revocation: a changes password → a's old sockets close with 4001
```

- [ ] **Step 3: Run** `npx vitest run`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement** `protocol.ts`, `presence.ts` and the Hub's WebSocket handling.
  - **Upgrade:** authenticate, then `ctx.acceptWebSocket(server, [userId])` with the initial attachment.
  - **`webSocketMessage`:**
    - parse the message;
    - `hello`: check `v`, set `deviceId` + `presence`, send a snapshot, delete any `pending_offline` row, then recompute the merged presence and call `broadcastPresence` if the user's merged view changed;
    - `update`: requires a prior `hello`;
    - `bye`: handled in Task 5.
  - **`broadcastPresence`:** sends `redact(...)` to every hello'd socket of each viewer in `peopleOf(owner)`.
  - **`notifyGraphChanged`:** `graph.invalidate()`, then `refresh` + snapshot to every hello'd socket of each listed user.
  - Every `now` field comes from `this.now()`.
- [ ] **Step 5: Run** `npx vitest run`. Expected: all PASS.
- [ ] **Step 6: Commit:** `feat(server): WebSocket presence with server-side redaction`.

---

### Task 5: Offline lifecycle, stale sweep, hibernation restore

**Files:**
- Modify: `server/src/hub.ts`, `server/src/db.ts`
- Test: `server/test/lifecycle.test.ts`

**Interfaces:**
- Consumes: Task 4.
- Produces:
  - `Hub.alarm()`
  - `Hub.dropMemory(): void` (clears the merged/graph caches and in-memory maps; for tests)
  - `Hub.restore(): void` (rebuilds from `ctx.getWebSockets()` attachments and SQLite; also called from the constructor)
  - constants `GRACE_MS = 60_000`, `STALE_MS = 200_000`, `SWEEP_MS = 60_000`

- [ ] **Step 1: Write failing tests** (use `runInDurableObject` to set `hub.clock`, and `runDurableObjectAlarm(hub())` to fire alarms):

```ts
// clean bye → offline at once, lastSeen = now, users.last_seen written
A.send({ t: "bye" });
expect(await B.next()).toMatchObject({ p: { id: a.user.id, state: "offline", lastSeen: T } });
// unclean close → nothing for 60 s; then offline with lastSeen = disconnect time
A.ws.close(1006); setClock(T + 59_000); await runDurableObjectAlarm(hub()); expect(B.pending()).toBe(0);
setClock(T + 61_000); await runDurableObjectAlarm(hub());
expect(await B.next()).toMatchObject({ p: { state: "offline", lastSeen: T } });
// reconnecting within the grace: no offline is sent, and the pending_offline row is deleted
// stale: no message and no auto-response for 201 s → the sweep closes the socket, then grace, then offline
// hibernation: after dropMemory() and restore(), a new viewer's snapshot still shows a online with "VS Code",
//   and a pending_offline deadline still fires
// invisible since t1, then disconnected at t2 → any presence b gets for a has lastSeen == t1
// promise guard: no column named app/state/idle* exists in any table (query pragma_table_info for every table in sqlite_master)
// idle hub: once no sockets and no pending rows remain, await ctx.storage.getAlarm() === null
```

- [ ] **Step 2: Run** `npx vitest run test/lifecycle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **`bye`:** set `clean = true`, close 1000, recompute presence. If the user has no devices left, write `last_seen = now` and broadcast.
  - **`webSocketClose` / `webSocketError` when not clean:**
    - if devices remain, recompute;
    - otherwise insert `pending_offline(user, now + GRACE_MS, now)` and schedule the alarm.
  - **`alarm()`:**
    1. Sweep the sockets whose newest of `lastMsgAt` and `ctx.getWebSocketAutoResponseTimestamp(ws)` is more than `STALE_MS` old: close them with 4002 and treat them as unclean.
    2. Expire due `pending_offline` rows. For each, set `last_seen = disconnected_at`, delete the row, and broadcast.
    3. Reschedule to the earlier of `now + SWEEP_MS` (only if sockets exist) and the next deadline. If neither applies, set no alarm.
  - The offline view's `lastSeen` honours the invisible rule.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all PASS.
- [ ] **Step 5: Commit:** `feat(server): offline grace, stale sweep, hibernation restore`.

---

### Task 6: Fake-friend tool and Argon2 fixture

**Files:**
- Create: `tools/fake-friend/{package.json,lib.mjs,index.mjs}`, `tools/fake-friend/test/prehash.test.mjs`, `protocol/fixtures/argon2.json`

**Interfaces:**
- Consumes: the server REST and WebSocket API (Tasks 1–5).
- Produces:
  - `prehash(username: string, password: string): Promise<string>` in `lib.mjs`, via `hash-wasm` `argon2id({ password, salt, parallelism: 1, iterations: 3, memorySize: 65536, hashLength: 32, outputType: "binary" })`, base64.
  - The CLI:

    ```
    node tools/fake-friend/index.mjs --server http://127.0.0.1:8787 --username alice --password alice-pass-123
         [--befriend <username>:<password>] [--script cycle|idle|static] [--interval 20] [--app "VS Code"]
    ```

    - It signs up, or logs in if the name is taken.
    - `--befriend` logs in as the other user too, sends the request from the fake and accepts it as the other user.
    - It connects over WebSocket with the `ws` package and an `Authorization` header.
    - **Scripts:**
      - `cycle` rotates `["VS Code","Google Chrome","Spotify","War Thunder","Figma"]` every `--interval` seconds;
      - `idle` stays active for 30 s, then goes idle with growing `idleSeconds`;
      - `static` sends `--app` once.
    - It prints one line per received presence: `[alice] sees omansh_dev: online · Calculator` (or `idle 2m`, `offline (last seen 14:03)`).
  - `protocol/fixtures/argon2.json`:

    ```json
    [{"username":"Alice_1","password":"correct horse battery staple","hashB64":"…"},
     {"username":"alice_1","password":"correct horse battery staple","hashB64":"<same as above>"},
     {"username":"bob","password":"pässwörd-ünïcode 🙂","hashB64":"…"}]
    ```

- [ ] **Step 1: Write a failing test.** In `prehash.test.mjs` (`node --test`), every fixture entry satisfies `await prehash(u, p) === hashB64`, the first two hashes are equal, and each hash decodes to 32 bytes.
- [ ] **Step 2: Implement `lib.mjs`.** Generate the fixture values with it once and write `argon2.json`. Rust is checked against the same file in Task 8.
- [ ] **Step 3: Run** `cd tools/fake-friend && node --test`. Expected: PASS.
- [ ] **Step 4: Implement `index.mjs`.** Reconnect if the socket closes. On SIGINT, send `bye`.
- [ ] **Step 5: Smoke test.**
  - Run `cd server && npx wrangler dev --port 8787` in the background.
  - Run `node tools/fake-friend/index.mjs --username bob_ff --password bob-pass-1234 --script static --app Figma` in the background.
  - Run `node tools/fake-friend/index.mjs --username alice_ff --password alice-pass-123 --befriend bob_ff:bob-pass-1234 --script cycle --interval 5`.

  Expected: bob's output shows `[bob_ff] sees alice_ff: online · VS Code`, then `Google Chrome` about 5 s later. Ctrl-C on alice prints `offline` on bob at once. Stop both by PID.
- [ ] **Step 6: Commit:** `feat(tools): fake-friend CLI and shared argon2 fixture`.

---

### Task 7: Tauri app scaffold and protocol types

**Files:**
- Create: `app/package.json`, `app/vite.config.ts`, `app/tsconfig.json`, `app/ui/dashboard.html`, `app/ui/src/main.tsx` (placeholder "Porchlight" heading), `app/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,Info.plist,capabilities/default.json}`, `app/src-tauri/src/{main.rs,lib.rs,constants.rs,protocol.rs}`, `app/src-tauri/icons/*`
- Test: unit tests inside `protocol.rs`

**Interfaces:**
- Produces:
  - **`protocol.rs`:** serde types matching the server exactly.
    - `ClientMsg` (`#[serde(tag="t")]`: `Hello{v,device_id,state,app,idle_seconds}`, `Update{state,app,idle_seconds}`, `Bye`). Fields are camelCase on the wire.
    - `ServerMsg` (`Snapshot{now,people}`, `Presence{now,p}`, `Refresh`, `Error{code}`)
    - `PresenceView`
    - `DeviceState{Active,Idle}`
    - `ViewState{Online,Idle,Offline}`
    - `User{id,username,display_name}`
    - `FriendRequest{id,user,created_at}`
    - `ServerSettings{invisible,default_visibility}`
    - `Visibility{Full,Status,Hidden}` (lowercase on the wire)
    - `Graph{me,settings,friends,incoming,outgoing,groups: Vec<serde_json::Value>,blocks,visibility: HashMap<String,Visibility>}`
  - **`constants.rs`:** `APP_HOLD_MS=3_000`, `IDLE_SAMPLE_MS=10_000`, `DEFAULT_IDLE_SECS=300`, `HEARTBEAT_SECS=90`, `PONG_TIMEOUT_SECS=20`, `BACKOFF_CAP_SECS=60`, `PROTOCOL_VERSION=1`, and `DEFAULT_SERVER = option_env!("PORCHLIGHT_DEFAULT_SERVER").unwrap_or("http://127.0.0.1:8787")`.
  - **`lib.rs`:** `pub fn run()`:
    - plugins autostart (`MacosLauncher::LaunchAgent`) and single-instance (callback empty for now);
    - setup sets `ActivationPolicy::Accessory` and creates the tray icon (template icon `icons/tray-online.png`, `icon_as_template(true)`) with a menu holding only "Quit";
    - `RunEvent::ExitRequested { code: None, api, .. }` → `api.prevent_exit()`.
  - **`tauri.conf.json`:**
    - `productName` "Porchlight", `identifier` "app.porchlight.desktop";
    - `app.windows: []`;
    - `build.devUrl` `http://localhost:1420`, `frontendDist` `../dist`;
    - `bundle.macOS.signingIdentity` `"-"`, `minimumSystemVersion` `"12.0"`;
    - `Info.plist` with `LSUIElement` = true.

- [ ] **Step 1: Toolchain.** If `cargo` is missing, run `brew install rustup && rustup default stable`. Check with `cargo --version` and `xcode-select -p`; both must print without error.
- [ ] **Step 2: Scaffold** the files above.
  - npm deps: `react`, `react-dom`, `@tauri-apps/api@^2`, `@tauri-apps/plugin-autostart`.
  - npm dev deps: `@tauri-apps/cli@^2`, `vite`, `@vitejs/plugin-react`, `typescript`, `vitest`, `jsdom`, `@testing-library/react`.
  - Vite: root `ui`, input `ui/dashboard.html`, `build.outDir` `../dist`, port 1420 with `strictPort`.
  - Tray icons are monochrome 44×44 PNGs, `tray-online.png` / `tray-invisible.png` / `tray-paused.png` (a small lamp glyph: filled / outline / outline with a slash). The app icon comes from `npx tauri icon` on a 1024×1024 PNG.
- [ ] **Step 3: Write a failing test** in `protocol.rs`: for each of the 7 message fixtures and `graph.json` (via `include_str!("../../../protocol/fixtures/…")`), deserialise into the matching type, serialise back, and assert `serde_json::Value` equality with the original.
- [ ] **Step 4: Run** `cd app/src-tauri && cargo test protocol`. Expected: FAIL until the types exist, then PASS.
- [ ] **Step 5: Verify.**
  - Run `cd app && npm run tauri dev` in the background.
  - Expected: a lamp icon in the menu bar, no Dock icon, the Quit item exits the process.
  - Stop it by PID.
- [ ] **Step 6: Commit:** `feat(app): Tauri scaffold with tray and protocol types`.

---

### Task 8: Client crypto, session file, local settings, app names

**Files:**
- Create: `app/src-tauri/src/{crypto.rs,session.rs,settings.rs,names.rs,names.json}`
- Test: unit tests in each file

**Interfaces:**
- Produces:
  - **`crypto::prehash(username: &str, password: &str) -> String`** (Argon2id per Global Constraints, standard base64)
  - **`session`:**
    - `Session { server: String, username: String, user_id: String, token: String }`
    - `load(dir: &Path) -> Option<Session>`
    - `save(dir: &Path, s: &Session) -> io::Result<()>`: writes `session.json` with mode 0600, atomically (tmp file + rename)
    - `clear(dir: &Path) -> io::Result<()>`
  - **`settings`:**
    - `LocalSettings` fields:
      - `server_url: String` (default `DEFAULT_SERVER`)
      - `device_id: String` (random UUID v4 on first load)
      - `idle_threshold_secs: u64` (300)
      - `exclusions: Vec<String>`
      - `never_idle: Vec<String>` (default = `Names::builtin().never_idle_defaults`)
      - `name_overrides: HashMap<String,String>`
      - `recent_apps: Vec<String>`
      - `paused: bool`
    - `LocalSettings::load(dir) -> LocalSettings`: a missing file gives defaults. A corrupt file is renamed to `settings.json.bad` and defaults are used.
    - `save(&self, dir) -> io::Result<()>` (atomic)
    - `LocalSettingsPatch` holds every field as `Option`, except `device_id` and `recent_apps`.
    - `apply(&mut self, p: LocalSettingsPatch)`:
      - clamps the idle threshold to 60..=3600;
      - lists are trimmed, deduplicated case-insensitively (first spelling wins), and capped at 100 entries of ≤ 64 chars.
    - `add_recent_app(&mut self, name: &str) -> bool`: most-recently-used first, max 50. Returns `true` only when the name was not already present, which is the cue to save.
  - **`names`:**
    - `Names::builtin() -> Names`, parsed from `include_str!("names.json")` = `{"apps": {id_or_name: display}, "neverIdle": [..]}`
    - `display_name(&self, id: &str, raw_name: &str, overrides: &HashMap<String,String>) -> Option<String>`
    - `never_idle_defaults: Vec<String>`

- [ ] **Step 1: Write failing tests:**

```rust
// crypto: every entry in argon2.json → prehash(u, p) == hashB64
// session
save(dir, &s)?; assert_eq!(fs::metadata(dir.join("session.json"))?.permissions().mode() & 0o777, 0o600);
assert_eq!(load(dir), Some(s)); fs::write(dir.join("session.json"), "{oops")?; assert_eq!(load(dir), None);
// settings
let d = LocalSettings::load(empty_dir); assert_eq!(d.idle_threshold_secs, 300); assert!(!d.device_id.is_empty());
fs::write(p, "nope")?; LocalSettings::load(dir); assert!(dir.join("settings.json.bad").exists());
s.apply(LocalSettingsPatch { idle_threshold_secs: Some(5), exclusions: Some(vec![" Spotify ".into(), "spotify".into()]), ..Default::default() });
assert_eq!(s.idle_threshold_secs, 60); assert_eq!(s.exclusions, vec!["Spotify"]);
assert!(s.add_recent_app("VS Code")); assert!(!s.add_recent_app("VS Code")); assert_eq!(s.recent_apps[0], "VS Code");
// names
assert_eq!(n.display_name("com.microsoft.VSCode", "Code", &none), Some("VS Code".into()));
assert_eq!(n.display_name("aces.exe", "aces", &none), Some("War Thunder".into()));
assert_eq!(n.display_name("com.microsoft.VSCode", "Code", &map([("Code", "Editor")])), Some("Editor".into()));
assert_eq!(n.display_name("com.unknown.SomeApp", "", &none), Some("SomeApp".into()));
assert_eq!(n.display_name("tool.exe", "", &none), Some("tool".into()));
assert_eq!(n.display_name("", " \u{7} ", &none), None);
```

- [ ] **Step 2: Run** `cargo test crypto session settings names`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **`display_name` precedence:**
    1. `overrides[id]`
    2. `overrides[raw_name]`
    3. `apps[id]`
    4. `apps[raw_name]`
    5. the cleaned `raw_name`
    6. the last `.`-component of `id`, or the file stem if `id` ends in `.exe`

    The result is cleaned (control characters stripped, trimmed, ≤ 64 chars); empty → `None`.
  - **`names.json`** seeds at least VS Code, Chrome, Safari, Firefox, Arc, Slack, Discord, Spotify, Figma, Photoshop, Premiere Pro, After Effects, DaVinci Resolve, Terminal, iTerm2, Xcode, Steam, War Thunder (`aces.exe`), Zoom and Notion, by bundle id and by exe name.
  - **`neverIdle`** seeds VLC, IINA, QuickTime Player, Netflix, YouTube, Steam, War Thunder and Zoom.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(app): prehash, session file, local settings, app names`.

---

### Task 9: Presence state machine

**Files:**
- Create: `app/src-tauri/src/presence.rs`
- Test: unit tests in `presence.rs`

**Interfaces:**
- Consumes: `protocol::DeviceState` and `constants::APP_HOLD_MS`.
- Produces:

```rust
pub struct MachineConfig { pub idle_threshold_secs: u64, pub exclusions: Vec<String>, pub never_idle: Vec<String>, pub paused: bool }
#[derive(Clone, Debug, PartialEq)] pub struct Outgoing { pub state: DeviceState, pub app: Option<String>, pub idle_seconds: u64 }
pub struct PresenceMachine;
impl PresenceMachine {
    pub fn new(cfg: MachineConfig) -> Self;
    pub fn set_config(&mut self, cfg: MachineConfig) -> Option<Outgoing>;
    pub fn app_changed(&mut self, name: String, now_ms: u64);
    pub fn screen_locked(&mut self, locked: bool, now_ms: u64) -> Option<Outgoing>;
    pub fn tick(&mut self, now_ms: u64, os_idle_secs: u64, fullscreen: bool) -> Option<Outgoing>;
    pub fn next_deadline(&self) -> Option<u64>;   // ms at which a pending app becomes committable
    pub fn current(&self) -> Outgoing;             // the effective state now, used for hello
    pub fn committed_app(&self) -> Option<&str>;   // raw committed name, before exclusion/pause
}
```

**Rules:**
- A pending app commits on the first `tick` at or after `changed_at + APP_HOLD_MS`.
- Switching back to the committed app cancels the pending one.
- The *effective app* is `None` if paused or if the committed app matches an exclusion (case-insensitive); otherwise it is the committed app.
- **State:**
  - Idle if locked.
  - Otherwise idle if `os_idle ≥ threshold`, the window is not fullscreen, and the committed app is not on the never-idle list (case-insensitive).
  - Otherwise active.
- `idle_seconds` = `os_idle`, or while locked `max(os_idle, (now − locked_at)/1000)`.
- **Emit** an `Outgoing` only when `(state, effective app)` differs from the last emitted pair. A change in `idle_seconds` alone never emits.
- `screen_locked(false)` returns `None`; the caller ticks right after.

- [ ] **Step 1: Write failing tests** (threshold 300 unless noted):

```rust
m.app_changed("VS Code".into(), 0);
assert_eq!(m.next_deadline(), Some(3_000));
assert_eq!(m.tick(2_999, 0, false), None);
assert_eq!(m.tick(3_000, 0, false), Some(out(Active, Some("VS Code"), 0)));
// quick switch: only the held app is sent
m.app_changed("A".into(), 10_000); m.app_changed("B".into(), 11_000);
assert_eq!(m.tick(13_500, 0, false), None); assert_eq!(m.tick(14_000, 0, false), Some(out(Active, Some("B"), 0)));
// bouncing back to the committed app cancels
m.app_changed("C".into(), 20_000); m.app_changed("B".into(), 21_000); assert_eq!(m.tick(30_000, 0, false), None);
// idle and back
assert_eq!(m.tick(40_000, 299, false), None);
assert_eq!(m.tick(50_000, 300, false), Some(out(Idle, Some("B"), 300)));
assert_eq!(m.tick(60_000, 310, false), None);                     // idle_seconds alone never emits
assert_eq!(m.tick(70_000, 3, false), Some(out(Active, Some("B"), 3)));
// fullscreen and never-idle (case-insensitive) stay active
assert_eq!(m.tick(80_000, 900, true), None);
// with never_idle ["vlc"] and committed "VLC": tick(…, 900, false) → None
// lock: emits idle at once and stays idle on stray input; unlock + tick → active
assert_eq!(m.screen_locked(true, 100_000), Some(out(Idle, Some("B"), 0)));
assert_eq!(m.tick(110_000, 0, false), None);
assert_eq!(m.screen_locked(false, 120_000), None);
assert_eq!(m.tick(120_000, 0, false), Some(out(Active, Some("B"), 0)));
// exclusions and pause hide the app; undoing them re-emits
assert_eq!(m.set_config(cfg_excl(&["b"])), Some(out(Active, None, 0)));
assert_eq!(m.set_config(cfg_default()), Some(out(Active, Some("B"), 0)));
assert_eq!(m.set_config(cfg_paused()), Some(out(Active, None, 0)));
m.app_changed("Z".into(), 200_000); assert_eq!(m.tick(203_000, 0, false), None); // paused: effective app is unchanged
assert_eq!(m.committed_app(), Some("Z"));
```

- [ ] **Step 2: Run** `cargo test presence`. Expected: FAIL.
- [ ] **Step 3: Implement** `PresenceMachine`.
- [ ] **Step 4: Run** `cargo test presence`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(app): presence state machine`.

---

### Task 10: macOS detection

**Files:**
- Create: `app/src-tauri/src/detect/{mod.rs,macos.rs,other.rs}`, `app/src-tauri/src/bin/probe.rs`
- Modify: `app/src-tauri/Cargo.toml` (macOS-only deps: `objc2`, `objc2-foundation`, `objc2-app-kit`, `block2`, plus `core-graphics`/`core-foundation` or `objc2-core-graphics` for the window list and idle time)

**Interfaces:**
- Produces:

```rust
#[derive(Debug, Clone, PartialEq)]
pub enum DetectEvent { AppChanged { id: String, name: String, pid: i32 }, ScreenLocked, ScreenUnlocked, WillSleep, DidWake }
pub trait Platform: Send + Sync {
    /// Must be called on the main thread. Emits AppChanged for the current frontmost app immediately.
    fn start(&self, tx: tokio::sync::mpsc::UnboundedSender<DetectEvent>);
    fn idle_seconds(&self) -> u64;
    fn is_fullscreen(&self, pid: i32) -> bool;
}
pub fn platform() -> std::sync::Arc<dyn Platform>;   // macos::MacPlatform, or other::NullPlatform elsewhere
#[derive(Clone, Copy)] pub struct Rect { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }
pub fn covers_display(windows: &[Rect], displays: &[Rect]) -> bool;   // pure, tolerance 1.0 pt
```

**macOS sources (spec §6.2):**
- the `NSWorkspace` notification centre: did-activate-application, will-sleep and did-wake;
- `NSDistributedNotificationCenter`: `com.apple.screenIsLocked` / `com.apple.screenIsUnlocked`;
- idle: `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState = 1, kCGAnyInputEventType = 0xFFFFFFFF)`;
- fullscreen: `CGWindowListCopyWindowInfo(OnScreenOnly | ExcludeDesktopElements)`, filtered to `kCGWindowOwnerPID == pid && kCGWindowLayer == 0`, with bounds compared to the active displays' `CGDisplayBounds`. Never read `kCGWindowName`.

Keep the observer tokens alive for the life of the process. `id` = bundle identifier (or `""`), `name` = `localizedName` (or `""`).

- [ ] **Step 1: Write a failing test** for `covers_display`:

```rust
let d = [Rect { x: 0., y: 0., w: 1512., h: 982. }, Rect { x: 1512., y: 0., w: 1920., h: 1080. }];
assert!(covers_display(&[Rect { x: 0., y: 0., w: 1512., h: 982. }], &d));            // true fullscreen
assert!(!covers_display(&[Rect { x: 0., y: 33., w: 1512., h: 949. }], &d));          // zoomed, below the menu bar
assert!(covers_display(&[Rect { x: 1512., y: 0., w: 1920.5, h: 1080. }], &d));       // 2nd display, within tolerance
assert!(!covers_display(&[], &d));
```

- [ ] **Step 2: Run** `cargo test detect`. Expected: FAIL. Then implement `covers_display` and `NullPlatform`. Run again: PASS.
- [ ] **Step 3: Implement `MacPlatform` and the probe.** `probe.rs` (macOS only):
  - calls `platform().start(tx)` on the main thread;
  - spawns a thread that prints every event, plus `idle=<n>s fullscreen=<bool>` every 5 s, for 60 s;
  - runs `CFRunLoopRun()` on the main thread.
- [ ] **Step 4: Verify.**
  - Run `cargo run --bin probe` in the background.
  - Run `open -a Calculator`, then after 2 s `open -a Finder`.
  - Expected:
    - the output contains `AppChanged { id: "com.apple.calculator", name: "Calculator", .. }` and then Finder;
    - the idle value increases while untouched;
    - **no macOS permission prompt appears**.
  - Stop it by PID.
  - Lock, sleep and fullscreen are checked by the user in Task 14.
- [ ] **Step 5: Commit:** `feat(app): event-driven macOS app, idle, lock and sleep detection`.

---

### Task 11: REST client and WebSocket session

**Files:**
- Create: `app/src-tauri/src/{api.rs,ws.rs}`
- Modify: `Cargo.toml` (`reqwest` with `json` + `rustls-tls`, no default features; `tokio-tungstenite` with `rustls-tls-webpki-roots`; `futures-util`; `rand`; dev: `tokio` test-util)

**Interfaces:**
- Consumes: `protocol.rs` and `constants.rs`.
- Produces:

```rust
pub enum ApiError { Http { status: u16, code: String, message: String }, Network(String) }
pub fn parse_error(status: u16, body: &str) -> ApiError;
pub struct AuthResp { pub token: String, pub user: User, pub recovery_code: Option<String> }
pub struct Api;   // reqwest client, 10 s timeout
impl Api {
  pub fn new(base: &str, token: Option<String>) -> Self;
  pub async fn health(&self, timeout: Duration) -> Result<(), ApiError>;
  pub async fn signup(&self, username: &str, password_hash: &str) -> Result<AuthResp, ApiError>;
  pub async fn login(&self, username: &str, password_hash: &str, device_name: &str) -> Result<AuthResp, ApiError>;
  pub async fn logout(&self) -> Result<(), ApiError>;
  pub async fn me(&self) -> Result<User, ApiError>;
  pub async fn recover(&self, username: &str, code: &str, new_hash: &str) -> Result<AuthResp, ApiError>;
  pub async fn change_password(&self, old_hash: &str, new_hash: &str) -> Result<String /*token*/, ApiError>;
  pub async fn regen_recovery_code(&self, password_hash: &str) -> Result<String, ApiError>;
  pub async fn delete_account(&self, password_hash: &str) -> Result<(), ApiError>;
  pub async fn graph(&self) -> Result<Graph, ApiError>;
  pub async fn send_friend_request(&self, username: &str) -> Result<serde_json::Value, ApiError>;
  pub async fn accept_request(&self, id: &str) -> Result<(), ApiError>;
  pub async fn decline_request(&self, id: &str) -> Result<(), ApiError>;
  pub async fn remove_friend(&self, user_id: &str) -> Result<(), ApiError>;
  pub async fn block(&self, user_id: &str) -> Result<(), ApiError>;
  pub async fn unblock(&self, user_id: &str) -> Result<(), ApiError>;
  pub async fn set_visibility(&self, user_id: &str, level: Visibility) -> Result<(), ApiError>;
  pub async fn update_settings(&self, patch: serde_json::Value) -> Result<(ServerSettings, User), ApiError>;
}
pub enum WsCmd { Send(ClientMsg), Bye, ReconnectNow, Shutdown }
pub enum WsEvent { Connected, Disconnected, AuthFailed, Server(ServerMsg) }
pub struct WsConfig { pub heartbeat: Duration, pub pong_timeout: Duration }   // default 90 s / 20 s
pub fn ws_url(server: &str) -> String;
pub fn backoff_delay(attempt: u32, jitter: f64) -> Duration;   // jitter in [0,1]
pub fn spawn_session(url: String, token: String, cfg: WsConfig) -> (UnboundedSender<WsCmd>, UnboundedReceiver<WsEvent>);
```

**Session rules:**
- **Connect:** send the `Authorization` header on the upgrade, with a 10 s connect timeout.
- **Connected:** emit `Connected` and reset `attempt` to 0.
- **Heartbeat:** if nothing was sent for `heartbeat`, send the text `ping`. Without a text `pong` within `pong_timeout`, drop the connection.
- **On drop:** emit `Disconnected`, sleep `backoff_delay(attempt++, rand)`, then reconnect.
- **HTTP 401 on upgrade:** emit `AuthFailed` and stop for good.
- **`Bye`:** send `{"t":"bye"}`, close, then idle until `ReconnectNow`.
- **`ReconnectNow`:** skips any backoff sleep.

- [ ] **Step 1: Write failing tests:**

```rust
assert_eq!(ws_url("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/ws");
assert_eq!(ws_url("https://x.workers.dev/"), "wss://x.workers.dev/ws");
assert_eq!(backoff_delay(0, 0.5), Duration::from_secs(1));
assert_eq!(backoff_delay(1, 0.5), Duration::from_secs(2));
assert_eq!(backoff_delay(9, 0.5), Duration::from_secs(60));
assert_eq!(backoff_delay(0, 0.0), Duration::from_millis(800));
assert_eq!(backoff_delay(9, 1.0), Duration::from_secs(72));
assert!(matches!(parse_error(409, r#"{"error":{"code":"username_taken","message":"…"}}"#),
                 ApiError::Http { status: 409, ref code, .. } if code == "username_taken"));
assert!(matches!(parse_error(502, "<html>"), ApiError::Http { status: 502, ref code, .. } if code == "http_502"));
```

  Plus mock-server tests in `ws.rs`, using an in-process `tokio_tungstenite::accept_hdr_async` on 127.0.0.1:0 with `WsConfig { heartbeat: 200ms, pong_timeout: 100ms }`:
  - the mock sees `Authorization: Bearer tok`;
  - `Send(Hello)` arrives as JSON with `"t":"hello"`;
  - the mock sends snapshot JSON → `WsEvent::Server(ServerMsg::Snapshot{..})`;
  - the mock never answers `ping` → the client reconnects (the mock accepts a 2nd connection within 2 s);
  - the mock rejects the upgrade with 401 → `AuthFailed`, and no 2nd attempt within 1.5 s;
  - `Bye` → the mock receives `{"t":"bye"}` then a close, and no reconnect until `ReconnectNow`.
- [ ] **Step 2: Run** `cargo test api ws`. Expected: FAIL.
- [ ] **Step 3: Implement** `api.rs` and `ws.rs`.
- [ ] **Step 4: Run** `cargo test`. Expected: PASS.
- [ ] **Step 5: Live check.**
  - Run `#[ignore]` test `api_roundtrip_local` against `wrangler dev` with `cargo test -- --ignored api_roundtrip_local`.
  - It signs up two users, sends a request, accepts it, and checks each user's graph lists the other. Expected: PASS.
- [ ] **Step 6: Commit:** `feat(app): REST client and resilient WebSocket session`.

---

### Task 12: Core loop and tray menu

**Files:**
- Create: `app/src-tauri/src/{core.rs,tray_model.rs,tray.rs}`
- Modify: `app/src-tauri/src/lib.rs`
- Test: unit tests in `tray_model.rs`

**Interfaces:**
- Consumes: Tasks 8–11.
- Produces:
  - **UI state** (serde camelCase; it is also the JSON the dashboard receives):

    ```rust
    pub enum Connection { SignedOut, Connecting, Online, Offline }
    pub struct OwnUi { pub state: DeviceState, pub app: Option<String>, pub paused: bool, pub invisible: bool }
    pub struct PersonUi { pub user: User, pub presence: PresenceView, pub line: String, pub visibility: Visibility, pub is_friend: bool }
    pub struct UiState { pub signed_in: bool, pub server: String, pub me: Option<User>, pub connection: Connection, pub own: OwnUi,
                         pub people: Vec<PersonUi>, pub incoming: Vec<FriendRequest>, pub outgoing: Vec<FriendRequest>,
                         pub blocks: Vec<User>, pub default_visibility: Visibility, pub server_now_ms: u64 }
    ```

  - **`tray_model.rs`** (pure):

    ```rust
    pub fn fmt_dur(ms: u64) -> String;
    pub fn status_line(p: &PresenceView, server_now_ms: u64) -> String;
    pub fn header(s: &UiState) -> String;
    pub enum TrayIcon { Online, Invisible, Paused }
    pub struct Row { pub id: String, pub label: String }
    pub struct Section { pub title: String, pub rows: Vec<Row>, pub more: Vec<Row>, pub offline: Vec<Row> }
    pub struct MenuModel { pub header: String, pub title: Option<String>, pub icon: TrayIcon, pub sections: Vec<Section>,
                           pub share_on: bool, pub invisible_on: bool, pub signed_in: bool }
    pub fn menu_model(s: &UiState) -> MenuModel;
    ```

  - **`tray.rs`:**
    - `Tray::new(app: &AppHandle, on: impl Fn(TrayAction) + Send + Sync + 'static) -> tauri::Result<Tray>`
    - `Tray::render(&self, m: &MenuModel) -> tauri::Result<()>`
    - `enum TrayAction { OpenPerson(String), ToggleShare, ToggleInvisible, Open, Quit }`
    - Menu item ids: `person:<id>`, `toggle:share`, `toggle:invisible`, `open`, `quit`, plus disabled ids `header` and `section:<n>`, and submenus `offline:<n>` / `more:<n>`.
    - `render` rebuilds the menu only when the ordered id list changes. Otherwise it calls `set_text` / `set_checked` in place, `set_title`, and swaps the icon.
  - **`core.rs`:**
    - `pub enum CoreCmd { SignedIn(Session), SignedOut, SettingsChanged(LocalSettings), RefreshGraph, SetInvisible(bool), Quit }`
    - `pub struct CoreHandle { pub tx: UnboundedSender<CoreCmd>, pub state: Arc<Mutex<UiState>> }`
    - `pub fn start(app: AppHandle, platform: Arc<dyn Platform>, settings: LocalSettings, session: Option<Session>) -> CoreHandle`
    - It emits the Tauri event `"state-changed"` with `UiState` to all webviews and re-renders the tray on every change and every 60 s.
    - It calls `window::open_dashboard(&app, "#/welcome")` when signed out at launch or on `AuthFailed`. That function is defined in Task 13; until then use a stub in `lib.rs`.

**Line formats:**
- **`fmt_dur`:** `<60 s → "<1m"`, `<60 m → "{m}m"`, `<24 h → "{h}h"`, else `"{d}d"`.
- **`status_line`:**
  - online + app → `"{app} · {dur}"`, without `" · <1m"`;
  - online without an app → `"Online"`;
  - idle → `"Idle {dur since idleSince}"`;
  - offline with `lastSeen` → `"{dur} ago"`, or `"just now"` under 1 min;
  - offline without `lastSeen` → `"Offline"`.
- **Row label:** `"{glyph} {displayName} — {status_line}"`, where the glyph is ● online, ◐ idle, ○ offline.
- **Sections:** M1 has a single section, "Friends".
- **Order:** online people sorted by display name (case-insensitive), then idle people by name. The first 15 go in `rows` and the rest in `more`. Offline people are sorted by `lastSeen` descending, with null last.
- **`title`:** the count of people online or idle, or `None` when 0.
- **Header:**

  | Situation | Header |
  |---|---|
  | signed out | `"Not signed in"` |
  | connecting | `"You — Connecting…"` |
  | invisible (takes precedence) | `"You — Invisible"` |
  | idle | `"You — Idle"` |
  | paused | `"You — Online · sharing paused"` |
  | online with an app | `"You — Online · {app}"` |
  | online without an app | `"You — Online"` |
- **Icon:** Invisible if invisible, else Paused if paused, else Online.

**Core loop** (one tokio task, `tokio::select!` over):
- **Detect events:**
  - `AppChanged` → `names.display_name` → `machine.app_changed`; if `settings.add_recent_app` returns `true`, save settings;
  - lock / unlock → `machine.screen_locked`, then tick;
  - `WillSleep` → `WsCmd::Bye`;
  - `DidWake` → `ReconnectNow`, then tick.
- **WebSocket events:**
  - `Connected` → send `Hello{v:1, device_id, ..machine.current()}` and set connection Online;
  - `Snapshot` → replace people;
  - `Presence` → upsert, and set `server_now_ms` from `now` (keep the offset `now − local_now` and apply it when formatting);
  - `Refresh` → `api.graph()`;
  - `AuthFailed` → clear the session and go signed out;
  - `Disconnected` → connection Offline.
- **Timer:** sleep until the earlier of the next 10 s idle sample and `machine.next_deadline()`, then call `machine.tick(now, platform.idle_seconds(), platform.is_fullscreen(front_pid))`. A `Some` result is sent as `Update`.
- **Re-render:** a 60 s interval.
- **`CoreCmd`s:**
  - `SettingsChanged` → `machine.set_config`, sending any `Outgoing`;
  - `Quit` → `Bye`, wait ≤ 500 ms, `app.exit(0)`.

**`lib.rs` wiring at setup:**
1. Load settings and the session from `app.path().app_config_dir()`.
2. Call `platform().start(tx)` on the main thread.
3. Call `core::start`.
4. Create the `Tray` with actions mapped:
   - `ToggleShare` flips `paused`, saves, and sends `SettingsChanged`;
   - `ToggleInvisible` → `CoreCmd::SetInvisible`, which calls `api.update_settings({"invisible":b})`;
   - `Open` / `OpenPerson` → dashboard;
   - `Quit` → `CoreCmd::Quit`.
5. Make the `CoreHandle` available with `app.manage(handle)`.

- [ ] **Step 1: Write failing tests** in `tray_model.rs`:

```rust
assert_eq!(fmt_dur(30_000), "<1m"); assert_eq!(fmt_dur(12 * 60_000), "12m");
assert_eq!(fmt_dur(2 * 3_600_000), "2h"); assert_eq!(fmt_dur(3 * 86_400_000), "3d");
let now = 1_766_000_000_000;
assert_eq!(status_line(&online("VS Code", now - 2 * 3_600_000), now), "VS Code · 2h");
assert_eq!(status_line(&online("Spotify", now - 20_000), now), "Spotify");
assert_eq!(status_line(&online_no_app(), now), "Online");
assert_eq!(status_line(&idle(now - 12 * 60_000), now), "Idle 12m");
assert_eq!(status_line(&offline(Some(now - 3 * 3_600_000)), now), "3h ago");
assert_eq!(status_line(&offline(Some(now - 10_000)), now), "just now");
assert_eq!(status_line(&offline(None), now), "Offline");
let m = menu_model(&state_with(&[("rahul","VS Code"),("aditi","idle"),("sam","offline")]));
assert_eq!(m.sections[0].title, "Friends");
assert_eq!(m.sections[0].rows[0].label, "● rahul — VS Code · 2h");
assert_eq!(m.sections[0].rows[1].label, "◐ aditi — Idle 12m");
assert_eq!(m.sections[0].offline[0].label, "○ sam — 3h ago");
assert_eq!(m.title.as_deref(), Some("2"));
assert_eq!(header(&own_online("VS Code")), "You — Online · VS Code");
assert_eq!(header(&own_paused()), "You — Online · sharing paused");
assert_eq!(header(&own_invisible_and_idle()), "You — Invisible");
// 20 online → 15 rows + 5 in more; 0 online → title None; signed out → header "Not signed in", signed_in false
// clock offset: the UiState server_now_ms drives the output, so a local clock 10 min off changes nothing
```

- [ ] **Step 2: Run** `cargo test tray_model`. Expected: FAIL.
- [ ] **Step 3: Implement** `tray_model.rs`. Run the tests: PASS.
- [ ] **Step 4: Implement** `tray.rs`, `core.rs` and the `lib.rs` wiring. Under `#[cfg(debug_assertions)]` only, the env var `PORCHLIGHT_DEV_LOGIN=user:password` signs in at startup, signing up if needed, and saves the session.
- [ ] **Step 5: Verify.**
  - Run `wrangler dev`.
  - Run `fake-friend alice_ff --befriend omansh_dev:dev-pass-1234 --script cycle --interval 10`.
  - Run `PORCHLIGHT_DEV_LOGIN=omansh_dev:dev-pass-1234 npm run tauri dev`.
  - Run `open -a Calculator`.
  - Expected:
    - fake-friend prints `sees omansh_dev: online · Calculator` within 5 s;
    - the app log shows the presence of alice_ff changing every 10 s;
    - a screenshot of the opened menu-bar menu shows "● alice_ff — Google Chrome" (or the current app) and the count title.
  - Stop the processes by PID.
- [ ] **Step 6: Commit:** `feat(app): core presence loop and native tray menu`.

---

### Task 13: Tauri commands, window management, autostart, single instance

**Files:**
- Create: `app/src-tauri/src/{commands.rs,window.rs}`
- Modify: `lib.rs`, `capabilities/default.json`
- Test: unit tests in `commands.rs`

**Interfaces:**
- Consumes: `CoreHandle`, `Api`, `session` and `settings`.
- Produces:
  - **`window::open_dashboard(app: &AppHandle, route: &str)`:**
    - creates the `"dashboard"` webview window (`dashboard.html{route}`, 420×640, min 380×520, title "Porchlight"), or shows, focuses and emits `"navigate"` with `route` if it already exists;
    - switches to `ActivationPolicy::Regular`, and back to `Accessory` on the window's `Destroyed` event;
    - closing the window destroys it.
  - **The single-instance callback** → `open_dashboard("#/people")`.
  - **`CmdError { code: String, message: String }`** (serde):
    - `From<ApiError>`: Http → its code and message; Network → `{code:"network", message:"Can't reach the server"}`;
    - local validation uses code `invalid_input`.
  - **Commands** (exact names; camelCase args on the JS side):
    - `get_state() -> UiState`
    - `check_server(url) -> ()`: `health` with a 5 s timeout; on failure → `{code:"network", message:"Can't reach that server"}`
    - `sign_up(server, username, password) -> { recoveryCode }`: rejects passwords under 10 chars with `invalid_input` and "Password must be at least 10 characters"
    - `log_in(server, username, password)`
    - `log_out()`
    - `recover(server, username, recoveryCode, newPassword) -> { recoveryCode }`
    - `change_password(oldPassword, newPassword)`
    - `regen_recovery_code(password) -> { recoveryCode }`
    - `delete_account(password)`
    - `send_friend_request(username) -> { status }`
    - `accept_request(id)`, `decline_request(id)`
    - `remove_friend(userId)`
    - `block_user(userId)`, `unblock_user(userId)`
    - `set_visibility(userId, level)`
    - `set_invisible(on)`, `set_default_visibility(level)`, `set_display_name(name)`
    - `get_local_settings() -> LocalSettings`
    - `update_local_settings(patch: LocalSettingsPatch) -> LocalSettings`
    - `clear_recent_apps()`
    - `get_autostart() -> bool`, `set_autostart(on)`
    - `close_dashboard()`

    Successful sign-in commands save the session and send `CoreCmd::SignedIn`. Social commands send `CoreCmd::RefreshGraph` afterwards. Password commands call `crypto::prehash` with the *signed-in* username.

- [ ] **Step 1: Write failing tests:**

```rust
let e: CmdError = ApiError::Network("x".into()).into();
assert_eq!((e.code.as_str(), e.message.as_str()), ("network", "Can't reach the server"));
let e: CmdError = ApiError::Http { status: 409, code: "username_taken".into(), message: "Username taken".into() }.into();
assert_eq!(e.code, "username_taken");
assert_eq!(validate_password("short").unwrap_err().message, "Password must be at least 10 characters");
// check_server against an unroutable address (http://10.255.255.1:9) returns Err(code "network") in under 6 s
```

- [ ] **Step 2: Run** `cargo test commands`. Expected: FAIL.
- [ ] **Step 3: Implement** `window.rs`, `commands.rs`, the capability permissions (core events, autostart) and the `invoke_handler` registration.
- [ ] **Step 4: Run** `cargo test`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(app): commands, dashboard window lifecycle, autostart, single instance`.

---

### Task 14: Dashboard UI (onboarding and tabs)

**Files:**
- Create: `app/ui/src/{App.tsx,styles.css}`, `app/ui/src/lib/{api.ts,types.ts,route.ts}`, `app/ui/src/onboarding/*.tsx`, `app/ui/src/tabs/*.tsx`, `app/vitest.config.ts`
- Test: `app/ui/src/onboarding/Recovery.test.tsx`, `app/ui/src/onboarding/Auth.test.tsx`, `app/ui/src/tabs/Privacy.test.tsx`

**Interfaces:**
- Consumes: the Task 13 commands and the `"state-changed"` / `"navigate"` events.
- Produces:
  - **`lib/types.ts`** mirrors `UiState`, `PersonUi`, `PresenceView`, `User`, `FriendRequest`, `LocalSettings` and `CmdError` (camelCase).
  - **`lib/api.ts`** has one typed wrapper per command (e.g. `signUp(server, username, password): Promise<{recoveryCode: string}>`), plus `onState(cb): Promise<UnlistenFn>` and `onNavigate(cb)`.
  - **`lib/route.ts`** provides `useRoute(): string` over `location.hash`.
- **Routes:**
  - Onboarding:
    - `#/welcome` shows both exact privacy lines, with a "Get started" button;
    - `#/server` shows "Official server" (default) and a "Use a custom server" link revealing a URL field. Continue calls `check_server` and shows the error message inline;
    - `#/auth` has Sign up / Log in tabs and a "Forgot password?" link, which shows the recover form;
    - `#/recovery` shows the code and the checkbox "I saved my recovery code". Continue stays disabled until it is ticked;
    - `#/startup` has the checkbox "Start Porchlight when I log in", ticked by default. Done → `set_autostart(checked)` then `close_dashboard()`.
  - Main app (`#/people`, `#/add`, `#/privacy`, `#/settings`), with a tab bar:
    - **People:** rows with a status dot, name and `line`, and per-row menu actions: Visibility (Full / Status only / Hidden), Remove friend, Block.
    - **Add:** a username field → `send_friend_request`, showing "Request sent" or "You're now friends". Then the incoming requests (Accept / Decline) and the outgoing ones.
    - **Privacy:**
      - an Invisible toggle and a "Share what I'm using" toggle;
      - App exclusions: a chip list with an add field and a "Recent apps" picker, plus "Clear recent apps";
      - a "Never go idle in" chip list;
      - "Idle after" (a minutes input, 1–60);
      - "Default visibility for new people" (Full / Status only);
      - Blocked users, with Unblock.
    - **Settings:** start at login, the server URL (read-only), display name, change password, regenerate recovery code (shows the new code), log out, and delete account (asks for the password and has a red confirm).
- **Look:**
  - system font stack, light and dark via `prefers-color-scheme`;
  - an amber accent `#F5A524`;
  - status dots: online `#22C55E`, idle `#F5A524`, offline `#9CA3AF`;
  - 8 px spacing grid, 10 px radius cards, compact 36–40 px rows.

  Details are left to the builder.

- [ ] **Step 1: Write failing tests** (Vitest + Testing Library, with `lib/api.ts` mocked):

```tsx
// Recovery: Continue is disabled until the checkbox is ticked
render(<Recovery code="ABCDE-FGHIJ-KLMNO-PQRST" />);
expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
await user.click(screen.getByLabelText("I saved my recovery code"));
expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
// Auth: a CmdError message is shown inline
api.signUp.mockRejectedValue({ code: "username_taken", message: "That username is taken" });
await fill("Username", "rahul"); await fill("Password", "long-enough-pw"); await user.click(button("Create account"));
expect(await screen.findByText("That username is taken")).toBeInTheDocument();
// Privacy: adding an exclusion calls update_local_settings with the full new list
await fill("Add an app", "Spotify"); await user.keyboard("{Enter}");
expect(api.updateLocalSettings).toHaveBeenCalledWith({ exclusions: ["Spotify"] });
```

- [ ] **Step 2: Run** `cd app && npx vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement** the UI.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Verify visually.**
  - Run `wrangler dev`, then the app (`npm run tauri dev`) with no session. The dashboard opens on Welcome.
  - Take screenshots of Welcome, Auth, Recovery, People (with a fake friend) and Privacy. Those screenshots go to the user for review.
- [ ] **Step 6: Commit:** `feat(app): onboarding and dashboard UI`.

---

### Task 15: End-to-end verification, resource budget, README

**Files:**
- Create: `README.md`
- Create: `docs/m1-verification.md` (measured results)

**Interfaces:**
- Consumes: everything.

- [ ] **Step 1: Write the README:**
  - what it is;
  - the privacy promise (the spec §5.1 lines + "Presence is never stored");
  - dev setup (Rust, Node, `wrangler dev`, `npm run tauri dev`, fake-friend);
  - install notes for unsigned builds (macOS 15+ "Open Anyway" or `xattr -dr com.apple.quarantine /Applications/Porchlight.app`; Windows SmartScreen "More info → Run anyway"; antivirus false-positive note);
  - self-hosting (`cd server && npx wrangler deploy`, then enter the URL under "Use a custom server");
  - the MIT licence.
- [ ] **Step 2: Run the release build** `cd app && npm run tauri build -- --bundles app,dmg`. Expected: the build succeeds and the `.dmg` is ≤ 15 MB (report its size).
- [ ] **Step 3: End-to-end run** with the release `.app` against `wrangler dev`, plus two fake friends (`--script cycle --interval 20`). Record pass/fail for each:
  1. Switching apps on the Mac shows on fake-friend within 5 s.
  2. Setting a friend to "Status only" in People makes fake-friend's app disappear for that friend.
  3. Setting "Hidden" makes fake-friend print offline.
  4. Invisible on → offline with a frozen last seen; Invisible off → online.
  5. "Share what I'm using" off → online with no app.
  6. Excluding "Calculator" and then switching to it → online with no app.
  7. Quit from the menu → fake-friend prints offline at once.
  8. `kill -9` the app → offline after about 60 s.
  9. No macOS permission prompt appeared at any point.
- [ ] **Step 4: Resource budget.**
  - With the tray only (no windows), signed in, two fake friends cycling, sample every 30 s for 10 min: `ps -o rss=,%cpu= -p <pid>`, and `top -l 1 -pid <pid> -stats pid,idlew` for wake-ups.
  - Expected: max physical footprint ≤ 35 MB, average CPU ≤ 0.1%.
  - Then open and close the dashboard and confirm footprint returns within about 10 MB of the pre-open value within 30 s.
  - Write the numbers to `docs/m1-verification.md`.
- [ ] **Step 5: Hand the user the checks that need a human:**
  - lock the screen (friends see idle within about 1 s);
  - sleep the lid (offline at once, back online on wake);
  - full-screen a video and stay idle past the threshold (stays active);
  - leave the Mac untouched past the threshold (idle within 10 s).
- [ ] **Step 6: Commit:** `docs: README and M1 verification results`.

---

## Spec coverage (M1)

| Spec section | Task |
|---|---|
| §5.1 First run | 14 (UI), 13 (commands, `check_server`) |
| §5.2 Tray / menu bar | 12 |
| §5.3 Dashboard (People, Add, Privacy, Settings) | 14 |
| §6.1 Client architecture | 7, 12, 13 |
| §6.2 macOS detection, name normalisation | 10, 8 |
| §6.3 Presence rules, connection lifecycle | 9, 11, 12 |
| §6.4 Server, Hub, offline, fan-out, visibility, invisible | 1, 4, 5 |
| §6.5 Accounts and security, rate limits | 1, 2, 3 |
| §6.6 Friends | 3 |
| §6.7 REST, §6.8 WebSocket, §6.9 data model, §6.10 local storage | 1–5, 7, 8 |
| §9 Budgets and behaviour checks | 15 |

**Later plans** (not M1):
- §5.4 widget;
- §6.6 groups and invites, deep links;
- `/admin` tools;
- §7 updater and release CI;
- Windows (§6.2) and Linux.
