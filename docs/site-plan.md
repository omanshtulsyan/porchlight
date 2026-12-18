# Landing page v3: creative plan

The current page reads as a dark SaaS template with a street pasted under it. v3 has one idea and commits to it.

**Concept: "Leave the light on."** Every friend is a house on one street at night. A lit window means they're at their computer, and its colour is theirs. The page *is* that street, and it is alive. The visitor can also step to the other side and see exactly what friends see of them. That interaction sells the product and the privacy in one go.

## Hard rules
- Files: `site/public/index.html` (inline CSS and JS), `site/public/fonts/*.woff2`, `favicon.svg`, `_headers`. No requests to other hosts, ever. The CSP stays `default-src 'self'`, and fonts are self-hosted.
- Size budget: HTML ≤ 120 KB, fonts ≤ 160 KB total.
- **Fonts.** Get them with `npm pack @fontsource-variable/fraunces` (in the scratchpad), then copy the latin `wght` normal and italic woff2 files. Fraunces (OFL) is the display face. Body text uses the system-ui stack. Code uses ui-monospace.
- **Facts.** Facts come only from README "The privacy promise" and the current page: online/idle/offline, the app in front, idle time; Full / Status only / Hidden per friend; Invisible; "Share what I'm using"; never-shown apps list; password hashed on device (Argon2id); presence never stored; no Screen Recording / Accessibility permissions; MIT. Do not invent features. Groups, invite links, widget, auto-update and Linux may only appear once, as "coming later".
- **Must keep:** download URLs and sizes, the OS-detecting primary button, ids `#mac` and `#windows`, "No trackers on this page", and no GitHub link.
- **Motion:** animate only transform, opacity and filter. `prefers-reduced-motion` stops every loop and shows the final static state.
- **Accessibility:** AA contrast; all controls are real buttons and inputs with labels; the demo output panel has `aria-live="polite"`.

## Palette
| Token | Value | Use |
|---|---|---|
| `--dusk` | linear-gradient(#2b1b5a 0%, #6b3a8c 45%, #d9637a 78%, #ffb36b 100%) | hero sky only |
| `--night` | #0d0b1f | dark sections |
| `--paper` | #f6efe6 | light section (demo), with ink #1d1530 |
| `--cream` | #f6efe6 | text on dark; muted #b9aecb |
| `--lamp` | #ffc56b, glow rgba(255,190,100,.5) | porch light, primary accent |
| Friends | Rahul #ff7a6b, Aisha #34d1bf, Dev #a78bfa, Mia #c6f36b, Kabir #5cc8ff, Sam #5b5670 (offline) | windows, avatars, step numerals |

## Sections

**0. The page's own menu bar.** A fixed bar, 30px tall, rgba(13,11,31,.55) with backdrop blur and a 1px bottom hairline rgba(255,255,255,.08).
- **Left:** a lamp glyph, then "Porchlight" in Fraunces 600 at 15px.
- **Center** (hidden under 760px): text links Download · Privacy · Self-host.
- **Right:** the visitor's real local time (HH:MM, updates each minute), then the porch-light tray icon with a small "3" badge.
- **Clicking the tray icon** opens the real dropdown mock (the same component as in the hero), anchored under it. Esc or an outside click closes it.
- **The point:** the website has a menu bar too.

**1. Hero.** min-height 100svh, `--dusk` sky.
- **Text column** (left, max 560px, padding-top 120px):
  - Eyebrow in amber, small caps, letter-spacing .12em: "for friends who keep their laptops open".
  - H1 in Fraunces 600, `clamp(3.2rem, 8vw, 7rem)`, line-height .92, letter-spacing -0.02em: "Leave the / light on." with exactly that line break. "light" is Fraunces italic in `--lamp` with a soft text-shadow glow, flickering once on load.
  - Sub at 20px/1.5, max 34ch, cream: "Porchlight sits in your menu bar and shows which friends are at their computers, and what they're in. No chat. No feed. Just who's around."
  - **Primary button:** a pill, 56px tall, padding 0 28px, gradient #ffc56b→#ff8a5b, ink #1d1530, Fraunces 600 at 18px, with a lamp icon and the shadow 0 10px 40px rgba(255,170,90,.45). It shows the visitor's OS; on other systems both buttons show.
  - **Secondary:** a cream underlined link, "Windows (beta) →" or "macOS →".
  - **Meta line** at 13px muted: "Free · open source · macOS 11+ · Windows 10/11 (beta)".
- **Sky:** a moon at the top right (a soft cream circle with a halo), ~40 stars (some twinkle), and one shooting star every ~12 s.
- **The street:** a full-width inline SVG pinned to the hero bottom, height `clamp(240px, 34vw, 420px)`, with `preserveAspectRatio="xMidYMax slice"`. Never crop a house roof.
  - **Six houses**, each a distinct building:
    - Rahul: A-frame cottage.
    - Aisha: tall narrow townhouse.
    - Dev: 3-floor flat-roof apartment.
    - Mia: bungalow with a round window.
    - Kabir: corner shop with a striped awning.
    - Sam: house with a chimney.
  - **Shared elements:** a ground line, a sidewalk, one street lamp, and each house's own porch lamp.
  - **Windows** glow in the friend's colour, with a dark desk-and-monitor silhouette inside. A soft colour spill falls on the sidewalk below the lit windows.
  - **Name tags** float above each roof: a cream pill, 12px, reading "Rahul · VS Code". Under 760px only 3 tags show.
- **Live loop** (scripted, every ~3.5 s; stop on hidden tab):
  - Rahul goes VS Code → Figma → Spotify.
  - Dev goes idle: his window dims to 40% and his tag reads "idle 3 min", then comes back.
  - Sam's light turns on with a porch-lamp flicker; his tag reads "just came online", then later goes dark again: "last seen just now".
  - Each change also updates the dropdown mock and shows a 2-second toast under the page's menu bar ("Sam is around").
- **The dropdown mock** sits in the hero, right of the text column on ≥1000px, or below the buttons on smaller screens.
  - **Shape:** a glass card, 300px wide.
  - **Header:** "4 friends online" (the count stays in sync).
  - **Rows:** a coloured initial avatar, a status dot (● online, ◐ idle, ○ offline), the name, and the app or state.
  - **Footer items:** Open dashboard… · Invisible · Quit.

**2. "This is what your friends see."** The centrepiece: a `--paper` section with ink text, padding 120px 0, its top edge curved like a hill.
- **Title:** Fraunces 600, `clamp(2.4rem, 5vw, 4rem)`.
- **Subtitle:** "Try it. Change what you're doing and what Rahul is allowed to see."
- **Two panels** side by side on ≥900px (stacked below that, "You" first):
  - **"You" panel** (white card, 24px radius, soft shadow):
    - **Dock:** 6 app tiles, 48px rounded squares in friend colours with a letter glyph: VS Code, Figma, Spotify, Chrome, Notion, Game. Click to make one frontmost; the active tile lifts and gets a dot.
    - **Segmented control:** "Rahul sees you as: Full | Status only | Hidden".
    - **Toggles:** "Invisible" and "Share what I'm using".
    - **Checkboxes:** "Never show these apps:" with one checkbox per app.
    - **Button:** "Walk away". It ticks "idle 1 min, 2 min…" every 1.2 s; any other action brings you back.
  - **"Rahul's menu bar" panel:** a dark night card containing the dropdown as Rahul sees it. Your row updates live, with a little highlight pulse on each change:
    - Full: "● You — Figma".
    - Share off, or the app is in the never-show list: "● You — online".
    - Status only: "● You — online".
    - Walk away: "◐ You — idle N min" (it shows "idle" whenever you're not Hidden or Invisible).
    - Invisible: "○ You — offline".
    - Hidden: your row disappears, and a ghost line reads "(Rahul doesn't see you at all)".
- **Caption under the panels** (it changes with the state, in Fraunces italic at 20px), for example:
  - "Status only: Rahul knows you're around, not what you're doing."
  - "Invisible: you look offline to everyone, and you still see them."
- **Footnote** at 14px: "Every rule is enforced on the server, not just in the app."

**3. The "never" band.** The `--night` background, padding 140px 0.
- **Huge words:** Fraunces 600 at `clamp(2.6rem, 7vw, 6rem)`, one per line: window titles / keystrokes / your screen / your history. Each gets an amber strike line that draws in (scaleX) when scrolled into view (IntersectionObserver).
- **Then:** "Porchlight never asks for Screen Recording or Accessibility permission. It can't see these, so it can't share them."
- **A row of 3 small facts** with lamp bullets: "Password hashed on your device (Argon2id)" · "Presence is never stored" · "Open source, MIT".

**4. How it works.** Three steps laid along a dotted SVG path that wanders like a sidewalk.
- **Numerals:** Fraunces italic at 96px, in Rahul, Aisha and Dev colours.
- **Step text:**
  1. "Install. It hides in your menu bar or tray."
  2. "Pick a username."
  3. "Add friends by username. When they add you back, the lights come on."

**5. Download: "Two doors."** Ids `#mac` and `#windows`.
- **Doors:** two cards shaped like doors (top corners fully arched: `border-radius: 140px 140px 20px 20px`), each with a little brass knob dot.
  - Mac door: coral-tinted gradient.
  - Windows door: teal-tinted gradient.
- **Inside each:** the OS name, a download button with its size, and the unsigned-install steps (copy them from the current page). The `xattr` command sits in a copy pill.
- **Line under the doors:** "We don't pay for code-signing yet. That's why your computer asks first."

**6. Run your own street.** A small section.
- **Illustration:** a tiny SVG server-house with antenna blinking.
- **Text:** "Your group can run its own server on a free Cloudflare account. Everyone in a group uses the same one."
- **Code:** a two-line copy block: `cd server` and `npx wrangler deploy`.
- **Then:** "then choose Use a custom server in the app."

**7. Footer.** The street again, small and fully dark, except one porch lamp that stays lit.
- **Line:** "Leave the light on." in Fraunces italic.
- **Bottom row:** "MIT licensed · No trackers on this page · © 2026 Porchlight".

## Responsive
Check these breakpoints:
- **1440 and 1280:** full layout.
- **1000:** the dropdown sits beside the text, scaled.
- **760:** center links hidden, 3 tags, demo stacked.
- **390 and 360:** no horizontal scroll; the H1 fits on 2 lines; the street shows at least 4 houses.

## Done means
Screenshots (headless Chrome, `--window-size`) at 1440×900 full page, 390×844 hero, and the demo section, all looked at and fixed until they match this plan. The demo is exercised in a headless or JS run: every control changes the Rahul panel correctly. Then deploy (`site/deploy.sh`) and curl-check the downloads. Replace `docs/landing.png` with the new 1280×900 hero shot (≤ 400 KB).
