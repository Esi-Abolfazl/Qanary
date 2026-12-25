import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock notify to prevent Tauri plugin-notification from loading
vi.mock("./notify", () => ({ notify: vi.fn().mockResolvedValue(undefined) }));

import { buildMessage, effectiveDir, fireBatch, observe, type Armed, type Told } from "./alerts";
import type { Config, ListStatus, ServiceState, Snapshot } from "../types";
import { notify } from "./notify";

const mockNotify = vi.mocked(notify);

const baseConfig: Config = {
  schema_version: 1,
  lists: [],
  critical_interval_secs: 20,
  noncritical_interval_secs: 60,
  timeout_ms: 5000,
  ip_providers: [],
  down_notify: true,
  down_sound: false,
  up_notify: true,
  up_sound: false,
  blocked_notify: true,
  blocked_sound: false,
  country_notify: false,
  country_sound: false,
  notify_volume: 100,
  hide_dock: false,
  check_blocks: false,
  use_system_proxy: true,
  site_icons: true,
  status_icon: "rings",
  tray_filled: false,
  tray_shape: "same",
  auto_update: true,
  last_changelog_version: null,
};

/**
 * jsdom has no `Audio`. Stub it with a recorder so tests can assert both *whether* a sound was
 * constructed (volume 0 must construct none) and at what `.volume` it played.
 */
function stubAudio() {
  const instances: { src: string; volume: number }[] = [];
  vi.stubGlobal(
    "Audio",
    class {
      volume = 1;
      constructor(public src: string) {
        instances.push(this as unknown as { src: string; volume: number });
      }
      play() {
        return Promise.resolve();
      }
    },
  );
  return instances;
}

/** A list with one single-host service per state, named `name`, with `name` as its id. */
function list(name: string, states: ServiceState[], critical = true): ListStatus {
  return {
    id: name,
    name,
    icon: "",
    services: states.map((state, i) => ({
      id: `${name}-${i}`,
      label: `${name} ${i}`,
      state,
      endpoints: [
        { id: `${name}-${i}`, host: "h", port: 443, state, latency_ms: null, reason: null, checked_at: null },
      ],
    })),
    // As the backend rolls it up: TCP-only never keeps a list up (ADR-0048).
    all_down:
      states.some((s) => s === "down" || s === "blocked") && !states.includes("up"),
    collapsed: false,
    critical,
  };
}

const snap = (lists: ListStatus[], more: Partial<Snapshot> = {}): Snapshot => ({
  lists, overall: "green", wan: null, cut_off: false, settled: true, via_proxy: false, ...more,
});

const configFor = (s: Snapshot, more: Partial<Config> = {}): Config => ({
  ...baseConfig,
  lists: s.lists.map((l) => ({ ...l, services: [] })),
  ...more,
});

const NONE: Armed = new Map();

/** Tell the user about `next`, starting from `told` or from having seen `prev`. */
function settle(prev: Snapshot | Told, next: Snapshot, config: Partial<Config> = {}): Told {
  const before = "wan" in prev ? observe(null, prev, null) : prev;
  const seen = "wan" in prev ? prev : null;
  return fireBatch(observe(before, next, seen), next, NONE, configFor(next, config), 0).told;
}

/** A user-given name as a notification carries it: direction-isolated. */
const n = (name: string) => `\u2068${name}\u2069`;

beforeEach(() => {
  mockNotify.mockClear();
  stubAudio();
});

describe("effectiveDir", () => {
  it("keeps blocked when blocked_notify is on", () => {
    expect(effectiveDir("blocked", baseConfig)).toBe("blocked");
  });

  it("keeps blocked when only blocked_sound is on", () => {
    expect(
      effectiveDir("blocked", { ...baseConfig, blocked_notify: false, blocked_sound: true }),
    ).toBe("blocked");
  });

  it("falls back to down when both blocked toggles are off", () => {
    expect(
      effectiveDir("blocked", { ...baseConfig, blocked_notify: false, blocked_sound: false }),
    ).toBe("down");
  });

  // ADR-0028: `{sound: true, volume: 0}` is a legal state, so the flag alone is not audibility.
  // Without this, a muted blocked channel would keep the "blocked" direction and the alert would
  // vanish — no banner (notify off) and no sound (volume 0) — the ADR-0023 silent swallow.
  it("falls back to down when blocked_sound is on but the volume is muted", () => {
    expect(
      effectiveDir("blocked", {
        ...baseConfig,
        blocked_notify: false,
        blocked_sound: true,
        notify_volume: 0,
      }),
    ).toBe("down");
  });

  it("keeps blocked at volume 0 when the banner is still on", () => {
    expect(
      effectiveDir("blocked", { ...baseConfig, blocked_notify: true, notify_volume: 0 }),
    ).toBe("blocked");
  });

  it("passes down/up through unchanged", () => {
    expect(effectiveDir("down", baseConfig)).toBe("down");
    expect(effectiveDir("up", baseConfig)).toBe("up");
  });
});

describe("buildMessage", () => {
  const down = (name: string) => list(name, ["down"]);
  const iran = list("Iran", ["up", "up"], false);

  it("an outage names the list and what still works", () => {
    expect(buildMessage("down", ["Global"], [down("Global"), iran], 0)).toEqual({
      title: "Outage",
      body: `${n("Global")} is unreachable. ${n("Iran")} still works.`,
    });
  });

  it("joins two names, and counts from three on", () => {
    expect(buildMessage("down", ["A", "B"], [iran], 0).body).toContain(`${n("A")} and ${n("B")} are unreachable.`);
    expect(buildMessage("down", ["A", "B", "C", "D"], [iran], 0).body).toContain(
      `${n("A")}, ${n("B")} and 2 more are unreachable.`,
    );
  });

  it("Total outage only when no list has a working host", () => {
    expect(buildMessage("down", ["Global"], [down("Global"), list("Iran", ["blocked"], false)], 0)).toEqual({
      title: "Total outage",
      body: "None of your lists are working.",
    });
  });

  it("recovery names the lists, or all of them when there are several critical ones", () => {
    const [a, b] = [list("A", ["up"]), list("B", ["up"])];
    expect(buildMessage("up", ["A"], [a], 0).body).toBe(`${n("A")} is back.`);
    expect(buildMessage("up", ["A"], [a, down("B")], 0).body).toBe(`${n("A")} is back.`);
    expect(buildMessage("up", ["A"], [a, b], 0).body).toBe("All critical lists are back.");
  });

  it("blocked names each list", () => {
    expect(buildMessage("blocked", ["Global"], [list("Global", ["blocked"]), iran], 0)).toEqual({
      title: "Blocked",
      body: `${n("Global")} looks blocked. ${n("Iran")} still works.`,
    });
  });
});

// fireBatch owns the whole alert-precedence rule (cut-off > blocked > outage) for one settled
// Alert batch, so this block is the matrix that pins it (ADR-0027).
describe("fireBatch (alert precedence)", () => {
  const OFFLINE = ["You're offline", "Can't reach anything. Check your connection."] as const;
  const up = snap([list("Global", ["up", "up"])]);
  const down = snap([list("Global", ["down", "down"])]);
  const blocked = snap([list("Global", ["blocked", "blocked"])]);
  const offline = { ...down, cut_off: true };
  const audible = { down_notify: true, down_sound: true };

  it("cut-off with a list down → only the offline alert, and exactly one sound", () => {
    const sounds = stubAudio();
    settle(up, offline, audible);
    // The reported bug: this used to be two notifications and two sounds.
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith(...OFFLINE);
    expect(sounds).toHaveLength(1);
  });

  it("an announced cut-off stays silent; what it covered is told once it clears", () => {
    const told = settle(settle(up, offline), offline);
    expect(mockNotify).toHaveBeenCalledTimes(1);

    const after = settle(told, down);
    expect(mockNotify).toHaveBeenLastCalledWith("Total outage", expect.any(String));
    settle(after, down);
    expect(mockNotify).toHaveBeenCalledTimes(2);

    // Or its recovery, when the list came back with the network.
    settle(told, up);
    expect(mockNotify).toHaveBeenLastCalledWith("Recovered", `${n("Global")} is back.`);
  });

  it("a muted cut-off channel never swallows an opted-in blocked alert", () => {
    settle(up, { ...blocked, cut_off: true }, { down_notify: false, down_sound: false });
    // Same rule one level up: a sound at volume 0 is muted too (ADR-0028).
    settle(up, { ...blocked, cut_off: true }, {
      down_notify: false, down_sound: true, notify_volume: 0,
    });
    expect(mockNotify.mock.calls.map(([title]) => title)).toEqual(["Blocked", "Blocked"]);
  });

  it("an outage no channel could deliver is told once when one is on, and never blocks the next", () => {
    const muted = { down_notify: false, blocked_notify: false, up_notify: false };
    let told = settle(settle(up, down, muted), down, muted);
    expect(mockNotify).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) told = settle(told, down);
    expect(mockNotify.mock.calls.map(([title]) => title)).toEqual(["Total outage"]);
    // A recovery nobody could hear is still taken in, so the next outage is news.
    settle(settle(told, up, muted), down);
    expect(mockNotify).toHaveBeenCalledTimes(2);
  });

  it("already blocked does not fire again, not even by way of down", () => {
    let told = settle(up, blocked);
    for (const s of [down, blocked, down, blocked]) told = settle(told, s);
    expect(mockNotify.mock.calls.map(([title]) => title)).toEqual(["Blocked"]);
    // With both blocked switches off it reads as one plain outage.
    mockNotify.mockClear();
    const off = { blocked_notify: false };
    told = settle(up, down, off);
    for (const s of [blocked, down, blocked]) told = settle(told, s, off);
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it("down, then fully blocked: the more specific news is told too (ADR-0023)", () => {
    settle(settle(up, down), blocked);
    expect(mockNotify.mock.calls.map(([title]) => title)).toEqual(["Total outage", "Blocked"]);
  });

  it("only a fully blocked list is Blocked: a down host makes it an outage, TCP-only doesn't count", () => {
    settle(up, snap([list("Global", ["blocked", "down"])]));
    settle(up, snap([list("Global", ["blocked", "reachable"])]));
    expect(mockNotify.mock.calls.map(([title]) => title)).toEqual(["Total outage", "Blocked"]);
  });

  it("first reading, non-critical, emptied and deleted lists never alert", () => {
    settle(down, down);
    settle(snap([list("Iran", ["up"], false)]), snap([list("Iran", ["down"], false)]));
    settle(down, snap([list("Global", [])]));
    const told = observe(observe(null, up, null), down, up);
    fireBatch(told, down, NONE, { ...baseConfig, lists: [] }, 0);
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("uses the list's current name, not the snapshot's", () => {
    const told = observe(observe(null, down, null), up, down);
    const config = configFor(up);
    config.lists[0].name = "Renamed";
    fireBatch(told, up, NONE, config, 0);
    expect(mockNotify).toHaveBeenCalledWith("Recovered", `${n("Renamed")} is back.`);
  });
});

describe("notify_volume (the gain path)", () => {
  const up = snap([list("Global", ["up"])]);
  const down = snap([list("Global", ["down"])]);

  it("volume 0 constructs no Audio at all, but the banner still shows", () => {
    const sounds = stubAudio();
    settle(up, down, { down_sound: true, notify_volume: 0 });
    settle(up, { ...down, cut_off: true }, { down_sound: true, notify_volume: 0 });
    expect(sounds).toHaveLength(0);
    expect(mockNotify).toHaveBeenCalledTimes(2);
  });

  it("the volume is a linear amplitude, for every alert", () => {
    const sounds = stubAudio();
    settle(up, down, { down_sound: true, notify_volume: 50 });
    settle(down, up, { up_sound: true, notify_volume: 100 });
    settle(up, { ...down, cut_off: true }, { down_sound: true, notify_volume: 25 });
    expect(sounds.map((s) => s.volume)).toEqual([0.5, 1, 0.25]);
  });
});
