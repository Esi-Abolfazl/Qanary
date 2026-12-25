# 0052. Checks follow the system proxy

- **Status:** accepted
- **Date:** 2026-12-25
- **Deciders:** Esi-Abolfazl

## Context

Some VPN clients do not make a tunnel. They set the macOS system proxy. The browser then uses the
proxy, but Qanary connected directly: it showed a working site as Blocked, and the ISP's IP and flag.

## Decision

- `use_system_proxy` (Settings, default on) sends the HTTPS checks on port 443 and the WAN lookup
  through the system proxy. Wildcards and other ports stay direct.
- A proxied check has no TCP step, because a direct connect says nothing about the proxy's route. An
  answer is `up`. Any failure is `down` with the reason `proxy`, never `blocked`: the proxy hides
  where it failed. Exception: a CDN block page read through the proxy stays `blocked` (ADR-0051).
- The HTTP clients are one set in `clients.rs`. `rebuild` replaces it when the network, the proxy or the
  switch changes, because the proxy is read only when a client is built.
- The hero says when the checks go through the proxy (`Snapshot.via_proxy`).

## Alternatives considered

- **Always direct, with a note in the UI:** the result still differs from what the browser does.
- **Check both routes:** twice the requests, and two answers for one dot.
- **Support PAC files:** needs a JavaScript engine in the backend.

## Consequences

**Positive:** the status and the IP match the browser when a client sets an HTTPS proxy.

**Negative / accepted trade-offs:**

- SOCKS-only proxies, PAC files and auto-discovery are not seen: those checks go direct.
- The macOS list of proxy exceptions is not read. A LAN host on port 443 goes to the proxy, and can read
  `down`.
- A filtered site and a broken proxy both read `down`.
- Proxy environment variables come before the macOS settings. On Linux only they count. Only macOS
  reports a proxy change while Qanary runs.
- The updater follows the system proxy even with the switch off (a shared `reqwest` feature).

**Follow-ups:** the open limits are in [`docs/TODO.md`](../TODO.md).
