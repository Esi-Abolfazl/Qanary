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
import { awaitsReading, joinNames, plain, stillWorks, unreachableText } from "./outageText";
import { isFullyBlocked, isUnreachable } from "./status";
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

/** The channels of one direction that can reach the user now. */
const channels = (dir: Dir, config: Config | null) => ({
  notify: !!config?.[`${dir}_notify`],
  sound: soundAudible(config?.[`${dir}_sound`], config),
});
const reaches = (dir: Dir, config: Config | null): boolean => {
  const { notify, sound } = channels(dir, config);
  return notify || sound;
};

/**
 * Resolve the direction a pending transition should alert as. "blocked" implies
 * all_down, so it supersedes the plain outage alert — but if neither blocked channel
 * can reach the user (notify off, and sound off *or* muted), fall back to "down" so a
 * fully-blocked critical outage is never silently swallowed.
 */
export function effectiveDir(dir: Dir, config: Config | null): Dir {
  return dir === "blocked" && !reaches("blocked", config) ? "down" : dir;
}

/** Notification text for the critical lists that went one way in a batch. `lists` = every list,
 *  `outageAt` = `outageSeenAt`. */
export function buildMessage(
  dir: Dir,
  names: string[],
  lists: ListStatus[],
  outageAt: number,
): { title: string; body: string } {
  if (dir === "down") {
    // Rare without a cut-off, but real: a CDN's block page proves the network while every list fails.
    if (!lists.some((l) => l.services.some((s) => s.endpoints.some((e) => e.state === "up"))))
      return { title: "Total outage", body: "None of your lists are working." };
    return { title: "Outage", body: plain(unreachableText(names, lists, outageAt)) };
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
      ...stillWorks(lists, outageAt),
    ]),
  };
}

type Country = { code: string; name: string };

/** What the user was last told, or already knew when Qanary first measured it. */
export interface Told {
  /** Per list id. `heard: false` = nobody was told about this outage: "You're offline" covered it, or
   *  no channel was on for it. Its recovery is still owed, and so is the outage itself once a channel
   *  works. No entry = the list is empty. */
  lists: ReadonlyMap<string, { dir: Dir; heard: boolean }>;
  offline: boolean;
  /** The last exit country told. A failed lookup never clears it. */
  country: Country | null;
  /** The last country code per IP provider. Two providers can see two different exits (a VPN that
   *  sends domestic hosts direct), so only a provider's own answers show a change. */
  countries: ReadonlyMap<string, string>;
}

const levelOf = (l: ListStatus): Dir => (!l.all_down ? "up" : isFullyBlocked(l) ? "blocked" : "down");

const countryOf = (s: Snapshot): Country | null =>
  s.wan?.country_code
    ? { code: s.wan.country_code, name: s.wan.country_name || s.wan.country_code }
    : null;

/** The user changed which hosts the list has, and no host that stayed changed state. Compared by
 *  address: saving a service gives its endpoints new ids even when only the label changed. */
function onlyEdited(was: ListStatus, l: ListStatus): boolean {
  const hosts = (x: ListStatus) =>
    new Map(x.services.flatMap((s) => s.endpoints.map((e) => [`${e.host}:${e.port}`, e.state])));
  const [before, now] = [hosts(was), hosts(l)];
  const kept = [...now].filter(([host]) => before.has(host));
  const same = kept.length === now.size && now.size === before.size;
  return !same && kept.every(([host, state]) => before.get(host) === state);
}

/**
 * Take in a settled Snapshot everything that must never alert: the first reading of anything, a
 * list that isn't critical, and a level that only an edit of the list changed since `prev`, the
 * last settled Snapshot. An empty list has no level at all, so its first service is a first reading.
 */
export function observe(told: Told | null, s: Snapshot, prev: Snapshot | null): Told {
  const lists = new Map<string, { dir: Dir; heard: boolean }>();
  for (const l of s.lists) {
    if (!l.services.some((sv) => sv.endpoints.length > 0)) continue;
    const known = told?.lists.get(l.id);
    const was = prev?.lists.find((x) => x.id === l.id);
    // An outage that is still owed outlives an edit.
    const owes = !!was?.all_down && l.all_down && (known?.dir === "up" || !known?.heard);
    const silent = !known || !l.critical || (!!was && !owes && onlyEdited(was, l));
    lists.set(l.id, silent ? { dir: levelOf(l), heard: true } : known);
  }
  const now = countryOf(s);
  const country = told?.country ?? now;
  const countries = new Map(told?.countries);
  if (now && s.wan && (!countries.has(s.wan.provider) || now.code === country?.code))
    countries.set(s.wan.provider, now.code);
  return { lists, offline: told ? told.offline : s.cut_off, country, countries };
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
  /** The Cut off the user knows about is over. */
  online: boolean;
  down: string[];
  blocked: string[];
  up: string[];
  /** Services the user asked about ("Tell me when it's back"). */
  back: string[];
  country: boolean;
}

/**
 * Services the user asked about ("Tell me when it's back"), by id. The value says whether the whole
 * service was unreachable then: a group is back as soon as one of its hosts works, unless the user
 * asked while only some of them failed.
 */
export type Armed = ReadonlyMap<string, boolean>;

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
  armed: Armed,
  config: Config | null,
): Owed | null {
  const owed: Owed = {
    offline: false, online: false, down: [], blocked: [], up: [], back: [], country: false,
  };
  if (s.cut_off && reaches("down", config)) {
    owed.offline = !told.offline;
    return owed.offline ? owed : null;
  }
  for (const l of currentLists(s, config)) {
    const known = told.lists.get(l.id);
    if (!l.critical || !known) continue;
    const dir = effectiveDir(levelOf(l), config);
    // Blocked is one step more specific than down, so it is told after "down". The way back from
    // blocked to down is not news: the outage never ended.
    const news = dir !== known.dir && !(dir === "down" && known.dir === "blocked");
    // Without a channel it stays unheard, and must not keep a batch open.
    const unheard = dir !== "up" && !known.heard && reaches(dir, config);
    if (news || unheard) owed[dir].push(l.id);
  }
  if (!s.cut_off) {
    owed.online = told.offline;
    owed.back = s.lists
      .flatMap((l) => l.services)
      .filter((sv) =>
        armed.get(sv.id)
          ? !isUnreachable(sv) // settled, so no host is Checking
          : armed.has(sv.id) && (sv.state === "up" || sv.state === "reachable"),
      )
      .map((sv) => sv.id);
    const country = countryOf(s);
    const before = told.countries.get(s.wan?.provider ?? "");
    owed.country =
      !!country && !!before && country.code !== before && country.code !== told.country?.code;
  }
  return Object.values(owed).some((v) => (Array.isArray(v) ? v.length > 0 : v)) ? owed : null;
}

/** The outage message would name what still works, and a reading from after the outage can still come. */
export const awaitsProof = (
  owed: Owed,
  s: Snapshot,
  config: Config | null,
  outageAt: number,
): boolean =>
  owed.down.length + owed.blocked.length > 0 && awaitsReading(currentLists(s, config), outageAt);

/**
 * Fire what a settled Alert batch owes and return what the user has now been told. One sound per
 * batch, the worst news first. An exit-country change in the same batch rides on the banner that is
 * already shown instead of adding a second one. `back` = the services to disarm.
 */
export function fireBatch(
  told: Told,
  s: Snapshot,
  armed: Armed,
  config: Config | null,
  outageAt: number,
): { told: Told; back: string[] } {
  const owed = owedAlerts(told, s, armed, config);
  if (!owed) return { told, back: [] };

  if (owed.offline) {
    if (config?.down_notify)
      void notify("You’re offline", "Can’t reach the internet. Check your connection.");
    if (config?.down_sound) playSfx(downSfx, config?.notify_volume);
    const lists = new Map(told.lists);
    for (const l of s.lists) {
      if (l.critical && l.all_down && lists.get(l.id)?.dir === "up")
        lists.set(l.id, { dir: "down", heard: false });
    }
    return { told: { ...told, lists, offline: true }, back: [] };
  }

  const banners: { title: string; body: string }[] = [];
  const current = currentLists(s, config);
  const lists = new Map(told.lists);
  const sounds: string[] = [];
  for (const dir of ["blocked", "down", "up"] as const) {
    const ids = owed[dir];
    if (ids.length === 0) continue;
    const on = channels(dir, config);
    ids.forEach((id) => lists.set(id, { dir, heard: on.notify || on.sound }));
    const names = current.filter((l) => ids.includes(l.id)).map((l) => l.name);
    if (on.notify) banners.push(buildMessage(dir, names, current, outageAt));
    if (on.sound) sounds.push(dir === "up" ? upSfx : downSfx);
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
  if (owed.online && banners.length === 0 && sounds.length === 0) {
    // Or "You're offline" would stay the last thing the user heard.
    const on = channels("up", config);
    const names = current.filter((l) => l.all_down).map((l) => l.name);
    if (on.notify)
      banners.push({
        title: "Back online",
        body:
          names.length > 0
            ? plain(unreachableText(names, current, outageAt))
            : "Your connection works again.",
      });
    if (on.sound) sounds.push(upSfx);
  }
  const country = countryOf(s);
  const countries = new Map(told.countries);
  if (owed.country && country && s.wan) {
    countries.set(s.wan.provider, country.code);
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
      country: owed.country ? country : told.country,
      countries,
    },
    back: owed.back,
  };
}
