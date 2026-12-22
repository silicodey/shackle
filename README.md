# Shackle

Free, open-source remote desktop for Windows and Mac. Install it on two computers and connect with an ID and password, or run your own server and reach your machines from any browser. No session limits, no licence checks.

Downloads and the landing page: https://shackle.silicode.co · Security notes: [SECURITY.md](SECURITY.md) · Licence: MIT

## Get started

**Use it now.** [Download Shackle](https://github.com/silicodey/shackle/releases/latest) for Windows or Mac on both computers. On one, type the ID and password shown on the other. No account needed. The installers are not signed yet, so see [First launch](#first-launch) for the warning you will get.

**Run your own server.** On an Ubuntu or Debian server with a web address pointing to it:

```sh
git clone https://github.com/silicodey/shackle.git && cd shackle && sudo ./install.sh
```

The installer sets up the server, HTTPS and the relay, and shows a code to create your account. Then enter your address in the app under **Settings > Connection server**.

**[Step-by-step guide](SELF-HOSTING.md)**, including [a ready-made text for an AI assistant](SELF-HOSTING.md#let-an-ai-assistant-do-it) that sets it up with you.

## What is in this repository

| Folder | What it is |
| --- | --- |
| `server/` | Node.js server: accounts, device list, connection setup (signaling), and the web client it serves. One dependency (`ws`), SQLite storage built into Node. |
| `server/public/` | The browser client: dashboard and remote viewer. Plain HTML/CSS/JS, no build step. |
| `host/` | The installable app (Electron) for the computer being controlled. Captures the screen, applies mouse and keyboard input. |
| `site/` | The landing page (static; deploy the folder to Cloudflare Pages). |
| `brand/` | Logo sources. |
| `test/e2e.mjs` | End-to-end test: real server, real host app, real Chrome. |
| `install.sh` | Sets up your own server on Ubuntu or Debian. Guide: [SELF-HOSTING.md](SELF-HOSTING.md). |
| `docker-compose.yml` | Server + automatic HTTPS (Caddy) + TURN relay (coturn). |
| `.github/workflows/build.yml` | Runs the tests and builds the Windows installer and macOS disk image. |

## How it works

```
 Browser (you) ──────── HTTPS / WebSocket ───────┐
                                                 ▼
                                          Shackle server      introduces the two sides,
                                                 ▲           never sees screen or input
 Host app (remote PC) ──── WebSocket ────────────┘

 Browser ◄═════════ WebRTC, encrypted, peer to peer ═════════► Host app
                    (through your TURN relay only if a direct path is impossible)
```

Three ways to connect:

- **App to app.** Both people install Shackle. Each app shows its own ID and one-time password and has a **Connect remotely** panel. Type the other computer's ID, then its password; the other person clicks Allow. No account needed.
- **Unattended access.** Install the host on your own computer, sign it in to your account once, set an access password. It then appears under "Your computers" in the web client whenever it is on. The first time you connect, tick **Trust this computer in this browser**; from then on Connect opens the session with one click, no password and no prompt on that computer. The browser keeps only a non-extractable key (never the password), the computer still checks it itself, and changing the access password on the computer revokes every trusted browser. Use **Forget** on the computer's card to stop trusting it in one browser. The desktop app has the same list under **My computers**: sign in once, trust a computer once, and it stays one click away. That window closes, and cannot be opened, while someone is connected to the computer you are using.
- **Support session.** The other person opens the host app and reads you the 9-digit ID and one-time password. They get an Allow/Decline prompt before you connect. The ID and password change after every session.

- **From a phone or any browser.** Open `https://your-server/connect.html` (on the public server, the main button of the landing page does this on a phone), type the computer's ID and password, and the person there clicks Allow. No app or account needed. The host app on the computer needs version 1.3.0 or newer for typing from a phone.

On a phone or tablet the picture fills the screen and a small dock floats over it: keyboard, right-click, mouse mode, fit to screen and a menu with the other tools. Two mouse modes:

- **Touchpad** (default): the screen works like a laptop touchpad. Slide anywhere to move the cursor (slow strokes are precise, quick flicks go far), tap to click, double-tap to double-click, tap then touch again and slide to drag, two-finger tap to right-click.
- **Touch**: tap exactly where you want to click, hold to right-click, drag to drag.

In both: two fingers scroll (with momentum), pinch zooms (in touchpad mode the zoomed view follows the cursor). While the phone keyboard is open, a strip adds Esc, Tab, Ctrl, Alt, Win/⌘, arrows and Delete; Ctrl, Alt and Win stay held for the next key, so Ctrl then C sends Ctrl+C. The screen stays on during a session, and Android's Back button asks for a second press before disconnecting.

During a session: live screen, mouse, keyboard, monitor switching, quality presets, clipboard in both directions, file transfer in both directions (up to 2 GB), full-screen mode with system-key capture.

## Security model

- The access password (unattended) and the one-time password (support) are checked **by the host itself**, over the encrypted peer-to-peer channel. The proof is tied to both ends' encryption certificates, so the server cannot connect to a computer on its own, and a relayed or intercepted connection fails the check.
- The host proves it knows the password too, so you cannot be silently connected to an impostor.
- Wrong passwords: 3 tries per connection. Unattended access locks for 10 minutes after 8 failures. Support passwords rotate after 5 failures.
- Account passwords are stored with scrypt. Optional authenticator-app two-step verification. Sign-in, enrollment and code lookups are rate limited, without letting strangers lock an account's owner out of an address they normally use. Session cookies are HttpOnly and SameSite=Strict, and state-changing requests must come from the server's own origin.
- The host always shows who is connected, in a banner that stays on top, with an End button.
- Secrets on the host (device token, access-password key) are encrypted with the operating system keychain where available.

Known limits of this design:

- Someone who controls your server and intercepts a connection attempt could try to guess the password offline. Use a long access password (the app requires 10+ characters). A proper fix is a PAKE handshake, which is on the roadmap below.
- Anyone who can open your server's web page can attempt support sessions, with or without an account. The host still checks the password and asks the person at the computer to click Allow, and attempts are limited per IP address and per computer.

## Run the server

### Easiest: a one-click host (Railway, Render, Fly)

The `Dockerfile` in the repository root builds just the server. Connect the repo to the host, attach a persistent volume at `/data`, and generate a public HTTPS domain. The setup code appears in the deploy log. This route has no TURN relay, so connections across strict networks (some mobile and corporate ones) can fail.

### Accounts for other people

The first account is the owner. On the web page, the owner's **Users** screen creates invite links that work once and expire after 7 days. Whoever opens one chooses an email and password and gets a private list of computers. The owner can also create a password-reset link (24 hours), block an account, or delete it.

- No account can see or connect to another's computers, the owner's included. The owner sees each person's email, number of linked computers and last sign-in.
- Whoever runs the server is still trusted with accounts: a reset link lets its holder into that account's web page. It appears in that person's activity list, and connecting still needs each computer's own access password, which the server never has.
- Blocking signs a person out and cuts off their computers until unblocked. Deleting removes the account, its computers and its activity.
- Links carry their code after the `#`, so it does not reach server or proxy logs, and only a hash is stored.
- Invitations are off when `OWNER_PASSWORD` is set, because such servers usually lose their data on restart. With permanent storage, set `USER_ACCOUNTS=1`.

### Free hosting (Render free plan)

`render.yaml` deploys the server on Render's free plan: open `https://dashboard.render.com/blueprint/new?repo=https://github.com/silicodey/shackle` and fill in `OWNER_EMAIL` and `OWNER_PASSWORD`. The free plan has no persistent disk, so in this mode the owner account is recreated from those two values at every start, and enrolled computers re-register themselves with tokens signed by `SECRET_KEY`. Consequences: two-step verification, password changes, renames, the activity log and device removals are forgotten whenever the service restarts (a removed computer can come back after a restart, because the list of removals is lost too; on a server with storage, removal is permanent), and there is no TURN relay. Good for trying Shackle, not for production.

### Production on Render (persistent storage, no relay)

To keep everything across restarts on Render, move the service off the free plan and give it a disk:
in the service's settings choose a paid instance type, add a disk mounted at `/data`, and set
`DATA_DIR` to `/data`. Set `USER_ACCOUNTS` to `1` if you want to invite other people. Keep `SECRET_KEY` as it is (enrolled computers depend on it). The owner
account then persists normally; `OWNER_EMAIL` and `OWNER_PASSWORD` only create it on an empty disk.
Render cannot run the TURN relay, so connections from strict networks can still fail; the Docker
setup below includes one.

### With Docker on your own server (recommended: includes the TURN relay)

Run `sudo ./install.sh` and follow [SELF-HOSTING.md](SELF-HOSTING.md). It also covers updates, backups and common problems.

To do it by hand instead, you need Docker, a DNS name pointing at the server, and open ports 80, 443, 3478 (TCP+UDP) and 49160-49200 (UDP):

```sh
cp .env.example .env      # fill in DOMAIN, PUBLIC_IP, TURN_SECRET
docker compose up -d
docker compose logs shackle   # shows the one-time setup code
```

The server refuses to start if `TURN_SECRET` is missing, shorter than 16 characters or still `change-me`.
The relay only carries UDP, has bandwidth quotas, and refuses to forward to private, loopback and
link-local addresses (including cloud metadata endpoints).

Open `https://your-domain`, enter the setup code, and create the owner account. Then turn on two-step verification under your email address in the top bar.

### Without Docker (local network or testing)

```sh
cd server && npm ci && npm start     # Node 22.13 or newer; listens on :8080
```

The web client needs HTTPS or `localhost`; browsers block the crypto it uses on plain `http://` addresses.

Server settings (environment variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Listen address |
| `DATA_DIR` | `server/data` | Database location |
| `PUBLIC_URL` | none | Public address, e.g. `https://remote.example.com` |
| `USER_ACCOUNTS` | on, unless `OWNER_PASSWORD` is set | `1` or `0`: whether the owner can invite other people |
| `TRUST_PROXY` | `0` (off) | Number of reverse proxies in front of the server (`1` for Caddy or a single managed proxy). The client address is taken that many entries from the right of `X-Forwarded-For` |
| `STUN_URLS` | Google public STUN | Comma-separated; empty string disables |
| `TURN_URLS`, `TURN_SECRET` | none | Your coturn relay and its shared secret |

Without a TURN relay, connections work when a direct path exists (same network, or ordinary home routers) and fail across strict corporate or mobile networks.

## Build the host app

Installers are built by GitHub Actions on every push. Raising the version number in `host/package.json` publishes them as a release with fixed file names (`Shackle-Setup-Windows.exe`, `Shackle-Mac-arm64.dmg`, `Shackle-Mac-x64.dmg`, `SHA256SUMS.txt`), which is what the landing page links to.

To bake in your server address so users never type it, set `defaultServerUrl` in `host/shackle.config.json` before building.

To run from source: `cd host && npm ci && npm start`.

### First launch

- **Windows:** SmartScreen warns about an unknown publisher because the installer is not code signed. Choose "More info" then "Run anyway".
- **macOS:** right-click the app and choose Open the first time (it is ad-hoc signed, not notarized). Then grant **Screen Recording** and **Accessibility** when the app asks, and reopen it. macOS asks again after each new build until the app is signed with a Developer ID.

## Landing page and branding

Deploy `site/` directly as the Cloudflare Pages output directory. No bundler or CDN is required. To preview locally, run `python3 -m http.server 3000 --directory site`. The download links follow the latest GitHub release.

The two identical open links in [the Shackle mark](brand/mark.svg) form an S when one turns 180 degrees. They represent the two devices in a session. The gap between them represents the choice to allow a connection.

After `npm ci`, run these commands from the repository root with Playwright Chromium installed. To use an existing Chrome or Chromium executable, set `CHROME` to its path.

- `node brand/render.mjs` generates the application, tray and web icons from `brand/mark.svg`.
- `node brand/sync-ui.mjs` copies the shared styles from `server/public/ui.css` to the desktop app and bundles the site's font, artwork and licences with both clients. Run it after changing those files.
- `node test/interface.mjs` checks both clients with sample data and no network access. Add `--screenshot` to refresh [the desktop preview](site/app.png).
- `node brand/render-og.mjs` captures the social share image from `brand/og.html`.
- `node test/site.mjs` checks navigation, downloads, consent, responsive layout, reduced motion and the JavaScript-free fallback against local files with the site's content security policy.

The page serves [GSAP 3.15.1](https://gsap.com/standard-license), [Lenis 1.3.31](https://lenis.darkroom.engineering/) and [Inter](https://rsms.me/inter/) locally. The animated connection adapts [Magic UI's Animated Beam](https://magicui.design/docs/components/animated-beam) to SVG and GSAP. The icon sprite uses [Lucide](https://lucide.dev/) and GitHub and Apple marks from [Simple Icons](https://simpleicons.org/). Third-party assets retain their respective licences in `site/vendor/` and the GSAP distribution header.

## Landing page analytics

`site/analytics.js` adds Google Analytics 4 to the landing page only; the app, the server and the web client have no analytics. Set `GA_ID` at the top of that file to your measurement ID (`G-...`) to turn it on. While it is empty nothing is loaded and no banner is shown.

- Visitors are asked first. Nothing is requested from Google and no cookie is set until they click Allow. Browsers sending Global Privacy Control or Do Not Track are treated as a decline. The footer link lets a visitor change their choice.
- GA4 reports page views, unique visitors, referrer, country, device and outbound clicks by itself.
- Download clicks are sent as the event `app_download` with the parameters `download_os` (`windows`, `mac-arm64`, `mac-x64`), `file_name`, `placement` (`main_button`, `closing_button` or `alt_link`) and `visitor_platform`. Checksum clicks are sent as `checksums_click`. To break reports down by those parameters, register them under Admin > Custom definitions in GA4.
- These are clicks by visitors who allowed analytics, not completed downloads. The exact number of installer downloads is the `download_count` of each file in the GitHub Releases API (`https://api.github.com/repos/silicodey/shackle/releases`).

## Tests

```sh
npm ci && (cd server && npm ci) && (cd host && npm ci)
npm --prefix server test
xvfb-run -a -s "-screen 0 1280x800x24" node test/e2e.mjs    # Linux
```

The end-to-end test drives the real host app and a real Chrome viewer through setup, sign-in, both session types, wrong passwords, mouse, keyboard, clipboard, file transfer both ways, quality switching, ending a session from each side, and device removal.

### What has and has not been verified

| Area | Status |
| --- | --- |
| Server, web client, session protocol, host app logic | Tested end to end on Linux |
| Windows installer and input/capture on Windows | **Not yet run on a real machine** |
| macOS disk image, permissions flow, input/capture on macOS | **Not yet run on a real machine** |
| Docker Compose deployment (Caddy, coturn) | Started end to end on Linux: HTTPS through Caddy, setup code, relay authentication and refusal of private addresses checked. Not yet run on a public server |
| Multi-monitor and high-DPI coordinate mapping | Implemented, not yet verified on real hardware |

## Current limitations

- **Login screen, lock screen and Windows admin (UAC) prompts cannot be seen or controlled.** The host runs as the signed-in user. Reaching those screens needs a Windows service running as SYSTEM and a macOS launch daemon. For unattended use today, the computer must stay signed in (the "start when I sign in" and "keep awake" options help).
- On Windows the host cannot click inside windows that run as administrator unless the host itself is started as administrator.
- Ctrl+Alt+Del and Win+L cannot be sent (Windows blocks synthetic versions of both).
- Keys are sent by physical position, so the remote computer's keyboard layout decides which character appears.
- No audio, no session recording, no auto-update. A session that is running survives the server restarting or either side losing its connection to the server (the picture and controls go directly between the two computers), but not a break in the direct connection itself.
- One viewer per computer at a time. New people join by invitation only; there is no public sign-up and the server sends no email.

## Roadmap to a product

1. Verify and fix on real Windows and macOS hardware.
2. Code signing: Windows certificate, Apple Developer ID and notarization.
3. System service for login screen, lock screen and UAC.
4. PAKE-based password handshake; optional per-device approval of new browsers.
5. Auto-update, public sign-up, audio, automatic reconnect.
