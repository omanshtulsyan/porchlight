# Porchlight

See who's around. A tiny menu-bar app that shows your friends' status and the app they're in.

**[porchlight-97z.pages.dev](https://porchlight-97z.pages.dev)**

![Porchlight landing page](docs/landing.png)

Porchlight is a small, open-source menu-bar app that shows which of your friends are online, what app they have in front, and how long they have been idle. Think of it as a porch light: a glance tells you who is around.

It is made of two parts:

- **Server** (`server/`): a Cloudflare Worker and one SQLite-backed Durable Object that stores accounts and the friend graph and fans out live presence.
- **App** (`app/`): a Tauri 2 desktop app for macOS and Windows (beta); Linux comes later. It lives in the menu bar, opens no window at startup, and shows a dashboard only when you ask for it.

Milestone 1 covers accounts, friends, live presence, the tray menu, a dashboard with onboarding and privacy controls, start at login, and a fake-friend tool for testing. Groups, invite links, the widget, auto-update and a Linux build are later milestones. A Windows build is available as a beta.

## Download

Landing page: https://porchlight-97z.pages.dev

- macOS 11+ (Apple Silicon and Intel): [Porchlight-mac.dmg](https://porchlight-97z.pages.dev/download/Porchlight-mac.dmg) (9.5 MB)
- Windows 10/11 (beta): [Porchlight-windows-setup.exe](https://porchlight-97z.pages.dev/download/Porchlight-windows-setup.exe) (3.4 MB)

The builds are not code-signed yet, so your OS will warn you the first time:

- **Mac:** open the .dmg, drag Porchlight to Applications, then on first open go to System Settings → Privacy & Security → Open Anyway. Or run `xattr -dr com.apple.quarantine /Applications/Porchlight.app`.
- **Windows (beta):** run the setup (no admin rights needed). If SmartScreen appears, choose More info → Run anyway.

The app uses the hosted server by default. You can run your own on a free Cloudflare account (`cd server && npx wrangler deploy`) and pick "Use a custom server" in the app; everyone in a group must use the same server.

## The privacy promise

- Friends see: online/idle/offline, the app in front, how long you've been idle.
- Never: window titles, what you type, your screen. Nothing is stored about what you did.
- Presence is never stored. The server keeps it in memory only. The only connection-related data on disk is when you were last seen, plus a short-lived disconnect timer (about a minute) that is deleted once you go offline or come back.
- Porchlight never asks for Screen Recording, Accessibility or Input Monitoring permission, and never reads window titles.
- Your password is hashed on your device (Argon2id) before it is sent, so the server never sees it.
- You control what friends see: Full, Status only or Hidden per person, an Invisible switch, "Share what I'm using", and a list of apps that are never shown. The per-person levels and Invisible are stored on the server; the list of apps that are never shown stays on your device.
- Every visibility rule is enforced on the server, not in the app.

## Development setup

You need:

- Rust (stable). With Homebrew: `brew install rustup && rustup default stable`. The Homebrew rustup is keg-only, so add it to your path: `export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"`.
- Node 22 or newer.
- Xcode command line tools (`xcode-select --install`).

### Run the server locally

```sh
cd server
npm install
npm run dev        # wrangler dev, serves http://127.0.0.1:8787
npm test           # server tests
```

### Run the app

```sh
cd app
npm install
npm run tauri dev  # debug build; the default server is http://127.0.0.1:8787
```

In debug builds you can skip onboarding with `PORCHLIGHT_DEV_LOGIN=username:password npm run tauri dev` (it signs in, or signs up, at startup).

To point a build at a different default server, set `PORCHLIGHT_DEFAULT_SERVER` when building.

Run the checks with `npm test` in `app/`, and `cargo test` in `app/src-tauri/`.

### Landing page

The landing page is a single static file in `site/public/`, hosted on Cloudflare Pages. `site/deploy.sh` copies the built installers from `dist-windows/` into `site/public/download/` (git-ignored) and runs `wrangler pages deploy`. Build the installers first; the script stops if either is missing.

### Fake friends

`tools/fake-friend` logs in as a test user and plays scripted presence, so you can see the app work without real friends.

```sh
cd tools/fake-friend
npm install
node index.mjs --username fakeone --password 'a-long-password' --befriend you:'your-password' --script cycle --interval 20
```

Options: `--server URL` (default `http://127.0.0.1:8787`), `--script cycle|idle|static`, `--interval SECONDS`, `--app NAME`.

### Release build

```sh
cd app
npm run tauri build -- --bundles app,dmg
```

## Installing an unsigned build

Builds are not signed with a paid developer certificate, so your OS will warn you the first time.

**macOS**

- On macOS 15 and later: open Porchlight once, dismiss the warning, then go to System Settings > Privacy & Security and click **Open Anyway** next to Porchlight.
- Or remove the quarantine flag from a terminal: `xattr -dr com.apple.quarantine /Applications/Porchlight.app`

**Windows**

- If SmartScreen shows "Windows protected your PC", click **More info**, then **Run anyway**.
- Some antivirus tools flag small unsigned apps. This is a false positive; the source is here for you to read and build yourself.

## Self-hosting

You can run your own server on your own Cloudflare account:

```sh
cd server
npm install
npx wrangler deploy
```

Wrangler prints your server's URL. In Porchlight's first-run screen choose **Use a custom server** and enter that URL. Everyone who wants to be friends with you must use the same server.

On Cloudflare's free plan the daily request limits apply to the whole server. If you expect more than a couple of thousand daily users, use the Workers Paid plan; the code is the same.

## Licence

MIT. Copyright (c) 2026 Porchlight contributors. See [LICENSE](LICENSE).
