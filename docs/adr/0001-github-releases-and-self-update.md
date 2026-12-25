# 0001. Distribute Qanary via GitHub Releases and self-update with Tauri's official updater

- **Status:** accepted; amended 2026-10-19 (install in the background, no restart); amended 2026-12-25 (restart command, ad-hoc signing, pinned actions)
- **Date:** 2026-06-16
- **Deciders:** Esi-Abolfazl

## Context

Qanary had no distribution mechanism and no way for existing installs to update themselves.
Users needed both a download page and an in-app update path. The project is macOS-first
(per CLAUDE.md), open-source on GitHub, and does not have an Apple Developer account for
notarization. Tauri v2 ships a first-party updater plugin and a companion GitHub Action
(`tauri-action`) that together handle signing, manifest generation, and release publishing —
making this a low-infrastructure choice that fits the project's stage.

## Decision

Use `tauri-apps/tauri-action@v1` triggered on `push: tags: v*` to build macOS aarch64 +
x86_64 binaries, sign them with a minisign keypair stored in GitHub Secrets, and publish
them as a non-draft GitHub Release. The release includes `.dmg` installers, `.app.tar.gz`
updater bundles with `.sig` files, and a `latest.json` manifest at a stable URL.

*Amended 2026-12-25:* every outside action is pinned to a commit SHA, because a moved tag could read the signing key.
Dependabot proposes the updates. The `publish` job is the only writer of `latest.json`.

For in-app updates, use `tauri-plugin-updater` polling `releases/latest/download/latest.json`.
The app checks silently on startup and shows a banner if an update is available; a manual
"Check for updates" button is always present. The user confirms before install; the app then
calls `tauri-plugin-process` to relaunch after installation. *Amended 2026-12-25:* the app's own
`restart_app` command relaunches it now, and the plugin is removed.

*Amended 2026-10-19:* with **Install updates automatically** on (Settings › System, default on,
`auto_update`), a background check that finds a release downloads it and calls `install()`
without relaunching. On macOS the plugin swaps `/Applications/Qanary.app` in place and the
running process carries on, so the next launch runs the new version. For most users that launch
is the login item at the next boot (the menu-bar icon is all they use), and a manual open works
the same, since the login item and the updater name the same bundle. Nothing restarts and
nothing asks. The confirm-and-relaunch flow stays: the hero's Restart (after a silent install it
only relaunches) and Settings' Install & restart. A failed background check retries after 5
minutes instead of 6 hours, because the login item starts before wifi/VPN are up (ADR-0015).
On Windows the plugin's `install()` runs the installer and exits the app, so this path must
become install-on-quit there before Windows ships (`shortcut:` in `src/update.ts`).

*Amended 2026-12-25:* the backend command `restart_app` (`commands.rs`) does the restart, not
`tauri-plugin-process`. On macOS it opens a new copy with `open -n` and then exits. When launchd
started Qanary (Launch at login), it kills the process group of the old copy, and a new copy started
as its child died with it. If `open` fails, the old copy stays and the app shows why. A download that
stops moving is abandoned (`src/update.ts`), and a failed background download retries after 5 minutes.

Apple code signing and notarization are skipped for now. The updater's own minisign
signature is independent of Apple signing and is sufficient for verifying update integrity.

*Amended 2026-12-25:* the bundle has an ad-hoc signature (`signingIdentity` in `tauri.conf.json`), so that the whole
bundle can be verified. It is not an Apple certificate, and Gatekeeper still blocks the first launch.

## Alternatives considered

- **Self-hosted update server** — rejected. Extra infrastructure with no benefit at this
  stage; GitHub Releases is free, reliable, and serves the `latest.json` manifest natively.
- **Manual-only updates** — rejected. Poor UX; users on restricted networks may not check
  GitHub often. Auto-check on startup is low-friction and matches the app's connectivity
  monitoring theme.
- **Auto-install without confirmation** — rejected. Restarting without notice is disruptive.
  The confirm-then-relaunch flow is safer and was explicitly chosen. *Amended 2026-10-19:*
  installing without a restart is now the default; restarting without notice is still rejected.
- **Cross-platform CI matrix now** — deferred. CLAUDE.md says mac-first. Windows and Linux
  can be added to the matrix later by adding entries to the `strategy.matrix`.

## Consequences

**Positive:**
- Free hosting on GitHub; no servers to maintain.
- Signed, verifiable updates via minisign (independent of Apple).
- Both manual download and in-app update work from day one.
- CI matrix is trivially extendable to Windows/Linux.

**Negative / accepted trade-offs:**
- The minisign private key is a long-lived secret. Losing it means all existing installs
  can no longer auto-update (they reject unverifiable manifests). Must be backed up securely.
- Builds without an Apple certificate trigger a Gatekeeper warning on first manual launch.
  *Amended 2026-12-25:* macOS 15 removed the right-click, Open way. The README has the current steps.
- *Amended 2026-12-25:* Qanary is made for macOS 12 or later with Safari 17.5 (`light-dark()`). An older one runs
  it with some wrong colours. The bundle sets no `minimumSystemVersion` of its own: the updater does not check
  it, so a raised minimum would replace a working copy with one that macOS refuses to open.
- The public key baked into a shipped binary cannot be rotated for those installs without
  a full reinstall. Key rotation is a breaking change to the update chain.

**Follow-ups:**
- Add Apple code signing / notarization when an Apple Developer account is available.
- Add Windows and Linux build targets to `.github/workflows/release.yml`.
- Consider a CHANGELOG generated from commit messages to populate `releaseBody`.
