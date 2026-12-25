# 0054. Alerts compare with what the user was last told

- **Status:** accepted (replaces the edge queue of ADR-0027 and ADR-0029; their ranking and wake window stay)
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
- An exit country change is compared the same way. It needs two known countries, and an unknown reading
  never clears the last one. When a banner is already due, the country is added to it.
- One batch plays one sound, for the worst news.

## Alternatives considered

- **Patch the queue for each case:** the fix for the blip (delete the pending entry) lost a real recovery.
- **Move the comparison to the backend:** sound and banners are in the webview (ADR-0007, ADR-0008).

## Consequences

**Positive:** no "Recovered" after a blip, one Blocked alert per outage, and nothing stale after a sleep.

**Negative / accepted trade-offs:**

- Flapping where each state is shorter than the quiet window announces nothing.
- An outage whose switches are off counts as told, so its recovery still speaks. Settings warns of this.
- An alert switch that is turned on while its condition already holds sends that alert once.
- `Told` is in memory. A restart starts from the first reading, in silence.
- An IP lookup that ends after the outage batch gives the country its own banner.

**Follow-ups:** none.
