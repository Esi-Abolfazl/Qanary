# 0054. Alerts compare with what the user was last told

- **Status:** accepted (replaces the edge queue of ADR-0027 and ADR-0029; their ranking and wake window stay); amended 2026-12-25 (review fixes, see below)
- **Date:** 2026-12-25
- **Deciders:** Esi-Abolfazl

## Context

Alerts came from a queue of edges between settled Snapshots. The queue did not know what the user had
heard. So a short blip played "Recovered" for an outage that was never announced, a filtered list
announced Blocked again at each flap, and deleting the last service of a down list was a "recovery".
Each separate patch conflicted with another one.

## Decision

- `Told` (`src/utils/alerts.ts`) holds what the user last heard. `owedAlerts` is the difference between
  `Told` and the settled Snapshot. `fireBatch` speaks and returns the new `Told`.
- When nothing is owed any more, `App.tsx` drops the open batch.
- The first reading of anything is taken in silently (`observe`). So is a list that is not critical or
  has no endpoints left.
- Blocked after down is news, once. Down after Blocked is not: the outage never ended.
- What loses to the Cut-off alert stays owed, because `Told` does not change for it.
- An exit country change is compared the same way. An unknown reading never clears the last one. When a
  banner is already due, the country is added to it.
- One batch plays one sound, for the worst news.

*Amended 2026-12-25:*

- **Heard.** `Told` keeps `{ dir, heard }` per list. `heard` is false when "You're offline" covered the
  outage, or when no channel was on for it. The recovery is still owed. The outage itself is owed as soon
  as it still holds, no Cut off covers it, and a channel for it works (Notify on, or an audible Sound).
- **Still works needs proof.** An outage message names a list as working only when one of its hosts was up
  at or after the moment the outage was seen (`outageSeenAt`). After a probe round, every reading of that
  round counts. The batch waits for that proof up to `ALERT_MAX_MS`. Without it the sentence is left out.
  The hero follows the same rule.
- **Back online.** When a Cut off that was told ends and nothing else in the batch speaks, one "Back
  online" goes out on the "Back up" channels. It names the lists that are still unreachable.
- **Country per IP provider.** A change needs two answers from the same provider, and a country other than
  the last one told. A provider's first answer is taken in silently. A VPN can send a domestic provider
  direct, so a fallback to it is not a change of exit.
- **Launch opens the wake window** (ADR-0029). An outage that is real at its end is the silent start.
- **An edit is not news.** When only an edit changed a list's hosts, and no host that stayed changed state,
  the new level is taken in silently. An outage that is still owed stays owed. An empty list has no entry.
- **Tell me when it's back** remembers how the service failed. Wholly unreachable then: it speaks when one
  host works again.

## Alternatives considered

- **Patch the queue for each case:** the fix for the blip (delete the pending entry) lost a real recovery.
- **Move the comparison to the backend:** sound and banners are in the webview (ADR-0007, ADR-0008).

## Consequences

**Positive:** no "Recovered" after a blip, one Blocked alert per outage, and nothing stale after a sleep.

**Negative / accepted trade-offs:**

- Flapping where each state is shorter than the quiet window announces nothing.
- An outage whose switches are off is not heard, but its recovery still speaks. Settings and a notice on
  the main window warn of this.
- An alert switch that is turned on while its condition already holds sends that alert once. This does not
  cover the exit country, or an outage that already held at the end of the launch window.
- An outage message can be up to `ALERT_MAX_MS` late while it waits for proof.
- When a VPN drops and only a provider that never answered before can answer, the country change is not
  announced.
- `Told` is in memory. A restart starts from the first reading, in silence.
- An IP lookup that ends after the outage batch gives the country its own banner.

**Follow-ups:** none.
