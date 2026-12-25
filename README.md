<div align="center">
  <img src="docs/images/qanary-wordmark.svg" alt="Qanary" height="96" />
</div>

---

> Miners once carried a [canary down the shaft](https://en.wikipedia.org/wiki/Sentinel_species) — the little bird keeled over from toxic gas long before the crew felt a thing, buying them the minutes that mattered. **Qanary** is that bird for your network: it chirps the moment something you rely on stops answering, so you know before it bites.

<p align="center">
  <img src="docs/images/qanary-screenshot-dark.jpg" alt="Qanary dark theme" width="380" />
  <img src="docs/images/qanary-screenshot-light.jpg" alt="Qanary light theme" width="380" />
</p>

Desktop connectivity monitor. Traffic-light status for whether your machine can reach a list of services — useful on restricted or censored networks where some services are blocked and others aren't.

| Severity  | When                                     |
| --------- | ---------------------------------------- |
| 🟢 Green  | No list is fully unreachable             |
| 🟠 Orange | A non-critical list is fully unreachable |
| 🔴 Red    | A critical list is fully unreachable     |

Seeded defaults: **Global** list is critical (red alarm), **Iran** list is non-critical (orange warn). All lists are fully configurable — flip the **Critical** toggle on any of them.

- Shows WAN IP + country flag.
- **Instant refresh on network changes** — probes the moment the system network state shifts (wifi on/off, ethernet plug/unplug, VPN up/down), so status reflects reality within ~1s instead of waiting out the interval timer.
- **Configurable probe intervals** — critical lists refresh every 30s and non-critical lists every 60s by default (minimum 10s); both adjustable in **Settings**. Each service probes independently, so dots update one by one as their results land.
- **Drag-and-drop reordering** — rearrange lists, the services within them, and the IP provider by dragging.
- Add your own services and lists. Config persisted as local JSON.
- A **status orb** at the top shows the overall state. Pick **Rings** or **Pulse** for it in **Settings**.
- Lives in the **menu bar** with an icon that shows the current status. It follows the orb's style or keeps its own, outline or filled, and its right-click menu shows how each list is doing, which services fail and your IP.
- **Check one thing now**: click a service or a list name to re-check just that one.
- Lists sit **side by side** when the window is wide enough.
- **Mac shortcuts**: ⌘N add list, ⇧⌘O edit order, ⌘, Settings, ⌘R refresh.
- Native **desktop notifications** on critical-list status transitions — fully down, recovery, fully blocked, and total loss of connectivity (with optional sound, at your chosen volume). One alert per check round, at the worst thing found.
- **Recent changes**, in the ☰ menu: what went down or came back since you opened Qanary. It is kept in memory only, never saved.
- **Launch at login** and **Hide Dock icon** (macOS) for menu-bar-only operation — both in **Settings**.
- **Dark / light theme** following the system, with a manual override in **Settings**.

## Lists

Each list has a **Critical** toggle (in the add / edit modal). When on, that list going fully down raises a red alarm. When off, it only warns orange.

To edit a list: tap `⋯` next to the list name → **Edit list**.

## Notifications

Qanary sends a native desktop notification when a **critical** list changes state — fully down (`up → down`) and again on recovery (`down → up`). Each can carry a sound. These alerts watch only critical lists, so mark a list **Critical** to start receiving them. The **Down or offline** and **Back up** rows in **Settings** turn each notification and sound on or off.

**macOS permission.** At its first launch Qanary asks macOS to allow notifications. If you said no, macOS shows no banner. Allow them in **System Settings → Notifications → Qanary**.

There are more alerts:

- **Blocked** — a critical list whose every endpoint turns blocked, TCP-only endpoints aside (TCP connects, HTTPS fails: the interception fingerprint) gets a dedicated "Blocked" alert instead of the generic outage one. It has its own **Blocked** row in **Settings**, on by default.
- **You're offline** — when nothing on the internet is reachable, you get one app-wide offline alert. It uses the **Down or offline** row. When the connection returns and no other alert says so, you get one "Back online" alert on the **Back up** row.
- **Exit country changed**: your public IP moved to another country, for example when a VPN drops. It can be up to 5 minutes late. It has its own row in **Settings**: notification on, sound off by default.
- **Tell me when it's back**: turn it on in the `⋯` menu of a service that is down, in any list. You get one notification when it answers again.

**One alert per check round.** Each service probes on its own schedule, so a single round's changes land a few seconds apart. Qanary waits for the round to go quiet (a little longer than the probe timeout, at most 12s) and then speaks **once**, at the worst thing it found: offline outranks blocked, which outranks a plain outage. Losing your connection therefore gives one "You're offline" alert, not one per list. A list still down when you come back online is announced at that point rather than being dropped, under its current name — unless you deleted it or made it non-critical in the meantime — and a later round reaching a worse state alerts again. After your Mac wakes from sleep, or when Qanary starts, it gives the network up to 20s to come up before it decides anything changed. After a wake it then reports the difference once.

**Sound volume** — one level for every alert sound, set with the slider under the alert toggles in **Settings** (0–100%). It applies to Qanary's own sounds only; the notification banners themselves are unaffected, so leaving every Sound box off gives you silent banners. The slider is a level, not a fourth switch: **Muted** (0) silences the audio and leaves your Sound checkboxes exactly as they are, so turning the level back up restores them. The slider goes inactive only when no direction is set to make a sound at all.

## Services

Add services from the modal. Each non-blank line is one service. Editing a service shows its label and endpoints as two separate fields.

- **Custom ports** — `host:port` to probe a specific port instead of 443. Example: `api.example.com:8080`. On a port other than 443, a service that accepts the TCP connection but does not answer HTTPS shows as **TCP only**, not Blocked. So a mail or SSH server reads as reachable. A wildcard such as `*.example.com` is checked by TCP connection only, so it shows as **TCP only** too.
- **Home devices** — use the device's address and a port that is open on it. Example: `NAS: 192.168.1.20:22`. For an address on your own network (`10.x`, `172.16.x` to `172.31.x`, `192.168.x`), an open port shows as up. These devices do not count when Qanary decides if you are offline. A VPN that answers for such an address can make a device look up when it is off.
- **Multi-endpoint** — comma-separate hosts on one line. Example: `Mail: smtp.example.com:465, imap.example.com:993`. In **Edit**, the hosts are one per line. The row rolls up reachable / blocked / down; expand to see each endpoint and latency.
- **Bulk input** — paste many lines at once. One service per line.
- **Label** — prefix with `Label:` to name it (`Search: google.com`). Without a label, the first host becomes the name.

Each service can be edited or removed from its row's `⋯` menu.

A host Qanary can't read (a stray colon, an IPv6 address, port 0) is reported by name and nothing from that line is added.

**Probe timeout** — `timeout_ms` (default 3s) bounds the TCP connect only; the HTTPS check has its own fixed 5s limit.

## Who Qanary contacts

Every outside party sees your IP address, like any server you connect to. It also receives this:

| Party | What it receives |
| ----- | ---------------- |
| The sites you monitor | A connection from your IP and an HTTPS request with a generic User-Agent. |
| IP providers (ifconfig.me, api.ipify.org, ip.shecan.ir and ipify.ir by default; editable in **Settings**) | A request for your public IP address. |
| [ipwho.is](https://ipwho.is) | Your public IP address, to find its country. |
| Google favicons (`google.com` and `gstatic.com`) | The hostname of each service, to fetch its icon. You can turn this off with **Load site icons from Google** in **Settings**. Where Google is filtered, rows show no icon. |
| GitHub | A request for the latest version, and the download of an update. |

**System proxy (macOS).** If a system proxy is on, Qanary uses it for HTTPS checks on port 443 and for the IP lookup. A service that does not answer through the proxy shows as down, not blocked. Other ports and wildcards connect directly. So does a host that your proxy settings leave out ("Bypass proxy settings for these Hosts & Domains" and "Exclude simple hostnames"). The IP lookup does not read those exceptions. SOCKS proxies and automatic proxy configuration (PAC files, auto-discovery) are not supported: with only one of those set, checks go direct and can differ from your browser. You can turn this off with **Use the system proxy** in **Settings**.

**Certificates.** Checks trust the built-in root certificates and those in the macOS keychain. So a network that inspects TLS with a certificate you installed does not read as offline.

## Stack

- **Tauri v2** (Rust backend) + **React + Vite + TypeScript** frontend.
- Probe = TCP connect + HTTPS HEAD → classify Up / TCP only / Blocked / Down. A home-network address stops at the TCP connect.
- Config stored at:
  - **macOS:** `~/Library/Application Support/com.qanary.app/config.json`
  - **Linux:** `~/.config/com.qanary.app/config.json`
  - **Windows:** `C:\Users\<user>\AppData\Roaming\com.qanary.app\config.json`

## Develop

```bash
source "$HOME/.cargo/env"   # until login shell picks up cargo
pnpm install                 # frontend deps
pnpm run tauri dev           # run app (dev)
pnpm run tauri build         # release bundle
pnpm test                    # frontend (vitest) + Rust (cargo) tests
pnpm test:e2e                # Playwright end-to-end tests (needs Chrome)
```

`pnpm dev` and then `http://localhost:1420/?mock` runs the interface in a browser on sample data, without the Rust backend. The README screenshots come from that page.

Requires Node, Rust (rustup), and Xcode CLT on mac.

## Releases

Prebuilt apps are on the [Releases page](https://github.com/Esi-Abolfazl/Qanary/releases).

**macOS version:** Made for macOS 12 or later. On older versions it runs, but some colours are wrong. On macOS 12 and 13, install the latest Safari update: the colours need Safari 17.5.

> **First launch (macOS):** the app is not signed with an Apple certificate, so Gatekeeper may block it. Run:
>
> ```bash
> xattr -cr /Applications/Qanary.app
> ```
>
> Or try to open the app once, then go to **System Settings → Privacy & Security** and click **Open Anyway**.

## In-app updates

Qanary checks for updates silently on every launch and re-checks every ~6 hours while running. With **Install updates automatically** on (Settings › System, the default), a new version downloads and installs in the background and runs from the next launch, usually your next login. Nothing restarts or asks. An update button still appears when a newer version is available, for restarting into it now, and you can also trigger a check from **Settings**. After it relaunches, a what's-new dialog shows the new version's release notes.
