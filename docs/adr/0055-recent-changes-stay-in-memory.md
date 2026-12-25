# 0055. Recent changes stay in memory only

- **Status:** accepted
- **Date:** 2026-12-25
- **Deciders:** Esi-Abolfazl

## Context

Users want to know what dropped, when, and for how long. Qanary kept no history. A saved history shows
which filtered sites a person reached, at what time, and from which exit country. On a seized or shared
computer that is a risk for the people Qanary is made for.

## Decision

- **Recent changes** (`src/utils/history.ts`, `src/components/RecentChanges.tsx`) keeps the last 200
  changes in the webview's memory. It is never written to disk and never part of a config export.
- It takes the same settled Snapshots as the alerts, outside the wake window (ADR-0029), so a sleep is
  not an outage.
- One outage is one entry: the app when it is offline, else the list, else the service.
- The view has a Clear button and says that nothing is saved.

## Alternatives considered

- **Save it to a file:** survives a restart, but creates the record described above. It would need a
  separate opt-in and its own ADR.
- **Keep it in the backend:** a second consumer of settled Snapshots, and a new event, for one view.
- **Uptime percentages:** need a long history, so they need the file.

## Consequences

**Positive:** the question "what happened?" has an answer, and quitting Qanary removes it.

**Negative / accepted trade-offs:**

- A restart, an update or a config import or reset (both reload the window) empties the list.
- Something that already failed at launch has no entry. Its row shows a lower bound for the time.

**Follow-ups:** none.
