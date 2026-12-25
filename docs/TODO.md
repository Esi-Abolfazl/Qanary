# Qanary — TODO

## Feature backlog

- [x] Lazy probing on mutations: adding/editing a service or opening the app should return immediately; connection tests run in background after the UI is already updated. Never block the user waiting for probe results.
- [x] Loading states on all async buttons (refresh, remove service, modal submit)
- [x] Multi-endpoint services: single service with multiple hosts, expandable in UI
- [x] Bulk service input: paste `label: host1, host2` lines to add multiple services at once
- [x] Edit option for individual services (label + endpoints)
- [x] Tray icon
- [x] System notifications on status transitions (up→down, down→up)
- [x] Show changelog after update (in-app release notes on new version)
- [x] Hide-in-dock option (macOS)
- [x] Add to system startup (launch on login)
- [x] Drag & drop reordering for lists, services, and IP provider (change their place/order)
- [x] Probe interval by list criticality (critical 30s / non-critical 60s defaults, min 10s, editable from Settings) — reframed from "per-service override" (ADR-0017)
- [x] Network-change-triggered refresh: probe immediately when system network state changes (wifi on/off, ethernet plug, VPN up/down) instead of only on the interval timer. Use interface-change watching (`if-watch`: route socket on macOS, netlink on Linux, `NotifyIpInterfaceChange` on Windows) for wifi/ethernet/tunnel-interface VPNs. Additionally watch the route table (macOS `SCDynamicStore`/`PF_ROUTE`) to catch split-tunnel VPNs that change routes without changing interface IPs. Debounce burst events (~500ms) into a single probe round. (ADR-0018)
- [x] Export / import config (JSON file picker) — native save/open dialog; Config card in Settings (its actions take effect at once, not on Save); import guarded by an overwrite-confirmation modal (ADR-0019)
- [x] DB/config migration system: versioned schema so each new version's config changes apply automatically for existing users on upgrade — integer `schema_version` + numbered `store::migrate` runner (ADR-0019)
- [x] Wildcard endpoint probing (`*.host.com` → probe resolved subdomain)
- [x] Notification sound volume: one level for all alert sounds, slider in the Alerts card. Volume 0 mutes and leaves the Sound toggles alone (ADR-0026, ADR-0028)
- [x] `updateSettings` / `Settings.onSave` positional-argument debt (ADR-0026 follow-up) — replaced by one `SettingsPatch` object that also carries `hide_dock`, so Settings saves in one write (ADR-0030)
- [ ] Backend "probe round complete" signal — the frontend currently *infers* a settled probe round from silence (alert batch re-armed when what is owed changes, quiet = `timeout_ms + 1s`, hard cap 12s — ADR-0027). Only the backend knows when a round actually finished. Emitting that would cut worst-case alert latency (up to 12s today), drop the cap, and close the one case where the cap can still let a cross-wave double alert through: a hand-edited `config.json` whose `timeout_ms` makes the quiet period exceed 12s (not reachable from Settings).
- [ ] Endpoint-status detection: classify by HTTP status code (403/401/500 + any error-range response) as a distinct blocked/degraded state, not just TCP/HTTPS reachability. Block-page content heuristics (HTTP 200 but wrong body) out of scope — not a problem for now.
- [x] Probe accuracy: a confirm probe before a failure shows, no backoff while a service fails, all services re-checked when the internet returns (ADR-0014)
- [ ] HEAD→GET fallback: a server that never answers a `HEAD` reads Blocked. Left over from probe accuracy.
- [ ] Anonymous usage analytics — platform/OS split, app version, install/usage counts. Nothing wired yet; decisions below, all reversible. Needs an ADR (next free number in `docs/adr/`) when picked up.
  - **Backend: Aptabase, not Google Analytics.** GA is web-only (needs the Measurement Protocol for desktop) *and* `google-analytics.com` is blocked in Iran — our target audience — so GA would silently undercount exactly the blocked users we most care about. Aptabase is open-source, Tauri-native, privacy-first: no PII, no cookies, no device IDs; it hashes client IP + per-app salt server-side and discards every 24h; GDPR/CCPA/PECR compliant.
  - **Integration:** official `tauri-plugin-aptabase` (`Cargo.toml`) + `@aptabase/tauri` (JS), register `aptabase:allow-track-event` in the ACL. Plugin auto-attaches OS + app version; sends nothing on its own — every event is a manual `trackEvent(name, props)` (props ≤125 chars).
  - **Hosting: Aptabase Cloud (EU) free tier to start.** Risk: the ingestion endpoint may itself be filtered for some Iran users → those events lost (undercount); acceptable for rough metrics.
    - [ ] (optional, later) Self-host Aptabase on our own domain (Docker Compose) for full control + a sink we trust. Revisit once cloud proves events actually arrive from real users.
  - **Consent: disclosed, always-on, no in-app toggle** (document in README + privacy note). ⚠️ Reconsider before shipping: an always-on outbound beacon from a censorship tool is itself a signal and gives the user no control — opt-in (off by default, one Settings toggle) is the more defensible default for this audience.
  - **"Install count" caveat:** Aptabase's anonymous model counts daily sessions / active users, **not** lifetime installs (the user hash resets every 24h). For a true lifetime install count, generate a random install UUID stored in `config.json` and send it as an event property.

- [ ] Wake detection could replace the `visibilitychange` update-check hack (ADR-0015 / ADR-0029 follow-up) — both exist because the webview's timers freeze during sleep, but they detect it two different ways. `handleWake` in `App.tsx` is the more direct signal; folding `runUpdateCheck` onto it would remove the visibility listener and the `lastCheckRef` bookkeeping.
- [ ] `WAKE_GRACE_MAX_MS` is a fixed 20s guess at OS network re-establishment time (ADR-0029). A slow VPN reconnect exceeds it and gets the old offline-then-recovered pair. Revisit only if real machines show it.

- [x] Accessible dialogs (one native modal `Dialog`) and keyboard reordering (ADR-0010)
- [x] Restrictive CSP in `tauri.conf.json`
- [x] Failure reason, port and age of each reading on the rows (`src/utils/reading.ts`)
- [x] Age of the WAN reading on the IP chip
- [x] Alert when the exit country changes (ADR-0054)
- [x] Outage texts name what is down and what still works (`src/utils/outageText.ts`)
- [x] Checks follow the system proxy (ADR-0052)
- [x] "Tell me when it's back" for one service (ADR-0007)
- [x] Recent changes, in memory only (ADR-0055)
- [x] A switch to stop loading site icons from Google (`site_icons`)
- [ ] `timeout_ms` bounds check — not user-editable yet, only reachable by hand-edit or import (ADR-0030 follow-up).
- [ ] TS types generated from the Rust models (`ts-rs` / `specta`) instead of the hand-kept mirror in `src/types.ts`.
- [ ] Probe redirect policy has no automated test (needs a local TLS server): `Clients::direct` in `clients.rs`.
- [ ] Check the tray icons on Windows/Linux when those targets ship — they are drawn for macOS (44 px, shown 18 pt tall); gray Offline is low-contrast on a dark menu bar (ADR-0043).
- [ ] Parity check for the tray drawing: `trayIcons.tsx` (Settings picker) redraws `tray.rs`'s shapes by hand and only the colors are tested against `tokens.css` (ADR-0043). Generate one from the other, or test that both describe the same shapes.
- [x] Wildcard `Reachable`-masking of a list's `all_down` (ADR-0024 follow-up): a TCP-only endpoint no longer keeps a list (or a service) from reading down. One rule, `disconnected`, now drives `fully_failing`, `all_down` and cut-off (ADR-0048).
- [ ] Compute fully-blocked in the backend next to `all_down`, so the TCP-only rule lives in one language (`isFullyBlocked` in `src/utils/status.ts` mirrors `disconnected`, ADR-0048).
- [ ] Measure list heights for the masonry columns if lopsided columns become a real complaint: `toColumns` estimates a list's height from its service count (`src/utils/listColumns.ts`, ADR-0041).
- [ ] Native window vibrancy for the Glass look (needs `transparent` window config + a macOS private-API Cargo feature) — the blur is CSS-only today (ADR-0032).
- [ ] Look at the Glass look, the orb motion and the list-name glide in the real WKWebView (macOS app), and on Windows/Linux when those targets ship — they were only checked in Chromium (ADR-0037, ADR-0038, ADR-0039).
- [ ] Native checks of the 2026-12-25 changes. None was run in the real app:
  - [ ] Restart after an update when Launch at login started Qanary: one copy and one menu-bar icon remain (ADR-0001).
  - [ ] First launch of a downloaded DMG with the ad-hoc signature (ADR-0001).
  - [ ] IPC, site icons and sounds under the new CSP in WKWebView.
  - [ ] A real sleep and wake. (An alert after 15 minutes with the window hidden was run on macOS 27.)
  - [ ] A click on the Dock icon and on the menu-bar icon, with the window closed, behind others, on another Space, minimized, and with Hide Dock icon on.
  - [ ] VoiceOver or keyboard press on the menu-bar icon: with tray-icon 0.25 it may open nothing, because the menu is no longer attached (ADR-0008).
  - [ ] A real VPN, DNS and system proxy change (ADR-0018, ADR-0052).
  - [ ] The login item repair after the app is moved (ADR-0009).
  - [ ] Dialog focus and keyboard reordering in WKWebView.
  - [ ] The macOS notification question at first launch, and `banner_permission` after Allow, after Don't Allow
    and with the banner style off (ADR-0007). Banners through `UNUserNotificationCenter` were run, allowed only.
  - [ ] The button that opens Qanary's page in System Settings (ADR-0007).
- [ ] Favicons: sites hosted inside Iran often have no Google s2 icon, so they show the first letter. Consider a bundled fallback or a per-service icon (ADR-0032).
- [ ] Bundle id `com.qanary.app` stays. Renaming it orphans every user's config dir unless it ships with a migration and an ADR.

### Optional features
- [ ] Status widget (macOS first, then Windows/Linux)
- [ ] Windows/Linux: keyboard shortcuts for Add list / Edit order / Settings / Refresh without a menu bar (the app menu is macOS-only, ADR-0045), and platform shortcut text in the ☰ drawer's tips (ADR-0047)

## Known limitations

- Block pages that serve valid HTTPS 200 are indistinguishable from "up".
- SOCKS-only proxies, PAC files and proxy auto-discovery are not supported: those checks go direct. The IP
  lookup does not read the macOS proxy exceptions (ADR-0052).
- Linux and Windows ignore a network change in the first second after launch; the interval timer catches it
  (ADR-0018).
- While the network keeps changing, the first result can take about 45 s: 30 s of restarts, then one round
  (ADR-0014).
- Below macOS 14 the system can still slow a hidden window, so an alert can come late (ADR-0007).
- A blocked HTTPS service on a port other than 443 reads "TCP only" (ADR-0021).

