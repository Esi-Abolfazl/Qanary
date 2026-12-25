# 0007. Critical-List notifications via notification plugin, detected frontend-side

- **Status:** accepted; amended 2026-12-25 (what is compared: ADR-0054; one per-service exception; the macOS permission)
- **Date:** 2026-06-21
- **Deciders:** Esi

## Context

Qanary needs to alert the user when a **critical** list crosses its `all_down`
boundary — an outage (`false→true`) or a recovery (`true→false`), the project's
_Transition_ concept. Two forces shaped the design:

- A native OS notification is the only way to surface a state change while the
  window is minimized, and Tauri has no built-in notification API — this requires
  a new dependency.
- The project convention (CLAUDE.md) is "backend owns probe/rollup/persistence;
  tray reuses the snapshot." Detection naturally belongs in the backend. But sound
  playback is web-only — there is no Rust audio path today — and the webview is the
  sole consumer of snapshots until a tray exists. Putting detection in the backend
  would split the alert across two layers for no present benefit.

## Decision

- Add `tauri-plugin-notification` (Rust + JS halves) and grant the
  `notification:default` capability.
- Detect _Transitions_ in the **frontend** by diffing consecutive snapshots
  (`criticalTransitions` in `src/utils/transitions.ts`), keeping the previous
  snapshot in a `useRef`. The snapshot already exposes `all_down` and `critical`,
  so no backend contract changes.
- Gate notification and sound independently with two persisted `Config` flags
  (`notify_enabled`, `sound_enabled`), defaulting to `true`, threaded through
  `update_settings` and the Settings UI.
- Play the alert sound in the webview via HTML5 `Audio`. Re-encode the source
  clips from `.wav` to mp3 (48 kHz stereo, 192 kbps) and drop the wavs.
- Suppress alerts on the first snapshot after load (no prior baseline) to avoid an
  alert storm on launch; `checking` is never a failure so `all_down` stays false
  during the initial paint.

*Amended 2026-12-25:*

- The diff of consecutive snapshots is replaced by ADR-0054. Detection is still in the frontend, in
  `src/utils/alerts.ts`.
- **Per-service alerts stay out, with one exception the user asks for:** "Tell me when it's back" in the
  menu of a failing service. It speaks once, then clears itself. If the whole service was
  unreachable when the user asked, it speaks as soon as one of its hosts works. It ignores the Back up switches, because
  the user asked by name. It is in memory only.
- The alerts need the webview's timers while the window is hidden, so the window sets
  `backgroundThrottling` to `disabled` (`tauri.conf.json`). macOS honours it from version 14.
- **macOS banners go through `UNUserNotificationCenter`** (`banners.rs`), not through the plugin. The plugin uses
  the older system. It always answers "granted" on desktop, and macOS drops the banners of an app that is not
  allowed, with no error. Qanary reads the real permission (`banner_permission`) and asks for it at launch while
  macOS has not asked. Before, the first outage only brought up the question. **Never use both systems in one
  process:** after the first call to the new one, macOS refuses every banner sent the old way, and only the system log
  says so. The plugin still sends the banners on other systems, in `tauri dev` and on macOS 10.13. Its JS half is
  gone: the frontend calls `show_banner`. The one capability left, `allow-is-permission-granted`, is for the script
  that the plugin runs at page load.

## Alternatives considered

- **Backend detection + Rust audio crate (e.g. `rodio`)** — rejected: a heavier
  dependency, and sound would still need the webview anyway. There is no tray
  consumer yet, so moving detection to the backend now is premature (YAGNI).
- **Web Notification API without the plugin** — rejected: unreliable in WkWebView
  and it lacks a proper permission flow.
- **Keep the `.wav` sources** — rejected: ~1.8 MB for two short blips; mp3 at
  192 kbps is clean and small.

## Consequences

## **Positive:**

- Smallest diff; the backend stays minimal (the author is new to Rust).
- The snapshot contract is unchanged — `all_down` and `critical` were already
  exposed to the frontend.
- Notification and sound toggle independently and persist across restarts; the
  `serde(default)` flags keep old and new `config.json` mutually compatible.

## **Negative / accepted trade-offs:**

- Deviates from "backend owns rollup." When a tray ships, detection must move to
  the backend so tray and window share one alert source.
- No notifications while the app is fully closed (no background process pre-tray).

## **Follow-ups:**

- When the tray lands, relocate _Transition_ detection to the backend and have the
  tray and webview consume a single alert signal.
