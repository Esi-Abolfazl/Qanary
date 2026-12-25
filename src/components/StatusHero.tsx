import React, { Fragment, useEffect, useLayoutEffect, useRef } from "react";
import type { Severity, Snapshot, StatusIcon } from "../types";
import type { UpdatePhase } from "../App";
import { Canary } from "./Canary";
import { Icon } from "./Icon";
import { joinNames, unreachableText, type Text } from "../utils/outageText";
import { isFailing, isSettled, isUnreachable } from "../utils/status";
import { checkedText } from "../utils/time";
import { OrbIcon, OrbRefresh, type Mood } from "./orbIcons";

// Calm vs urgent microcopy, first match wins. One place so tone stays
// consistent (and is easy to localize later).
function heroCopy(snapshot: Snapshot | null, outageAt: number): { head: string; sub: Text } {
  if (snapshot?.lists.length === 0)
    return { head: "Nothing to watch", sub: ["Add a list to start monitoring."] };
  const services = snapshot?.lists.flatMap((l) => l.services) ?? [];
  if (snapshot && services.length === 0)
    return { head: "Nothing to watch", sub: ["Add a service to start monitoring."] };
  // Nothing measured yet, or a round in flight: its rollups are placeholders, not "All clear".
  if (!snapshot?.settled) return { head: "Checking…", sub: ["Checking your services."] };
  if (snapshot.cut_off)
    return { head: "You’re offline", sub: ["Can’t reach anything. Check your connection."] };
  if (snapshot.overall !== "green") {
    // Critical lists first: they are what the alarm is about.
    const down = snapshot.lists
      .filter((l) => l.all_down)
      .sort((a, b) => Number(b.critical) - Number(a.critical));
    return {
      head: snapshot.overall === "red" ? "Something’s wrong" : "Heads up",
      sub:
        down.length > 0
          ? unreachableText(down.map((l) => l.name), snapshot.lists, outageAt)
          : ["A list is unreachable."],
    };
  }
  const unreachable = services.filter(isUnreachable);
  const failing = unreachable.length;
  if (failing > 0) {
    const verb = failing === 1 ? "isn’t" : "aren’t";
    // Long names would grow the hero and push the lists down; the rows name them anyway.
    const short = failing <= 2 && unreachable.reduce((n, s) => n + s.label.length, 0) <= 40;
    return {
      head: "Some problems",
      sub: short
        ? [...joinNames(unreachable.map((s) => s.label)), ` ${verb} reachable.`]
        : [`${failing} of ${services.length} services ${verb} reachable.`],
    };
  }
  if (services.some((s) => s.endpoints.some((e) => isFailing(e.state))))
    return { head: "Some problems", sub: ["Some hosts aren’t reachable."] };
  return { head: "All clear", sub: ["Everything’s reachable."] };
}

function moodOf(
  snapshot: Snapshot | null,
  overall: Severity,
  busy: boolean,
  cutOff: boolean,
): Mood {
  if (busy) return "busy"; // refreshing: rings pulse
  const services = snapshot?.lists.flatMap((l) => l.services) ?? [];
  if (services.length === 0) return "idle"; // nothing to watch
  if (cutOff) return "offline";
  return overall === "green" ? "ok" : overall === "yellow" ? "warn" : "alarm";
}

/** An IPv6 address the short way (RFC 5952), which is how a URL writes its host. */
function shortIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  try {
    return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
}

/** The status orb — status badge + refresh button in one.
 *  The mood is drawn in the user's chosen style (Rings or Pulse); hover swaps it for a
 *  refresh arrow. Busy: the icon pulses and ripples go outward. Offline: Wi-Fi off, no refresh. */
function StatusOrb({
  icon,
  mood,
  busy,
  paused,
  heroRef,
  onClick,
}: {
  icon: StatusIcon;
  mood: Mood;
  busy: boolean;
  /** A dialog covers the page. */
  paused: boolean;
  heroRef: React.RefObject<HTMLElement | null>;
  onClick: () => void;
}) {
  const orbRef = useRef<HTMLButtonElement>(null);
  const first = useRef(true);
  // The last mood that was not busy: a refresh that changes nothing is not news.
  const settledMood = useRef<Mood | null>(null);

  // The Pulse light is SVG animation, which CSS can't pause. jsdom has neither method.
  useEffect(() => {
    const svg = orbRef.current?.querySelector<SVGSVGElement>("svg.orb-icon");
    if (paused) svg?.pauseAnimations?.();
    else svg?.unpauseAnimations?.();
  }, [paused, mood, icon]);

  // A mood change lands with a pop + ripple (+ a shake for the two alarms), and the
  // headline recoils. Classes are removed again so the next change can replay them.
  // A layout effect: the new headline must not paint once before its fade starts.
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      if (mood !== "busy") settledMood.current = mood;
      if (mood === "alarm") heroRef.current?.classList.add("hero-news");
      return;
    }
    const orb = orbRef.current;
    const hero = heroRef.current;
    if (!orb) return;
    // Before the check below: the cleanup dropped the timer that would have removed them.
    orb.classList.remove("orb-pop", "orb-ring", "orb-flash", "orb-shake");
    hero?.classList.remove("hero-recoil");
    const busyNow = mood === "busy"; // its ripples already show it
    if (!busyNow && mood === settledMood.current) return;
    const orbCls = busyNow ? ["orb-pop"] : ["orb-pop", "orb-ring", "orb-flash"];
    if (mood === "alarm" || mood === "offline") orbCls.push("orb-shake");
    void orb.offsetWidth; // restart the animations
    orb.classList.add(...orbCls);
    if (!busyNow) {
      // hero-news stays until React rewrites the class list, so a refresh can't replay it.
      hero?.classList.add("hero-recoil", "hero-news");
      settledMood.current = mood;
    }
    const t = setTimeout(() => {
      orb.classList.remove("orb-pop", "orb-ring", "orb-flash", "orb-shake");
      hero?.classList.remove("hero-recoil");
    }, 1300);
    return () => clearTimeout(t);
  }, [mood, heroRef]);

  return (
    <div className="orb-wrap">
      <span className="orb-glow" aria-hidden="true" />
      <button
        ref={orbRef}
        className={`status-orb${busy ? " status-orb-busy" : ""}`}
        data-icon={icon}
        onClick={onClick}
        // Offline means this machine has no network: a refresh can't fix that, and the scheduled
        // checks pick the connection up again on their own.
        disabled={busy || mood === "offline"}
        aria-busy={busy}
        title={mood === "offline" ? "You’re offline. Qanary keeps checking on its own." : "Refresh now (⌘R)"}
        aria-label="Refresh"
      >
        <OrbIcon key={`${icon}-${mood}`} style={icon} mood={mood} />
        <span className="orb-refresh" aria-hidden="true">
          <OrbRefresh style={icon} />
        </span>
      </button>
    </div>
  );
}

export function StatusHero({
  snapshot,
  now,
  outageAt,
  icon,
  onRefresh,
  menu,
  updatePhase,
  downloadProgress,
  onDownload,
  onInstall,
  paused,
}: {
  paused: boolean;
  snapshot: Snapshot | null;
  now: number;
  /** When the newest list outage was seen: "still works" needs a newer reading. */
  outageAt: number;
  icon: StatusIcon;
  onRefresh: () => Promise<void>;
  menu: React.ReactNode;
  updatePhase: UpdatePhase | null;
  downloadProgress: number;
  onDownload: () => void;
  onInstall: () => void;
}) {
  const overall: Severity = snapshot?.overall ?? "green";
  const cutOff = snapshot?.cut_off ?? false;
  const wan = snapshot?.wan ?? null;
  // A one-off re-check marks its row Checking inside a settled snapshot. The sentence keeps
  // describing the last measurement meanwhile, or it would flash "Everything's reachable".
  const measuredRef = useRef<Snapshot | null>(null);
  if (snapshot && isSettled(snapshot)) measuredRef.current = snapshot;
  const copy = heroCopy(snapshot?.settled ? (measuredRef.current ?? snapshot) : snapshot, outageAt);

  // Gray + pulse while a round of probes is in flight (startup, refresh, a network change). That is
  // exactly an unsettled snapshot. Re-checking one site by clicking its name marks only that row
  // Checking and leaves the snapshot settled, so the hero keeps its real status meanwhile.
  const busy = snapshot === null || !snapshot.settled;
  const mood = moodOf(snapshot, overall, busy, cutOff);
  const heroRef = useRef<HTMLElement>(null);

  // A round's one-line "Checking…" must not pull the lists up: hold the sentence's last height.
  const subRef = useRef<HTMLDivElement>(null);
  const settledHeight = useRef(0);
  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el) return;
    if (busy) el.style.minHeight = `${settledHeight.current}px`;
    else {
      el.style.minHeight = "";
      settledHeight.current = el.offsetHeight;
    }
  });

  return (
    <header ref={heroRef} className={`hero hero-${mood}`} data-icon={icon}>
      <div className="hero-bar">
        <div className="hero-brand">
          <span className="logo-mark">
            <Canary size={34} />
          </span>
          <span className="hero-brand-name">Qanary</span>
        </div>
        {menu}
      </div>

      <div className="hero-main">
        <div className="hero-copy">
          <div role="status">
            <div className="hero-headline">{copy.head}</div>
            <div className="hero-sub" ref={subRef}>
              {copy.sub.map((p, i) => (typeof p === "string" ? p : <bdi key={i}>{p.name}</bdi>))}
            </div>
          </div>
          {snapshot?.via_proxy && (
            <div className="hero-sub">Checks go through the system proxy.</div>
          )}

          <div className="hero-footer">
            <div
              className="wan"
              title={
                wan
                  ? `${cutOff ? "Last IP: " : ""}${wan.ip}\n${wan.country_code ? `${wan.country_name} (${wan.country_code})` : "Country unknown"}. ${checkedText(wan.checked_at, now)}.`
                  : undefined
              }
            >
              {wan ? (
                <>
                  {cutOff && (
                    <span className={`wan-last${wan.ip.includes(":") ? " wan-last-v6" : ""}`}>Last IP</span>
                  )}
                  <span className="flag">{wan.flag_emoji || "🏳️"}</span>
                  <span className="wan-cc">{wan.country_code || "??"}</span>
                  <i className="wan-sep" aria-hidden="true" />
                  <span className="wan-ip">
                    {/* Too long for one line, it breaks after a colon. */}
                    {shortIp(wan.ip)
                      .split(/(?<=:)/)
                      .map((part, i) => (
                        <Fragment key={i}>
                          {i > 0 && <wbr />}
                          {part}
                        </Fragment>
                      ))}
                  </span>
                </>
              ) : (
                <span>IP not known yet</span>
              )}
            </div>

            {updatePhase === "available" && (
              <button
                className="update-btn"
                data-phase="available"
                title="Download the update"
                aria-label="Update"
                onClick={onDownload}
              >
                <Icon name="download" size={15} strokeWidth={3.3} />
                <span className="update-btn-text">Update</span>
              </button>
            )}
            {updatePhase === "downloading" && (
              <button
                className="update-btn"
                data-phase="downloading"
                disabled
                style={{ "--pct": `${downloadProgress}%` } as React.CSSProperties}
                aria-label={`Downloading the update, ${downloadProgress}%`}
              >
                <span className="update-btn-text">{downloadProgress}%</span>
              </button>
            )}
            {updatePhase === "ready" && (
              <button
                className="update-btn"
                data-phase="ready"
                title="Restart Qanary to finish the update"
                aria-label="Restart Qanary to finish the update"
                onClick={onInstall}
              >
                <Icon name="restart" size={15} strokeWidth={3.2} />
                <span className="update-btn-text">Restart</span>
              </button>
            )}
          </div>
        </div>

        <StatusOrb
          icon={icon}
          mood={mood}
          busy={busy}
          paused={paused}
          heroRef={heroRef}
          onClick={onRefresh}
        />
      </div>
    </header>
  );
}
