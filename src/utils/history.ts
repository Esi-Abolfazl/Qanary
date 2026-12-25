// "Recent changes": what dropped or came back, when, and how long it lasted. In memory only, never
// saved or exported: a file would show which filtered sites the user reached and when. App.tsx feeds
// it settled Snapshots outside the wake grace, the same ones the alerts compare.

import type { ServiceState, ServiceStatus, Snapshot } from "../types";
import { isFailing, isUnreachable } from "./status";

const MAX_ENTRIES = 200;

export interface HistoryEntry {
  id: number;
  kind: "app" | "list" | "service";
  /** Kept as it was: a later rename or delete doesn't rewrite the past. */
  name: string;
  icon: string;
  from: ServiceState;
  to: ServiceState;
  at: number;
  /** When a failing entry ended. null = still failing. */
  until: number | null;
  /** It was already failing before `at`, hidden behind an outage of its list or of everything. */
  atLeast: boolean;
  /** A list's service count. */
  services: number;
  /** Exit country at that moment. null = unknown. */
  country: string | null;
}

/** Since when a service has failed in its present way. A re-check doesn't restart it. */
export interface FailingSince {
  state: "down" | "blocked";
  at: number;
  /** It already failed at the first measurement, so `at` is a lower bound. */
  sinceLaunch: boolean;
  /** Every host of the service fails, not just one of a group. */
  whole: boolean;
}

export interface History {
  /** Newest first. */
  entries: HistoryEntry[];
  /** By service id. */
  failing: ReadonlyMap<string, FailingSince>;
  /** What the log last said about each thing: "app", or the kind and id. */
  logged: ReadonlyMap<string, ServiceState>;
  /** The entry each failing thing is still adding time to. */
  open: ReadonlyMap<string, number>;
  nextId: number;
}

const failingNow = (s: ServiceStatus, old: FailingSince | undefined, first: boolean, now: number) => {
  if (!isFailing(s.state)) return null;
  const whole = isUnreachable(s);
  if (old && old.state === s.state && old.whole === whole) return old;
  return { state: s.state, at: now, sinceLaunch: first, whole };
};

/**
 * Take in one settled Snapshot. The first one is the starting point and logs nothing.
 *
 * One outage is one entry: while the app is offline only that is logged, and while a list is
 * unreachable only the list is. What still fails afterwards gets its own entry then.
 */
export function record(h: History | null, s: Snapshot, now: number): History {
  const failing = new Map<string, FailingSince>();
  const logged = new Map<string, ServiceState>();
  const open = new Map(h?.open);
  const fresh: HistoryEntry[] = [];
  const ended = new Set<number>();
  let nextId = h?.nextId ?? 1;

  function see(
    key: string,
    state: ServiceState,
    hidden: boolean,
    about: Pick<HistoryEntry, "kind" | "name" | "icon" | "services">,
  ) {
    const from = h?.logged.get(key);
    const was = open.get(key);
    // Behind a bigger outage: its own entry waits, but a failure already logged goes on.
    if (from !== undefined && hidden) return void logged.set(key, from);
    logged.set(key, state);
    if (from === undefined || from === state) return;
    if (was !== undefined) {
      ended.add(was);
      open.delete(key);
    }
    if (!isFailing(from) && !isFailing(state)) return; // up to TCP-only is not a drop or a return
    if (isFailing(state)) open.set(key, nextId);
    fresh.unshift({
      ...about,
      id: nextId++,
      from,
      to: state,
      at: now,
      until: null,
      atLeast: isFailing(state) && hiddenBefore.has(key),
      country: s.wan?.country_name || s.wan?.country_code || null,
    });
  }

  // Things whose outage was covered by a bigger entry until this Snapshot.
  const hiddenBefore = new Set<string>();
  const wasOffline = h?.logged.get("app") === "down";
  for (const l of s.lists) {
    if (wasOffline) hiddenBefore.add(`list:${l.id}`);
    if (wasOffline || h?.logged.get(`list:${l.id}`) === "down")
      l.services.forEach((sv) => hiddenBefore.add(`service:${sv.id}`));
  }

  see("app", s.cut_off ? "down" : "up", false, { kind: "app", name: "", icon: "", services: 0 });
  for (const l of s.lists) {
    const { name, icon } = l;
    see(`list:${l.id}`, l.all_down ? "down" : "up", s.cut_off, {
      kind: "list", name, icon, services: l.services.length,
    });
    for (const sv of l.services) {
      const since = failingNow(sv, h?.failing.get(sv.id), h === null, now);
      if (since) failing.set(sv.id, since);
      see(`service:${sv.id}`, sv.state, s.cut_off || l.all_down, {
        kind: "service", name: sv.label, icon: "", services: 0,
      });
    }
  }
  // A deleted list or service stops adding time.
  for (const [key, id] of open) {
    if (logged.has(key)) continue;
    ended.add(id);
    open.delete(key);
  }

  const old = h?.entries ?? [];
  const entries =
    fresh.length === 0 && ended.size === 0
      ? old
      : [...fresh, ...old.map((e) => (ended.has(e.id) ? { ...e, until: now } : e))].slice(0, MAX_ENTRIES);
  return { entries, failing, logged, open, nextId };
}
