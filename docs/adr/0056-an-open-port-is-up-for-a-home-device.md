# 0056. An open port is up for a home device

- **Status:** accepted (amends ADR-0021 for private addresses and ADR-0024's cut-off rule)
- **Date:** 2026-12-26
- **Deciders:** Esi-Abolfazl

## Context

Users add devices on their own network: a server, a router, a NAS. Few of them have HTTPS with a
certificate the Mac trusts. So they read "TCP only", or Blocked on port 443. A TCP-only endpoint is no
evidence either way (ADR-0048), so one device that was off made its whole list read down, while the
other devices answered.

That caution exists because filtering lets TCP through and breaks TLS. Nothing filters the path to a
device at home.

## Decision

**A host written as a private IPv4 address is `up` when its port accepts a TCP connection.** The check
stops there: no HTTPS request, and the latency is the time to connect. A closed port is `down`.

**Such an endpoint is no evidence about the internet.** It answers with the internet gone, so cut-off and
the witness (ADR-0014) leave it out, up or down. While it is `checking` it still holds cut-off back, because
the round is not finished.

Only the text the user wrote counts, never the address a name resolves to. DNS filtering answers a blocked
name with a 10.x address, and that must not read as up. The rule is `is_private_address` in `probe.rs`.

The offline text says "Can't reach the internet" instead of "Can't reach anything", because a home device
can still answer.

## Alternatives considered

- **Count every TCP-only endpoint as up:** rejected. A filtered list would read healthy (ADR-0048).
- **Ping (ICMP):** rejected. It says the machine is on, not that its service runs, and it needs a second
  kind of endpoint without a port.
- **A "home list" switch:** rejected. The address already says it, and a switch can be wrong.

## Consequences

### Positive:

- Home devices read green, and one that is off no longer takes the others down with it.
- A home device never hides "You're offline".

### Negative / accepted trade-offs:

- A VPN that accepts connections for a private address makes a device that is off read `up`.
- A device written by name (`nas.local`) keeps the internet rules.
- When the system proxy takes a private address on port 443, the proxy rules apply (ADR-0052).
- With only home devices in the config, the app never reads as offline.
