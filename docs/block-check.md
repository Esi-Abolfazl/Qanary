# Cloudflare / Akamai block check (experimental)

How a site that refuses your IP stops reading green. Decision record: [ADR-0051](adr/0051-cdn-block-page-reads-as-blocked.md).

## The problem

Qanary's normal probe sends one HTTPS `HEAD` and counts **any** answer as `Up`. A site behind
Cloudflare or Akamai that has blocked your IP (a VPN's, often) answers `403` with a "you have been
blocked" page. The server is alive, so it read green, though you cannot use it.

## Turning it on

**Settings › Block check (experimental) › Check Cloudflare block** turns it on for every service
(`check_blocks` in `config.json`, default **off**; older configs load as off).

Each service can override it: Add / Edit service dialog → **Check Cloudflare block (experimental)**,
three choices. The **?** beside it explains the check in short.

| Choice | Stored on the service | The service is checked when |
|---|---|---|
| Default (shows the Settings value) | nothing (`check_block` absent) | the Settings switch is on |
| On | `"check_block": true` | always |
| Off | `"check_block": false` | never |

In Add mode the choice applies to every service added in that dialog. A service saved by 1.1.0 with the
switch on has `"check_block": true`, so it stays On. `Config::checks_block` is the one place that decides.

## What a probe does

For a service with the check on, per endpoint, after the usual `HEAD`:

| `HEAD` answer | What is remembered for this host and IP | Result |
|---|---|---|
| not a 403 from a known CDN | (anything) | `Up`; the host is forgotten |
| 403 from Cloudflare / Akamai | nothing yet | **one `GET`**, read the page; remember the answer |
| 403 from Cloudflare / Akamai | "blocked" by the same CDN | `Blocked`, **no request** |
| 403 from Cloudflare / Akamai | "clear" (read, not a block page) | `Up`, **no request** |

"Known CDN" = the `server` header is `cloudflare` or contains `akamai` (`AkamaiGHost`). The same rule
applies to the 30 / 60 s timer, a Refresh and a check of one list, service or host.

### Reading the page

The `GET` reads at most 16 KB and looks for the CDN's own error page, only when the status is 403.
Matching ignores case:

| CDN | The body must contain | And the CDN's page marker |
|---|---|---|
| Cloudflare | `you have been blocked` or `access denied` | `Cloudflare Ray ID` or `cf-error-details` |
| Akamai | `access denied` | `Reference &#35;` (encoded or plain) or `errors.edgesuite.net` |

The marker matters: every answer through Cloudflare carries `server: cloudflare`, so a site's own
"Access denied" 403 page would otherwise read as a block of your IP.

A challenge page ("Checking your browser"), a plain 403, a 5xx error or another CDN's wording is **not**
a block, and is remembered as clear. If the `GET` gets no answer (a timeout, a dropped route), nothing
is remembered and the site stays `Up`: the next probe reads again.

A match makes the endpoint `Blocked` with `cause: cloudflare | akamai`. The row and its
tooltip then say that the CDN blocked it.
Colours, counts, list rollups and alerts are the ordinary Blocked ones, with one exception: a CDN's block
page never counts towards **cut off**. The CDN answered over HTTPS, which proves the internet works.
The latency shown is the `HEAD`'s, never the `GET`'s.

## Memory: read once per IP

`BlockMemory` (`host:port` -> blocked / clear, in memory only) keeps what was found. It is emptied when:

- the **WAN IP changes** (the WAN lookup returns a different IP);
- the **network changes**: Wi-Fi, Ethernet, a VPN, the DNS servers or the system proxy (the network
  watcher), or the **Use the system proxy** switch;
- the **internet drops** (the app turns cut off);
- the app **restarts**;

and a host is forgotten alone when its `HEAD` is no longer a 403 from a CDN (the block lifted).

So switching a VPN on or off makes the first probe after it read each such site once, and nothing more
until the next change. The WAN lookup that follows the network event finds the new IP but does not clear
again: the network watcher already did, before the lookup began, so the memory was filled on the new
route. If the IP changes without a network event, the WAN lookup (every 5 minutes) clears it and,
**only if some enabled service has the check on**, probes every service at once, with no Checking paint.
This happens at most once per 30 s, because some proxies leave from another IP on every connection. The first lookup at launch clears nothing: the memory starts empty. With the check on
for no service, nothing about probing changes.

**Quick toggles.** The memory has a generation number that every clear bumps. A probe takes it before
it touches the network and hands it back when it writes; an answer from before a clear (a probe that
began on the VPN and ended after it was switched off) is dropped, so the old route's "blocked" cannot
shadow the new one.

## Cost

One `GET` (up to 16 KB) per site that answers a CDN 403, per IP. A `GET` that gets no answer is retried
on the site's next probe, until one is read. Sites that do not answer such a 403
cost nothing extra, and with the check off nothing changes at all. The normal `HEAD` probes (about
100–200 MB a day for the default lists) are untouched.

## Limits

- Only Cloudflare's and Akamai's wording is recognised; other firewalls still read `Up`.
- After an IP or network change the site flips within one probe round, not instantly.
- The log line `blockcheck: read host:port -> …` appears (run from a terminal) each time a page is read.
- A block that starts or ends without the IP changing is noticed only when the host's `HEAD` stops being a
  403 (it ends), or after the next IP or network change (it starts).
- The `GET` path is not covered by an automated test (it needs a TLS server); the decision, the memory,
  the cut-off and IP-change rules, the old-config default and the dialog are.

## Where it lives

| Piece | File |
|---|---|
| Decision (`verdict`), memory (`BlockMemory`, `Known`), recogniser (`block_cause`, `cdn_of`), `GET` (`block_page_cause`) | `src-tauri/src/probe.rs` |
| Clearing on IP change, cut-off | `src-tauri/src/scheduler.rs` (`memory_stale_after_lookup`), `probe.rs` (`note_cut_off`) |
| Clearing on network or proxy change | `src-tauri/src/commands.rs` (`refresh_in_background`, `mutate`) |
| `check_blocks`, `check_block`, `Config::checks_block` | `src-tauri/src/models.rs`, `src-tauri/src/commands.rs` |
| The Settings switch | `src/components/Settings.tsx` |
| The per-service choice and the ? | `src/components/ServiceModal.tsx` |
| The words in the row and the tooltip | `src/utils/reading.ts` |
