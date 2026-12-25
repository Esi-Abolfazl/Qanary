// Questions about a Snapshot that the alerts, the history, the hero and the rows all ask.

import type { ListStatus, ServiceState, ServiceStatus, Snapshot } from "../types";

/**
 * Is this snapshot a measurement, safe to diff for alerts? The backend's `settled` says no endpoint
 * is Checking, except that re-checking one service by hand marks just that row Checking and leaves
 * `settled` alone (so the rest of the app does not look like it is refreshing). A snapshot that still
 * has a Checking row is a placeholder for that row, not a result: diffing it would make the row's
 * own re-check look like a brand-new change (e.g. an already-blocked list "becoming" blocked).
 */
export function isSettled(s: Snapshot): boolean {
  return (
    s.settled &&
    !s.lists.some((l) => l.services.some((sv) => sv.endpoints.some((e) => e.state === "checking")))
  );
}

export const isFailing = (state: ServiceState): state is "down" | "blocked" =>
  state === "down" || state === "blocked";

/** Every host of the service fails. A group with one working host is not unreachable. */
export const isUnreachable = (s: ServiceStatus): boolean =>
  s.endpoints.length > 0 && s.endpoints.every((e) => isFailing(e.state));

/**
 * True when at least one endpoint in a list is blocked and every other one is blocked or
 * TCP-only: the fingerprint of whole-list TLS interception / filtering. A TCP-only `reachable`
 * endpoint is no evidence either way (filtering lets TCP through), as in the backend's
 * `disconnected` (ADR-0048). An up, down or checking endpoint disqualifies.
 */
export function isFullyBlocked(l: ListStatus): boolean {
  const states = l.services.flatMap((s) => s.endpoints.map((e) => e.state));
  return states.includes("blocked") && states.every((s) => s === "blocked" || s === "reachable");
}
