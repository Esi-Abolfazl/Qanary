# Qanary

Desktop connectivity monitor. Probes lists of services for reachability and shows a
traffic-light status. This glossary fixes the canonical domain terms.

## Language

**Service**:
One named thing the user wants reachable (e.g. "Claude", "Cursor"). Owns a label and one
or more Endpoints. Carries a single `enabled` flag for the whole service.
_Avoid_: site, host (a host is part of an Endpoint, not the Service)

**Endpoint**:
One `host:port` pair that a Service probes. A Service with several Endpoints is reachable
to varying degrees depending on how many of its Endpoints respond.
_Avoid_: host (bare), target, address

**Home device**:
An Endpoint whose host is written as a private IPv4 address (10.x, 172.16-31.x, 192.168.x). A name that
resolves to one is not a Home device, because DNS filtering answers with such addresses. It is no evidence
about the internet, so Cut off and the Witness leave it out (ADR-0056).
_Avoid_: LAN host, local service

**Endpoint state**:
The probe result for a single Endpoint: `up` / `reachable` / `blocked` / `down` / `checking`.
`blocked` = on port 443, TCP connected but HTTPS failed (likely interception), or a CDN refused the IP
with its own block page (ADR-0051).
`reachable` (blue, "TCP only") = TCP connected and HTTPS is not confirmed: a Wildcard endpoint, where
HTTPS is skipped, or a port other than 443 that does not answer HTTPS (ADR-0021). No latency recorded.
A **Home device** never reads `reachable` or `blocked` on the direct route: TCP connected is `up` (ADR-0056).
Through the system proxy there is no TCP step, and a failure is always `down` (ADR-0052).
A failing Endpoint also carries a **reason** (`FailReason` in `models.rs`) or the CDN's name.
_Avoid_: status

**Service state**:
The Service's displayed dot, computed **worst-wins** over its Endpoint states with
precedence `down > blocked > checking > up > reachable`. Reuses the Endpoint-state palette
(green/blue/orange/red/grey). `reachable` is a non-failure ranked below `up`: a single
fully-verified `up` Endpoint shows the Service green; blue shows only when *every* Endpoint
is `reachable` (TCP-only). A Service is **fully failing** when its Endpoints are
**disconnected**: none `up`, none `checking`, at least one `blocked` or `down`. A TCP-only
`reachable` Endpoint counts for neither side (ADR-0048).
_Avoid_: health, grade, severity (reserve "severity" for the overall app traffic light)

**List**:
A named, ordered group of Services (e.g. "Global", "Iran"). Rolls up to `all_down` when
its Endpoints, across every Service, are disconnected (health = red).
_Avoid_: group, category

**Severity**:
The overall app-level traffic light: `green` / `yellow` / `red`. Red when a **critical** List is
all_down or the app is Cut off. Yellow when only non-critical Lists are all_down. Distinct from
per-Service health: a failing Service in a working List leaves it green, and the hero says so in words.
_Avoid_: status, health

**Transition**:
A change in a **critical** List's `all_down`: `false→true` is an **outage**, `true→false` is a
**recovery**. An alert is not fired by the Transition itself but by the difference with what the user was
Last told. Non-critical Lists and per-Service flips do not alert, except for a Back alert.
_Avoid_: change, flip, event (when you mean this specific critical-List crossing)

**Last told**:
What the user last heard from an alert, or already knew when Qanary first measured it (`Told` in
`alerts.ts`). An alert is **owed** when a settled snapshot differs from it, so an outage that ends before
its alert has no recovery alert. An outage that "You're offline" covered, or that no channel could deliver,
is kept as **not heard**: its recovery is still owed, and so is the outage once a channel works (ADR-0054).
A change that only an edit of the List made is taken in without an alert.
_Avoid_: baseline (that is the last settled snapshot), pending

**Fully blocked**:
A List with at least one `blocked` Endpoint and every other Endpoint `blocked` or TCP-only
`reachable` (ADR-0048). The whole List is
TCP-reachable but TLS-intercepted (filtering / censorship), distinct from a List that is
`all_down` via real `down` (no route). A subset of `all_down`. Computed in the Frontend from
the snapshot's Endpoint states.
_Avoid_: all-blocked, censored (when you mean this exact rollup)

**Cut off**:
The app-wide situation where **no Service on the internet has a verified `up` Endpoint** (Home devices are
left out, ADR-0056) — every one is failing (`blocked`/`down`) or TCP-only `reachable`, with at least one real
`blocked`/`down`. A CDN's block page does not count as failing here: its answer proves the internet
works. Means "you can't reach the internet" (total censorship cut-off, or wifi off where a local proxy/VPN still completes the TCP handshake so failures read `blocked` not
`down`). Forces overall Severity `red` and a distinct "offline" hero headline, overriding the
per-Endpoint `blocked`/`down` distinction (meaningless when nothing is reachable). Distinct
from **Fully blocked** (one List, TLS-intercepted) — Cut off is the whole app and admits
`down` too.
_Avoid_: offline (bare — the copy word, not the rule), all-down (that is the per-List rollup)

**Cut-off alert**:
The notification + sound owed when the app is **Cut off** and the user was not told yet, with fixed
app-wide copy ("You're offline") rather than any List name. Gated by the same switches as the outage
alert (`down_notify` / `down_sound`, the "Down or offline" row in Settings): it has no setting of its own.
Outranks every other alert: when Cut off holds, naming individual Lists is redundant noise, so only this
alert speaks (see Alert batch). When it ends and nothing else in the batch speaks, one **Back online** alert
goes out on the "Back up" switches and names the Lists that are still unreachable.
_Avoid_: offline notification (bare), total-outage alert ("Total outage" is the *outage* alert's
copy when no List has an `up` Endpoint, a different event)

**Alert batch**:
The single alert the app emits per **settled** probe round. Because Status deltas arrive
per-Service, one round's changes land at different instants; batching waits for the round to go quiet,
then speaks once at the highest rank that is owed: **Cut-off alert > Blocked-list alert > outage**
(ADR-0027). A rank that loses is still owed, because the user was not told, so an outage that outlives the
Cut off is announced once Cut off clears. A rank the user has muted cannot outrank anything: it falls
through to the next audible one. A later round may still escalate (an outage, then Cut off, alerts twice:
the second is new information). When nothing is owed any more, the batch is dropped. An outage message says
that another List still works only when a check after the outage proves it. The batch waits for that check,
at most 20 s, then speaks without the sentence.
_Avoid_: alert window, debounce, throttle (those describe the timing mechanism, not the rule)

**Blocked-list alert**:
An alert (`blocked_notify` and `blocked_sound`, both default on, the down sound asset) owed when a
**critical** List is **Fully blocked**. It speaks instead of the plain outage alert. With both switches
unable to reach the user it falls back to the outage alert. Once per outage: the way back from blocked to
down is not news. No recovery alert of its own: the List's ordinary recovery covers it. Non-critical Lists
never alert (ADR-0023).
_Avoid_: blocked notification (bare), outage (reserve outage for the critical-List Transition)

**Exit country alert**:
An alert (`country_notify` default on, `country_sound` default off) owed when an IP provider reports another
country than it did before, and not the one last told: often a VPN that dropped. A provider's first answer
is taken in silently, because two providers can see two different exits. It is added to a banner that is
already due, so an outage stays one notification.
_Avoid_: IP change alert (a new IP in the same country says nothing), VPN alert

**Back alert**:
The one-shot "Tell me when it's back" the user sets on one failing Service. It speaks once when that
Service is `up` or `reachable` again, or, when it was wholly unreachable at that moment, as soon as one of
its Endpoints works. Ignores the recovery switches, and lives in memory only (ADR-0007).
_Avoid_: per-service alert (there is no standing one), recovery (reserve it for the critical-List
Transition)

**Recent changes**:
The view of what dropped or came back since launch, with how long it lasted. In memory only, never saved
or exported (ADR-0055).
_Avoid_: log, history file, uptime

**Notification volume**:
The single output level applied to every alert sound the app plays (`down.mp3`, `up.mp3`),
stored as `notify_volume`: a percentage `0..100` in steps of 1, default 100. `0` means **muted**.
Attenuates only Qanary's own sound assets; it has no bearing on the native OS notification banners (the
`*_notify` toggles), which carry no app-controlled audio. **Independent** of the `*_sound` flags: the
flags choose which alerts make a sound, the volume chooses how loud, and volume 0 never changes a flag.
`soundAudible` in `alerts.ts` is the only test for "the user can hear this" (ADR-0028).
_Avoid_: sound level, gain, mute flag (muted is `notify_volume = 0`, not a separate flag)

**WAN info**:
The egress identity shown in the header: current public/WAN IP address plus its geolocated
country name, 2-letter code, and flag emoji. Resolved by the WAN task (try IP providers in
order, then geolocate), on a slower cadence than Service probes and immediately on a
network/VPN change, a proxy change, or a List that goes down or comes back. Must reflect the **current**
route at check time (the system proxy's when it is used, ADR-0052): a stale IP after a network change is a
defect. It names the IP provider that answered, because two providers can see two different exits.
_Avoid_: local IP, endpoint address (WAN info is the outward-facing egress IP, not an Endpoint's host)

**Service probe task**:
One independent async task per enabled Service, owning that Service's probe cadence and
its last-known state. Tasks run concurrently (bounded by a shared concurrency limit), so
one slow Service never blocks the others.
_Avoid_: worker, thread, job, scheduler (one shared scheduler is exactly what this replaces)

**Status delta**:
The per-Service push a Service probe task emits the instant its probe lands: that Service's
new status plus its List's recomputed `all_down` and the new overall Severity. The Frontend
merges a delta into its local Snapshot. Distinct from the full Snapshot push.
_Avoid_: update, patch, event (bare)

**Self-update check**:
Querying the GitHub release endpoint (via the Tauri updater) for a newer app **binary**
version — distinct from a Service probe, which checks reachability. Runs at startup, on the
manual Settings button, and on a background interval. Always returns the *latest* available
version, so a re-check supersedes any older pending version.
_Avoid_: update (bare — reserved for Status delta), refresh (refresh = re-probe Services)

**Changelog entry**:
One `## [version]` section of CHANGELOG.md (dev-only subsections stripped for the modal).
The "What's new" modal shows a *list* of entries — every version released since the user
last saw notes — newest expanded, older collapsed.
_Avoid_: release note (bare), section

**Wildcard endpoint**:
An Endpoint whose host is written `*.domain` (e.g. `*.cursor.sh`). The wildcard is stored
literally and shown verbatim in the UI; at probe time the backend swaps the `*` for a fresh
random label (e.g. `<rand>.cursor.sh`) so it tests the wildcard zone's reachability rather
than the (often dead) apex. One Endpoint, one probe — not an enumeration of subdomains.
Probed **TCP-only**: the synthesised label rarely matches the zone's TLS cert, so HTTPS is
skipped: TCP-ok → `reachable` (blue), TCP-fail → `down`; never `blocked`, never latency. Always probed
direct, never through the system proxy.
_Avoid_: glob, pattern, apex (the apex is the bare domain, which is what this avoids probing)

**Probe round**:
Everything measured since the last Checking paint: launch, Refresh, a config edit or a network change starts
one. It is over when the snapshot is **settled** (no Endpoint is `checking`). A result from an older round
is dropped (ADR-0031). A re-check of one Service or List is not a round. When network changes have kept the
snapshot unsettled for 30 s, a further one starts a sweep, not a round (ADR-0014).
_Avoid_: cycle, refresh (Refresh is one way to start it)

**Sweep**:
Every Service and the WAN probed at once with no Checking paint, in the same round. Sent when the internet is
back, when a new WAN IP needs the block pages read again, and at the 30 s ceiling. A **partial sweep** skips the
Services that already fail. It asks if the internet is still there, when a List goes down outside a round or a
Service stops answering while a List is down (ADR-0014).
_Avoid_: refresh, round (a sweep never paints Checking)

**Witness**:
The first Service that still answers while a List is down. It is checked at the critical interval, because it is
the proof that the internet is there. When nothing answers, every Service is one (ADR-0014).
_Avoid_: canary (the app), heartbeat (an icon look)

**Confirm probe**:
The second probe, about 2 s later, before a scheduled failure of a working Endpoint is shown. Only its
result is published (ADR-0014).
_Avoid_: retry, flip confirmation (the reverted ADR-0022 design)

**Effective interval**:
The actual sleep a Service probe task waits before its next probe: the List's base interval
(`critical_interval_secs` or `noncritical_interval_secs`) with jitter (a small random spread so tasks
don't all probe in lockstep). A failing Service keeps the same interval: there is no backoff.
_Avoid_: delay, period, cadence (when you mean this computed value)
