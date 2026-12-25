import { useEffect, useRef, useState } from "react";
import type { EndpointStatus, ServiceState, ServiceStatus } from "../types";
import { Icon } from "./Icon";
import { useCollapsible } from "./useCollapsible";
import { useMenu } from "./useMenu";
import { averageLatency, averageLatencyTitle } from "../utils/averageLatency";
import type { FailingSince } from "../utils/history";
import { failingFor, failureText, hostPort, readingTitle, reasonSuffix } from "../utils/reading";
import { isFailing, isUnreachable } from "../utils/status";
import { checkedText } from "../utils/time";
import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";

/** What every row needs beyond its own status, passed down from App unchanged. */
export type RowInfo = {
  now: number;
  /** Load icons from Google (`Config.site_icons`). */
  siteIcons: boolean;
  /** By service id; undefined until the first settled round. */
  failing: ReadonlyMap<string, FailingSince> | undefined;
  /** Services with "Tell me when it's back" on. */
  armed: ReadonlySet<string>;
  onToggleArmed: (serviceId: string) => void;
};

/** Trailing note for an endpoint: latency when Up, "TCP only" when Reachable (a wildcard,
 *  or a port other than 443 that doesn't answer HTTPS), otherwise nothing. */
function endpointNote(ep: EndpointStatus | undefined): string {
  if (!ep) return "";
  if (ep.state === "reachable") return "TCP only";
  if (ep.state === "up" && ep.latency_ms != null) return `${ep.latency_ms} ms`;
  return "";
}

/** Google has no icon for an IP or a single-label host, so it isn't told about them either. */
const hasIcon = (host: string) =>
  host.includes(".") && !host.includes(":") && !/^\d+(\.\d+){3}$/.test(host);

/** The first character as people see it: an emoji or a letter with its marks is one. */
const firstLetter = (label: string) =>
  [...new Intl.Segmenter().segment(label.trim())][0]?.segment.toUpperCase() ?? "?";

/** "Pinging…" with three dots that take turns lighting up — shown in place of the latency while a
 *  service or one of its hosts is being (re-)checked, so it is obvious something is happening. */
function Pinging() {
  return (
    <span className="row-pinging">
      Pinging
      <span className="ping-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

/** The service's tile: its favicon, or the first letter until (or unless) the icon loads —
 *  Iran-hosted sites often have none. The status dot sits on the tile's corner. */
function ServiceAvatar({
  label,
  host,
  state,
  title,
  icons,
}: {
  label: string;
  host: string;
  state: ServiceState;
  title: string | undefined;
  icons: boolean;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  // An icon that failed (often: the app started before the VPN) is tried again once the site is up.
  useEffect(() => {
    if (state === "up") setFailed(false);
  }, [state]);
  return (
    <span
      className={`row-avatar${loaded ? " row-avatar-icon" : ""}`}
      data-state={state}
      title={title}
    >
      <span className="row-avatar-letter">{firstLetter(label)}</span>
      {icons && hasIcon(host) && !failed && (
        <img
          className="row-favicon"
          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`}
          alt=""
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

/** "example.com", with ":8443" when it isn't the usual port. A narrow row cuts the host, never the port. */
function HostText({ ep }: { ep: EndpointStatus }) {
  const port = ep.port !== 443;
  return (
    <>
      <span className="host-name">{port && ep.host.includes(":") ? `[${ep.host}]` : ep.host}</span>
      {port && <span className="host-port">:{ep.port}</span>}
    </>
  );
}

export function ServiceRow({
  status,
  info,
  onRemove,
  onEdit,
  onCheck,
  sortRef,
  sortStyle,
  gripListeners,
  gripAttributes,
  dragging,
}: {
  dragging?: boolean;
  status: ServiceStatus;
  info: RowInfo;
  onRemove: () => Promise<unknown>;
  onEdit: () => void;
  /** Re-check this service now — or, given an endpoint id, only that endpoint. */
  onCheck?: (endpointId?: string) => void;
  sortRef?: (node: HTMLLIElement | null) => void;
  sortStyle?: React.CSSProperties;
  gripListeners?: DraggableSyntheticListeners;
  gripAttributes?: DraggableAttributes;
}) {
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const menu = useMenu();
  // Whether the open ⋮ menu has "Tell me": fixed on opening, so Delete never moves under the pointer.
  const showTell = useRef(false);
  const { mounted: endpointsMounted, anim: endpointsAnim } = useCollapsible(expanded);

  const multiEndpoint = status.endpoints.length > 1;

  const count = (state: ServiceState) =>
    status.endpoints.filter((e) => e.state === state).length;
  // Heat order: up → reachable → blocked → down (checking last).
  const counts = (["up", "reachable", "blocked", "down", "checking"] as const)
    .map((state) => ({ state, n: count(state) }))
    .filter((c) => c.n > 0);

  const primaryEndpoint = status.endpoints[0];

  async function handleRemove() {
    setBusy(true);
    try {
      await onRemove();
    } finally {
      setBusy(false);
    }
  }

  // Latency for a confirmed Up; for a TCP-only Reachable, a note instead (no HTTPS answer, so
  // there's no full-path latency to show).
  const singleLatency = !multiEndpoint ? endpointNote(primaryEndpoint) : "";
  // A closed group shows how fast its hosts are on average ("~45 ms"); open, each host shows its own.
  const groupSpeed = multiEndpoint && !expanded ? averageLatency(status.endpoints) : null;

  const inReorderMode = Boolean(gripListeners);

  // Its last settled reading failed. Still set while the row is being re-checked.
  const since = info.failing?.get(status.id);
  const armed = info.armed.has(status.id);
  // "Down for 12 min": only when nothing of the service works, so never for part of a group.
  const badge = !isUnreachable(status)
    ? null
    : since?.whole && since.state === status.state && !inReorderMode
      ? failingFor(since, info.now)
      : status.state === "blocked"
        ? "Blocked"
        : "Down";
  const badgeWhy = multiEndpoint ? "" : reasonSuffix(primaryEndpoint);
  // The endpoint that gives the service its state (worst wins) also explains it.
  const lead = status.endpoints.find((e) => e.state === status.state) ?? primaryEndpoint;
  const title = lead && readingTitle(lead, info.now);
  const readings = status.endpoints.flatMap((e) => e.checked_at ?? []);
  const oldestReading = readings.length > 0 ? Math.min(...readings) : null;

  // Clicking a name re-checks it. A click on something that is already being checked would only
  // queue a second probe for nothing — but only *that* thing counts: another host of a group can
  // still be checked while one is in flight, and the group name works until every host is.
  const canCheck = Boolean(onCheck) && !inReorderMode;
  function check(e: React.MouseEvent, endpointId?: string) {
    e.stopPropagation(); // the row's own click expands/collapses a group
    const inFlight = endpointId
      ? status.endpoints.find((x) => x.id === endpointId)?.state === "checking"
      : status.endpoints.length > 0 && status.endpoints.every((x) => x.state === "checking");
    if (!inFlight) onCheck?.(endpointId);
  }

  // The whole multi-endpoint row is the expander; the ⋮ menu and the open endpoint list
  // are not.
  function handleRowClick(e: React.MouseEvent) {
    if (!multiEndpoint || inReorderMode) return;
    if ((e.target as HTMLElement).closest(".list-menu-wrap, .endpoint-wrap")) return;
    setExpanded((x) => !x);
  }

  const name = canCheck ? (
    <button
      type="button"
      className="row-label row-check"
      dir="auto"
      title={`${status.label}\n${multiEndpoint ? `Check all ${status.endpoints.length} hosts now` : "Check now"}`}
      onClick={(e) => check(e)}
    >
      {status.label}
    </button>
  ) : (
    <span className="row-label" dir="auto" title={status.label}>
      {status.label}
    </span>
  );

  return (
    <li
      className={`row${multiEndpoint ? " row-multi" : ""}${expanded ? " row-open" : ""}`}
      ref={sortRef}
      style={sortStyle}
      data-dragging={dragging || undefined}
      onClick={handleRowClick}
    >
      {inReorderMode ? (
        // In reorder mode: replace the tile with a drag grip in the same left slot.
        <button
          className="row-grip-btn"
          {...gripListeners}
          {...gripAttributes}
          title="Drag to reorder"
          aria-label={`Reorder ${status.label}`}
        >
          <Icon name="grip" size={14} />
        </button>
      ) : (
        <ServiceAvatar
          // Another host is another icon. Turned on again: icons that failed earlier are retried.
          key={`${info.siteIcons} ${primaryEndpoint?.host}`}
          label={status.label}
          host={primaryEndpoint?.host ?? ""}
          state={status.state}
          title={title}
          icons={info.siteIcons}
        />
      )}

      <div className="row-main">
        {/* The chevron stays with the name, so changing counts never move it. */}
        {multiEndpoint ? (
          <span className="row-name">
            {name}
            {!inReorderMode && (
              <button
                className="list-menu-btn row-chev"
                title={expanded ? "Hide hosts" : "Show hosts"}
                aria-label={expanded ? "Hide hosts" : "Show hosts"}
                aria-expanded={expanded}
              >
                <Icon name="chevronDown" size={16} strokeWidth={2.7} />
              </button>
            )}
          </span>
        ) : (
          name
        )}
        {multiEndpoint ? (
          <span className="row-sum">
            {counts.map(({ state, n }) => (
              <span className="sc" key={state} title={`${n} ${state}`}>
                <b>{n}</b>
                <i className="sd" data-state={state} />
                <span className="sr-only">{state}</span>
              </span>
            ))}
          </span>
        ) : (
          primaryEndpoint && (
            <span className="row-host" dir="ltr">
              <HostText ep={primaryEndpoint} />
            </span>
          )
        )}
      </div>

      {status.state === "checking" ? (
        <Pinging />
      ) : groupSpeed ? (
        <span className="row-latency" title={averageLatencyTitle(groupSpeed, status.endpoints.length)}>
          ~{groupSpeed.mean} ms
        </span>
      ) : (
        !multiEndpoint &&
        singleLatency && (
          <span className="row-latency" data-state={primaryEndpoint?.state}>
            {singleLatency}
          </span>
        )
      )}
      {armed && !inReorderMode && (
        <span
          className="row-bell"
          role="img"
          aria-label="You'll be told when it's back"
          title="You'll be told when it's back"
        >
          <Icon name="bell" size={13} />
        </span>
      )}
      {badge && (
        <span className="row-badge" data-state={status.state} title={title}>
          {badge}
          {badgeWhy && <span className="row-badge-why">{badgeWhy}</span>}
        </span>
      )}

      <div className="list-menu-wrap" ref={menu.wrapRef}>
        <button
          ref={menu.buttonRef}
          className="list-menu-btn"
          data-service-menu={status.id}
          onClick={() => {
            if (!menu.open) showTell.current = Boolean(since || armed);
            menu.toggle();
          }}
          title="Service options"
          aria-label={`Options for ${status.label}`}
          aria-expanded={menu.open}
        >
          <Icon name="ellipsisVertical" />
        </button>
        {menu.open && (
          <div className={`list-dropdown${menu.up ? " list-dropdown-up" : ""}`}>
            {showTell.current && !inReorderMode && (
              <button
                className="list-dropdown-item"
                onClick={() => menu.choose(() => info.onToggleArmed(status.id))}
              >
                <Icon name={armed ? "bellOff" : "bell"} size={15} />
                <span>{armed ? "Don't tell me" : "Tell me when it's back"}</span>
              </button>
            )}
            <button
              className="list-dropdown-item"
              onClick={() => menu.choose(onEdit)}
            >
              <Icon name="edit" size={15} />
              <span>Edit</span>
            </button>
            <button
              className="list-dropdown-item list-dropdown-delete"
              onClick={() => menu.choose(handleRemove)}
              disabled={busy}
            >
              <Icon name="trash" size={15} />
              <span>Delete</span>
            </button>
          </div>
        )}
      </div>

      {multiEndpoint && endpointsMounted && (
        <div className="collapsible endpoint-wrap" data-anim={endpointsAnim}>
          <div className="collapsible-in">
            <ul className="endpoint-list">
              {status.endpoints.map((ep) => {
                const epLatency = endpointNote(ep);
                return (
                  <li key={ep.id} className="endpoint-row">
                    <i className="sd sd-big" data-state={ep.state} title={readingTitle(ep, info.now)} />
                    {canCheck ? (
                      <button
                        type="button"
                        className="row-host row-check"
                        dir="ltr"
                        title={`${hostPort(ep)}\nCheck this host now`}
                        onClick={(e) => check(e, ep.id)}
                      >
                        <HostText ep={ep} />
                      </button>
                    ) : (
                      <span className="row-host" dir="ltr">
                        <HostText ep={ep} />
                      </span>
                    )}
                    {ep.state === "checking" ? (
                      <Pinging />
                    ) : isFailing(ep.state) ? (
                      <span className="row-badge" data-state={ep.state}>{failureText(ep)}</span>
                    ) : (
                      <span className="row-latency" data-state={ep.state}>{epLatency}</span>
                    )}
                  </li>
                );
              })}
              {!inReorderMode && (
                <li className="endpoint-checked">{checkedText(oldestReading, info.now)}</li>
              )}
            </ul>
          </div>
        </div>
      )}
    </li>
  );
}
