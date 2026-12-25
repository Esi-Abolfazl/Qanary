// Decide + fire alerts (notification + sound), gated by the per-direction Settings.
//
// What the user is owed is a comparison, not a queue of edges: `Told` is what they last heard,
// the settled Snapshot is what is true, and `owedAlerts` is the difference. So a blip that is over
// before its batch flushes owes nothing, a filtered list that flaps between down and blocked is
// announced once, and an outage or a wake can never leave a stale edge behind.
//
// `fireBatch` is the single owner of alert precedence for one settled Alert batch: Cut-off >
// blocked > outage (ADR-0027). App.tsx only decides *when* the batch is settled.

import type { Config, ListStatus, Snapshot } from "../types";
import { notify } from "./notify";
import { joinNames, plain, stillWorks, unreachableText } from "./outageText";
import { isFullyBlocked } from "./status";
import downSfx from "../assets/sounds/down.mp3";
import upSfx from "../assets/sounds/up.mp3";

export type Dir = "down" | "up" | "blocked";

/**
 * Play one alert sound at the configured Notification volume. The single gain path — every
 * `new Audio()` in the app goes through here.
 *
 * `volume` is the stored percent (0..100); `undefined` (config not loaded yet) reads as full.
 * 0 (muted) constructs no Audio at all, so silence costs nothing. `HTMLAudioElement.volume`
 * is linear amplitude, so 50 → 0.5.
 */
export function playSfx(src: string, volume: number | undefined): void {
  const pct = Math.min(100, Math.max(0, volume ?? 100));
  if (pct === 0) return;
  const audio = new Audio(src);
  audio.volume = pct / 100;
  void audio.play().catch(() => {});
}

/** Play the down sound at `volume` — the Settings slider's release preview. */
export function previewSound(volume: number): void {
  playSfx(downSfx, volume);
}

/**
 * Whether a Sound channel can actually be heard: its flag is on **and** the volume is above 0.
 * The single predicate for "audible" — a `*_sound` flag alone is not one, since `notify_volume`
 * is independent of the flags (ADR-0028) and `{sound: true, volume: 0}` is a legal, silent state.
 *
 * Every precedence/fall-back decision reads this, never the raw flag: a channel that can't be
 * perceived must not count as an alert the user received.
 */
export function soundAudible(
  flag: boolean | undefined,
  config: Config | null,
): boolean {
  return !!flag && (config?.notify_volume ?? 100) > 0;
}

/**
 * Resolve the direction a pending transition should alert as. "blocked" implies
 * all_down, so it supersedes the plain outage alert — but if neither blocked channel
 * can reach the user (notify off, and sound off *or* muted), fall back to "down" so a
 * fully-blocked critical outage is never silently swallowed.
 */
export function effectiveDir(dir: Dir, config: Config | null): Dir {
  if (
    dir === "blocked" &&
    !config?.blocked_notify &&
    !soundAudible(config?.blocked_sound, config)
  ) {
    return "down";
  }
  return dir;
}

/** Notification text for the critical lists that went one way in a batch. `lists` = every list. */
export function buildMessage(
  dir: Dir,
  names: string[],
  lists: ListStatus[],
): { title: string; body: string } {
  if (dir === "down") {
    // Rare without a cut-off, but real: a CDN's block page proves the network while every list fails.
    if (!lists.some((l) => l.services.some((s) => s.endpoints.some((e) => e.state === "up"))))
      return { title: "Total outage", body: "None of your lists are working." };
    return { title: "Outage", body: plain(unreachableText(names, lists)) };
  }
  if (dir === "up") {
    const critical = lists.filter((l) => l.critical);
    if (critical.length > 1 && critical.every((l) => !l.all_down))
      return { title: "Recovered", body: "All critical lists are back." };
    return {
      title: "Recovered",
      body: plain([...joinNames(names), ` ${names.length > 1 ? "are" : "is"} back.`]),
    };
  }
  return {
    title: "Blocked",
    body: plain([
      ...joinNames(names),
      ` ${names.length > 1 ? "look" : "looks"} blocked.`,
      ...stillWorks(lists),
    ]),
  };
}

type Country = { code: string; name: string };

/** What the user was last told, or already knew when Qanary first measured it. */
export interface Told {
  /** Per list id. "offline" = its outage was covered by the "You're offline" alert, so its recovery
   *  is still owed, and so is the outage itself if it outlives the Cut off. */
  lists: ReadonlyMap<string, Dir | "offline">;
  offline: boolean;
  /** The last exit country known. A failed lookup never clears it. */
  country: Country | null;
}

const levelOf = (l: ListStatus): Dir => (!l.all_down ? "up" : isFullyBlocked(l) ? "blocked" : "down");

const countryOf = (s: Snapshot): Country | null =>
  s.wan?.country_code
    ? { code: s.wan.country_code, name: s.wan.country_name || s.wan.country_code }
    : null;

/**
 * Take in a settled Snapshot everything that must never alert: the first reading of anything, a
 * list that isn't critical, and a list with nothing left in it (removing its last dead service is
 * not a recovery).
 */
export function observe(told: Told | null, s: Snapshot): Told {
  const lists = new Map<string, Dir | "offline">();
  for (const l of s.lists) {
    const known = told?.lists.get(l.id);
    const silent = !known || !l.critical || !l.services.some((sv) => sv.endpoints.length > 0);
    lists.set(l.id, silent ? levelOf(l) : known);
  }
  return {
    lists,
    offline: told ? told.offline : s.cut_off,
    country: told?.country ?? countryOf(s),
  };
}

/** The lists as the config has them now: a Snapshot lags a delete, a rename or an edit until the
 *  next round settles (audit A11). No config loaded yet: take the Snapshot's word. */
function currentLists(s: Snapshot, config: Config | null): ListStatus[] {
  if (!config) return s.lists;
  return s.lists.flatMap((l) => {
    const c = config.lists.find((x) => x.id === l.id);
    return c ? [{ ...l, name: c.name, critical: c.critical }] : [];
  });
}

/** The difference between what the user was told and what holds: list and service ids. */
export interface Owed {
  offline: boolean;
  /** The Cut off we announced is over. Silent, but it has to settle like any other change. */
  online: boolean;
  down: string[];
  blocked: string[];
  up: string[];
  /** Services the user asked about ("Tell me when it's back"). */
  back: string[];
  country: boolean;
}

/**
 * While Cut off holds, only the Cut-off alert speaks: every List is off *because* of it, so naming
 * Lists is redundant noise, and an exit country or a TCP-only "back" means nothing without a network.
 * Whatever loses to it stays owed, because `told` is not changed.
 *
 * The channel check mirrors `effectiveDir`'s fall-through, for the same reason: a rank the user
 * muted cannot outrank anything. With the down banner off and the down sound off *or* muted by
 * `notify_volume: 0`, the Cut-off alert is imperceptible, so it must not swallow a `blocked`
 * alert the user *did* opt into. Hence `soundAudible`, not the raw flag.
 */
export function owedAlerts(
  told: Told,
  s: Snapshot,
  armed: ReadonlySet<string>,
  config: Config | null,
): Owed | null {
  const owed: Owed = {
    offline: false, online: false, down: [], blocked: [], up: [], back: [], country: false,
  };
  if (s.cut_off && (config?.down_notify || soundAudible(config?.down_sound, config))) {
    owed.offline = !told.offline;
    return owed.offline ? owed : null;
  }
  for (const l of currentLists(s, config)) {
    const known = told.lists.get(l.id);
    if (!l.critical || !known) continue;
    const dir = effectiveDir(levelOf(l), config);
    // Blocked is one step more specific than down, so it is told after "down". The way back from
    // blocked to down is not news: the outage never ended.
    if (dir !== known && !(dir === "down" && known === "blocked")) owed[dir].push(l.id);
  }
  if (!s.cut_off) {
    owed.online = told.offline;
    owed.back = s.lists
      .flatMap((l) => l.services)
      .filter((sv) => armed.has(sv.id) && (sv.state === "up" || sv.state === "reachable"))
      .map((sv) => sv.id);
    const country = countryOf(s);
    owed.country = !!country && !!told.country && country.code !== told.country.code;
  }
  return Object.values(owed).some((v) => (Array.isArray(v) ? v.length > 0 : v)) ? owed : null;
}

/**
 * Fire what a settled Alert batch owes and return what the user has now been told. One sound per
 * batch, the worst news first. An exit-country change in the same batch rides on the banner that is
 * already shown instead of adding a second one. `back` = the services to disarm.
 */
export function fireBatch(
  told: Told,
  s: Snapshot,
  armed: ReadonlySet<string>,
  config: Config | null,
): { told: Told; back: string[] } {
  const owed = owedAlerts(told, s, armed, config);
  if (!owed) return { told, back: [] };

  if (owed.offline) {
    if (config?.down_notify)
      void notify("You're offline", "Can't reach anything. Check your connection.");
    if (config?.down_sound) playSfx(downSfx, config?.notify_volume);
    const lists = new Map(told.lists);
    for (const l of s.lists) {
      if (l.critical && l.all_down && lists.get(l.id) === "up") lists.set(l.id, "offline");
    }
    return { told: { ...told, lists, offline: true }, back: [] };
  }

  const banners: { title: string; body: string }[] = [];
  const current = currentLists(s, config);
  const lists = new Map(told.lists);
  const sounds: string[] = [];
  const ranks = [
    ["blocked", config?.blocked_notify, config?.blocked_sound, downSfx],
    ["down", config?.down_notify, config?.down_sound, downSfx],
    ["up", config?.up_notify, config?.up_sound, upSfx],
  ] as const;
  for (const [dir, notifyOn, soundOn, sfx] of ranks) {
    const ids = owed[dir];
    if (ids.length === 0) continue;
    ids.forEach((id) => lists.set(id, dir));
    const names = current.filter((l) => ids.includes(l.id)).map((l) => l.name);
    if (notifyOn) banners.push(buildMessage(dir, names, current));
    if (soundOn) sounds.push(sfx);
  }
  if (owed.back.length > 0) {
    // Asked for by name, so it ignores the "Back up" switches. The volume still applies.
    const names = s.lists
      .flatMap((l) => l.services)
      .filter((sv) => owed.back.includes(sv.id))
      .map((sv) => sv.label);
    banners.push(
      names.length === 1
        ? { title: plain([{ name: names[0] }, " is back"]), body: "You asked to be told." }
        : { title: `${names.length} services are back`, body: plain([...joinNames(names), "."]) },
    );
    sounds.push(upSfx);
  }
  const country = countryOf(s);
  if (owed.country && country) {
    if (config?.country_notify) {
      if (banners[0]) banners[0].body += ` Exit country is now ${country.name}.`;
      else
        banners.push({
          title: "Exit country changed",
          body: `Now ${country.name}. It was ${told.country?.name}.`,
        });
    }
    if (config?.country_sound) sounds.push(downSfx);
  }

  for (const { title, body } of banners) void notify(title, body);
  if (sounds[0]) playSfx(sounds[0], config?.notify_volume);
  return {
    told: {
      lists,
      offline: told.offline && !owed.online,
      country: s.cut_off ? told.country : (country ?? told.country),
    },
    back: owed.back,
  };
}
