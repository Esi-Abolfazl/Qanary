# 0053. Checks trust the system's certificates and do not name the app

- **Status:** accepted
- **Date:** 2026-12-25
- **Deciders:** Esi-Abolfazl

## Context

Two properties of the HTTP clients gave wrong or unwanted results:

- They trusted only the bundled root certificates. A company network or an antivirus that inspects TLS
  uses its own root, installed in the keychain. The browser worked, but every site read Blocked.
- Each request said `User-Agent: Qanary/<version>`. Any monitored server, Iranian ones included, could
  link an IP address to a user of a censorship monitor.

## Decision

- The clients trust the bundled roots and the system's roots together. When the system store has no
  usable certificate, the bundled roots alone are used (`build` in `clients.rs`).
- Every probe and WAN request sends one generic, browser-like User-Agent (`USER_AGENT` in `clients.rs`).

## Alternatives considered

- **System roots only:** an old or damaged store would break every check.
- **An empty User-Agent:** a CDN can refuse it, and the site would then read wrongly.
- **Keep the app name, drop the version:** the server still learns that the user runs Qanary.

## Consequences

**Positive:** a TLS-inspecting network that the user's Mac trusts does not read as filtering. The
requests do not identify Qanary by name.

**Negative / accepted trade-offs:**

- Interception by a root in the keychain is not reported: the Mac trusts it, so Qanary does too.
- Building the clients reads the keychain. It took about 240 ms in one release-build measurement. It
  happens at launch, on a network change and when the proxy switch changes.
- The User-Agent is a fixed string and will age.

**Follow-ups:** none.
