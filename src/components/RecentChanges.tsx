import { Fragment, useLayoutEffect, useRef, useState } from "react";
import type { ServiceState } from "../types";
import type { HistoryEntry } from "../utils/history";
import { isFailing } from "../utils/status";
import { formatClock, formatDay, formatDuration } from "../utils/time";
import { Dialog } from "./Dialog";

const TO: Record<ServiceState, string> = {
  up: "Back up",
  reachable: "Reachable (TCP only)",
  blocked: "Blocked",
  down: "Down",
  checking: "Checking",
};
const WAS: Record<ServiceState, string> = {
  up: "up",
  reachable: "reachable",
  blocked: "blocked",
  down: "down",
  checking: "checking",
};

function what(e: HistoryEntry): string {
  if (e.kind === "app") return e.to === "down" ? "Nothing was reachable." : "";
  if (e.kind === "service") return `${TO[e.to]}, was ${WAS[e.from]}.`;
  if (e.to !== "down") return "List working, was unreachable.";
  return `List unreachable, was working. ${e.services} ${e.services === 1 ? "service" : "services"}.`;
}

/** Only a failing entry has a length: on a recovery it would read as downtime. */
function howLong(e: HistoryEntry, now: number): string {
  if (!isFailing(e.to)) return "";
  const time = formatDuration(Math.max(0, (e.until ?? now) - e.at));
  if (e.atLeast) return `At least ${time}.`;
  if (e.until !== null) return `Lasted ${time}.`;
  return `${time[0].toUpperCase()}${time.slice(1)} so far.`;
}

function details(e: HistoryEntry, now: number): string {
  const exit = e.kind === "app" ? "" : e.country ? `Exit: ${e.country}` : "Exit country unknown";
  return [what(e), howLong(e, now), exit].filter(Boolean).join(" ");
}

/** What dropped or came back since Qanary started, newest first. */
export function RecentChanges({
  entries,
  now: ticking,
  onClear,
  onClose,
}: {
  entries: HistoryEntry[];
  now: number;
  onClear: () => void;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const heightRef = useRef(0);
  // `now` ticks every 10 s, so the newest entry can be ahead of it.
  const now = Math.max(ticking, entries[0]?.at ?? 0);

  // Close mounts again after the question. No `autoFocus`: on open it would run before showModal,
  // and the dialog would give the focus back to Close instead of to its opener.
  const closeRef = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useLayoutEffect(() => {
    if (asked.current && !confirming) closeRef.current?.focus();
    asked.current = confirming;
  }, [confirming]);

  // New entries land on top. Someone reading further down keeps their place.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (body.scrollTop > 0) body.scrollTop += body.scrollHeight - heightRef.current;
    heightRef.current = body.scrollHeight;
  }, [entries]);

  return (
    <Dialog
      className="modal-changelog modal-history"
      title="Recent changes"
      // Escape at the question answers it, as Cancel does.
      onClose={() => (confirming ? setConfirming(false) : onClose())}
    >
      <p className="settings-note">Kept until you quit Qanary. Never saved to disk.</p>
      <div
        className="history-body"
        ref={bodyRef}
        role="region"
        aria-label="Recent changes"
        tabIndex={0}
      >
        {entries.length === 0 && (
          <p className="empty">No changes yet. When something drops or comes back, it shows here.</p>
        )}
        {entries.map((e, i) => {
          const day = formatDay(e.at, now);
          const name =
            e.kind === "app" ? (e.to === "down" ? "You’re offline" : "Back online") : e.name;
          return (
            <Fragment key={e.id}>
              {(i === 0 || formatDay(entries[i - 1].at, now) !== day) && (
                <div className="settings-card-title history-day">{day}</div>
              )}
              <div className="history-entry">
                <div className="history-line">
                  <i className="sd" data-state={e.to} aria-hidden="true" />
                  {e.icon && <span>{e.icon}</span>}
                  <strong className="history-name" dir="auto" title={name}>
                    {name}
                  </strong>
                  <time className="history-time">{formatClock(e.at)}</time>
                </div>
                <div className="history-details">{details(e, now)}</div>
              </div>
            </Fragment>
          );
        })}
      </div>
      {confirming ? (
        <div className="modal-actions" key="confirm">
          <span className="history-confirm">Clear all recent changes?</span>
          <button type="button" className="modal-cancel" onClick={() => setConfirming(false)} autoFocus>
            Cancel
          </button>
          <button
            type="button"
            className="modal-save modal-danger"
            onClick={() => {
              onClear();
              setConfirming(false);
            }}
          >
            Clear changes
          </button>
        </div>
      ) : (
        <div className="modal-actions" key="actions">
          {entries.length > 0 && (
            <button
              type="button"
              className="config-action-btn reset-danger history-clear"
              onClick={() => setConfirming(true)}
            >
              Clear
            </button>
          )}
          <button ref={closeRef} type="button" className="modal-save" onClick={onClose} data-autofocus>
            Close
          </button>
        </div>
      )}
    </Dialog>
  );
}
