import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import "./App.css";
import * as api from "./api";
import type { BannerPermission, ChangelogEntry } from "./api";
import type { Config, ListStatus, Service, ServiceDelta, ServiceDraft, Snapshot, StatusIcon } from "./types";
import { StatusHero } from "./components/StatusHero";
import { HeroMenu } from "./components/HeroMenu";
import { Icon } from "./components/Icon";
import { ServiceList } from "./components/ServiceList";
import type { RowInfo } from "./components/ServiceRow";
import { Settings } from "./components/Settings";
import { ListModal } from "./components/ListModal";
import { ServiceModal } from "./components/ServiceModal";
import { ChangelogModal } from "./components/ChangelogModal";
import { DeleteListDialog, DeleteServiceDialog } from "./components/DeleteListDialog";
import { RecentChanges } from "./components/RecentChanges";
import { useNow } from "./components/useNow";
import { checkForUpdate, downloadUpdate, installAndRelaunch, installUpdate } from "./update";
import { nextUpdatePhase } from "./utils/updateCheck";
import { alertGap, type AlertGap } from "./utils/alertGap";
import { awaitsProof, fireBatch, observe, owedAlerts, type Armed, type Told } from "./utils/alerts";
import { record, type History } from "./utils/history";
import { outageSeenAt } from "./utils/outageText";
import { isSettled, isUnreachable } from "./utils/status";
import { mergeDelta } from "./utils/mergeDelta";
import { VERTICAL_SCROLL, listCollision, reducedMotion, settleDrop, verticalOnly } from "./utils/motion";
import { LIST_EDGE_PX, LIST_GAP_PX, LIST_MAX_PX, columnCount, toColumns } from "./utils/listColumns";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DraggableAttributes,
  type DraggableSyntheticListeners,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

// Alert batch window — idle-debounced, not fixed. Because Status deltas arrive per-Service,
// one probe round's changes land spread out, so the batch re-arms on every change and only flushes
// once the round goes quiet. Quiet = `timeout_ms + 1s`. `timeout_ms` is only the TCP-connect
// timeout (the HTTPS step has its own 5s), so a straggler can land later than this; that's
// harmless because a round's snapshot only settles once its last probe lands, and unsettled
// snapshots are never diffed (ADR-0029). ALERT_MAX_MS caps a batch that keeps re-arming, so an
// alert can never be starved indefinitely.
const ALERT_QUIET_PAD_MS = 1000;
const ALERT_MAX_MS = 12_000;
// An outage message that would name what still works waits up to this long for a reading that proves
// it. A working list answers in a second or two. A dead one needs two probes with 2 s between them,
// each up to a 5 s connect or handshake timeout: giving up earlier alerts twice for one full cut.
// shortcut: 8 endpoints are probed at a time, so with 17 or more that still read as working a full cut
// can take longer and alert twice. Then derive this from their number and `timeout_ms`.
const ALERT_PROOF_MAX_MS = 20_000;
// Fallback quiet base when config hasn't loaded yet — matches the backend default timeout.
const DEFAULT_TIMEOUT_MS = 3000;

// Re-check for updates every 6 hours in the background (long-running machines / sleep wakeup).
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
// A failed check retries this soon instead: at login autostart the network is often not up yet,
// and waiting the full interval would leave a boot-launched app a version behind until then.
const UPDATE_RETRY_MS = 5 * 60 * 1000;

// --- System wake -------------------------------------------------------------------------
// The wall clock (`Date.now`) runs through a system sleep; the monotonic clock
// (`performance.now`, mach_absolute_time on macOS) does not. The difference between the two
// across heartbeat ticks is time spent asleep. A late tick alone is not a wake: a hidden window
// is throttled (App Nap) far past WAKE_GAP_MS, and reading that as a wake held every
// outage alert in a grace window until the recovery overwrote it.
// shortcut: whether the monotonic clock pauses during sleep on WebView2 (Windows) and WebKitGTK
// (Linux) is unverified; check it there when those platforms ship.
const WAKE_TICK_MS = 5_000;
// Sleep shorter than this is not treated as a wake (the network stack barely notices it).
const WAKE_GAP_MS = 20_000;
// After a wake the OS spends several seconds re-establishing wifi/DHCP/DNS/VPN. Probes in that
// window fail honestly but describe the wake, not an outage the user had — so alerts are held
// until the network proves itself (a round that began after the wake settles with no cut-off) or
// this cap expires.
// ponytail: fixed cap rather than a configurable one. Upgrade path: derive it from observed
// post-wake recovery times only if real machines are shown to need longer.
const WAKE_GRACE_MAX_MS = 20_000;

/** The kind of alert gap the user dismissed on the main window. */
const GAP_KEY = "qanary-alert-gap-dismissed";

type ModalState =
  | null
  | { kind: "addList" }
  | { kind: "editList"; id: string; name: string; icon: string; critical: boolean }
  | { kind: "deleteList"; list: ListStatus }
  | { kind: "deleteService"; listId: string; service: ListStatus["services"][number] }
  | { kind: "addService"; listId: string; listName: string }
  | {
      kind: "editService";
      listId: string;
      serviceId: string;
      listName: string;
      initial: Service;
    }
  | { kind: "settings" }
  | { kind: "history" };

export type UpdatePhase = "available" | "downloading" | "ready";

/** Edit order needs something to order. Asked by the hero menu and the native app menu. */
export function canEditOrder(s: Snapshot | null): boolean {
  return !!s?.lists.length;
}

// Thin sortable shell for list-level drag. Only mounted inside a DndContext (when reorderMode).
// Calls useSortable and passes the ref/style/grip props down to ServiceList.
export type GripProps = {
  sortRef: (node: HTMLElement | null) => void;
  sortStyle: React.CSSProperties;
  gripListeners: DraggableSyntheticListeners;
  gripAttributes: DraggableAttributes;
  dragging: boolean;
};

function SortableListItem({
  list,
  ...rest
}: Omit<React.ComponentProps<typeof ServiceList>, keyof GripProps> & { list: ListStatus }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: list.id,
    transition: reducedMotion() ? null : undefined,
  });
  const sortStyle: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
    zIndex: isDragging ? 2 : undefined,
  };
  return (
    <ServiceList
      {...rest}
      dragging={isDragging}
      list={list}
      sortRef={setNodeRef}
      sortStyle={sortStyle}
      gripListeners={listeners}
      gripAttributes={attributes}
    />
  );
}

function App({ statusIcon = "pulse" }: { statusIcon?: StatusIcon }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [config, setConfigState] = useState<Config | null>(null);
  const [modal, setModalState] = useState<ModalState>(null);
  // Mirrored for the app-menu listener, subscribed once at mount.
  const modalRef = useRef<ModalState>(null);
  function setModal(m: ModalState) {
    modalRef.current = m;
    setModalState(m);
  }
  const [updatePhase, setUpdatePhaseState] = useState<UpdatePhase | null>(null);
  const [updateVersion, setUpdateVersionState] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [reorderMode, setReorderMode] = useState(false);
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Changelog shown once after a self-update (auto) or on demand via Settings button.
  const [changelog, setChangelogState] = useState<ChangelogEntry[] | null>(null);
  const changelogRef = useRef<ChangelogEntry[] | null>(null);
  function setChangelog(entries: ChangelogEntry[] | null) {
    changelogRef.current = entries;
    setChangelogState(entries);
  }
  const now = useNow();
  // One inline message for anything the backend refused or couldn't save, plus the startup
  // "config was unusable and moved aside" warning. Dismissed by the user.
  const [notice, setNotice] = useState<string | null>(null);
  const report = (err: unknown) => setNotice(String(err));
  // The last snapshot handed to the UI — the merge base for per-Service deltas.
  const prevSnapshotRef = useRef<Snapshot | null>(null);
  // The list whose menu asked for Edit order: Done gives the focus back to it.
  const orderFromRef = useRef<string | null>(null);
  // Critical lists whose outage the shield already pulsed for. Kept here: lists remount.
  const announcedDown = useRef(new Set<string>());
  // The ☰ drawer and the native ⇧⌘O share it: a second press ends ordering.
  const toggleEditOrder = () => {
    orderFromRef.current = null;
    setReorderMode((on) => !on && canEditOrder(prevSnapshotRef.current));
  };
  // The last *settled* snapshot: what alerts are compared against. Unsettled snapshots are
  // displayed but never compared and never become the baseline: their `all_down: false` means
  // "not measured yet", not "recovered" (ADR-0029).
  const baselineRef = useRef<Snapshot | null>(null);

  // The latest config for timer/event callbacks, written in the same call as the state — an effect
  // would leave it stale until React commits, and a flush in that gap would compare against the
  // pre-delete config.
  const configRef = useRef<Config | null>(null);
  function setConfig(c: Config) {
    configRef.current = c;
    setConfigState(c);
    const ids = new Set(c.lists.flatMap((l) => l.services.map((s) => s.id)));
    disarm((id) => !ids.has(id)); // a deleted service can't come back
  }

  // Services the user asked about ("Tell me when it's back"). One shot each, in memory only.
  const [armed, setArmedState] = useState<ReadonlySet<string>>(new Set());
  const armedRef = useRef<Armed>(new Map());
  function setArmed(next: Armed) {
    armedRef.current = next;
    setArmedState(new Set(next.keys()));
  }
  function disarm(gone: (id: string) => boolean) {
    setArmed(new Map([...armedRef.current].filter(([id]) => !gone(id))));
  }
  function toggleArmed(id: string) {
    if (armedRef.current.has(id)) return disarm((x) => x === id);
    const service = measuredRef.current?.lists.flatMap((l) => l.services).find((s) => s.id === id);
    setArmed(new Map(armedRef.current).set(id, !!service && isUnreachable(service)));
  }

  // Recent changes and the "Down for 12 min" timers, fed the same settled snapshots as the alerts.
  const [history, setHistoryState] = useState<History | null>(null);
  const historyRef = useRef<History | null>(null);
  function setHistory(h: History) {
    historyRef.current = h;
    setHistoryState(h);
  }

  // The last settled snapshot shown, inside a grace window too, and whether a round began since.
  const measuredRef = useRef<Snapshot | null>(null);
  const roundSinceMeasuredRef = useRef(true); // the first one ends the launch round
  // When the newest list outage was seen (see outageSeenAt): what "still works" must be newer than.
  const [outageAt, setOutageAtState] = useState(0);
  const outageAtRef = useRef(0);
  function noteOutage(s: Snapshot) {
    const wasDown = new Set(measuredRef.current?.lists.filter((l) => l.all_down).map((l) => l.id));
    const down = s.lists.filter((l) => l.all_down && !wasDown.has(l.id));
    if (down.length > 0) {
      outageAtRef.current = outageSeenAt(down, s, roundSinceMeasuredRef.current);
      setOutageAtState(outageAtRef.current);
    }
    measuredRef.current = s;
    roundSinceMeasuredRef.current = false;
  }

  // Whether macOS shows our banners. null = not read yet.
  const [banners, setBanners] = useState<BannerPermission | null>(null);
  const readBanners = () => {
    api.bannerPermission().then(setBanners, () => setBanners((b) => b ?? "unknown"));
  };
  // The question can be answered with no focus event for this window.
  useEffect(() => {
    if (banners !== "not_asked") return;
    const timer = window.setInterval(readBanners, 5000);
    return () => window.clearInterval(timer);
  }, [banners]);
  const [dismissedGap, setDismissedGap] = useState(() => localStorage.getItem(GAP_KEY));
  // By its text: one place to fix it can have a milder and a worse message.
  function dismissGap(text: AlertGap["text"] | null) {
    if (text) localStorage.setItem(GAP_KEY, text);
    else localStorage.removeItem(GAP_KEY);
    setDismissedGap(text);
  }
  const gap = config && banners && alertGap(config, config.lists.some((l) => l.critical), banners);
  // A dismissed gap that closed is news again when it reopens.
  const gapClosed = !!config && !!banners && !!dismissedGap && gap?.text !== dismissedGap;
  useEffect(() => {
    if (gapClosed) dismissGap(null);
  }, [gapClosed]);
  // Settings shows the "list" gap: having no critical list can be a choice.
  const shownGap = !notice && gap && gap.fix !== "list" && gap.text !== dismissedGap ? gap : null;
  // A key press on one of the notice's buttons can end the notice, and the focus with it.
  const gapKeyRef = useRef(false);
  useEffect(() => {
    if (shownGap || modal || !gapKeyRef.current) return;
    gapKeyRef.current = false;
    if (document.activeElement === document.body)
      document.querySelector<HTMLElement>(".hero-menu-btn")?.focus();
  }, [!!shownGap, modal]);

  // App is the only owner of update state (the hero button and Settings both render it), so two
  // views can't hold two answers (audit A12). The refs mirror it synchronously for callbacks: a
  // check fired right after `setUpdatePhase("downloading")` must already see it.
  const updatePhaseRef = useRef<UpdatePhase | null>(null);
  const availableVersionRef = useRef<string | null>(null);
  function setUpdatePhase(phase: UpdatePhase | null) {
    updatePhaseRef.current = phase;
    setUpdatePhaseState(phase);
  }
  function setUpdateVersion(version: string | null) {
    availableVersionRef.current = version;
    setUpdateVersionState(version);
  }

  // Timestamp of the last completed update check (ms). 0 = never checked.
  const lastCheckRef = useRef<number>(0);

  // Alerts compare what the user was last told with the last settled snapshot (see alerts.ts).
  // null until the first settled round.
  const toldRef = useRef<Told | null>(null);
  // What the open batch would say, to tell a change from a repeat, and its flush timer.
  const owedKeyRef = useRef("");
  const timerRef = useRef<number | null>(null);
  // The open batch is held for a reading that proves what still works.
  const awaitsProofRef = useRef(false);
  // When the open batch started (ms), for the ALERT_MAX_MS cap. null = no batch open.
  const batchStartRef = useRef<number | null>(null);
  // Wall-clock time of the last change that armed the batch. Read only to spot a batch that
  // outlived a process suspension — see armFlush.
  const lastArmedAtRef = useRef(0);
  // Wall-clock and monotonic time the process was last seen running (see detectWake).
  const lastTickRef = useRef({ wall: Date.now(), mono: performance.now() });
  // While non-null, the deadline (ms) of the open grace window (after a wake or the launch):
  // snapshots repaint but are not diffed, and the baseline stays at the pre-sleep state.
  const wakeGraceUntilRef = useRef<number | null>(null);
  // A round has started since the wake. Until then a settled snapshot is a pre-sleep reading. At
  // launch every reading is new.
  const roundSinceWakeRef = useRef(true);
  const graceTimerRef = useRef<number | null>(null);

  /**
   * Did the system just wake from sleep? Any callback can be the first to run after resume (the
   * 4s alert timer often beats the 5s heartbeat), so each entry point asks before acting on what
   * it holds (audit A09).
   */
  function detectWake(): boolean {
    const wall = Date.now();
    const mono = performance.now();
    const slept = wall - lastTickRef.current.wall - (mono - lastTickRef.current.mono);
    lastTickRef.current = { wall, mono };
    if (slept <= WAKE_GAP_MS) return false;
    handleWake();
    return true;
  }

  // (Re-)arm the flush timer. A change of what is owed pushes the flush out by another quiet
  // period, and an unproven "still works" holds it, each up to its own cap from batch start.
  function armFlush(changed: boolean, awaits: boolean) {
    const now = Date.now();
    const quiet = (configRef.current?.timeout_ms ?? DEFAULT_TIMEOUT_MS) + ALERT_QUIET_PAD_MS;
    if (changed) {
      // A live batch always flushes within `quiet` of its last change (a held one within the cap),
      // so a longer gap proves the timer never ran: the webview was suspended (system sleep / App
      // Nap). Its batch start is now that whole suspension old on the wall clock, which drives
      // ALERT_MAX_MS negative and collapses the delay to 0ms. Treat it as a fresh batch instead.
      const longest = awaitsProofRef.current ? ALERT_PROOF_MAX_MS : quiet;
      if (now - lastArmedAtRef.current > longest) batchStartRef.current = null;
      lastArmedAtRef.current = now;
    }
    batchStartRef.current ??= now;
    awaitsProofRef.current = awaits;
    const due = awaits
      ? batchStartRef.current + ALERT_PROOF_MAX_MS
      : Math.min(lastArmedAtRef.current + quiet, batchStartRef.current + ALERT_MAX_MS);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(flushAlerts, Math.max(0, due - now));
  }

  /** Open, extend or drop the alert batch to match what the user is owed right now. */
  function scheduleAlerts() {
    const base = baselineRef.current;
    const owed =
      toldRef.current && base && owedAlerts(toldRef.current, base, armedRef.current, configRef.current);
    if (!owed) {
      // Nothing to say, or no longer: a blip that ended inside its own batch.
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      batchStartRef.current = null;
      return;
    }
    const key = JSON.stringify(owed);
    const awaits = awaitsProof(owed, base, configRef.current, outageAtRef.current);
    const changed = timerRef.current === null || key !== owedKeyRef.current;
    if (!changed && awaits === awaitsProofRef.current) return;
    owedKeyRef.current = key;
    armFlush(changed, awaits);
  }

  /**
   * Close the grace window with one comparison of the settled state the user is now
   * looking at against what they were last told. That also pays out a batch the sleep interrupted:
   * what it owed is still untold. If a round is in flight, its settling makes the comparison.
   */
  function endWakeGrace(s: Snapshot | null) {
    wakeGraceUntilRef.current = null;
    if (s && isSettled(s)) takeSettled(s);
  }

  /**
   * A wake was detected. Stop the timer the sleep froze (its delay is meaningless now), hold the
   * alerts, and start a round: without a network event nothing else would re-check for minutes, and
   * last night's status would read as current.
   */
  function handleWake() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    batchStartRef.current = null;
    roundSinceWakeRef.current = false;
    openGrace();
    api.refreshNow().catch(() => {}); // the scheduled probes still run
  }

  function openGrace() {
    const deadline = Date.now() + WAKE_GRACE_MAX_MS;
    wakeGraceUntilRef.current = deadline;
    // The window must close even if no further snapshot arrives until the next probe interval.
    graceTimerRef.current = window.setTimeout(() => {
      // Superseded by a later wake, or already closed by a snapshot.
      if (wakeGraceUntilRef.current !== deadline) return;
      endWakeGrace(prevSnapshotRef.current);
    }, WAKE_GRACE_MAX_MS);
  }

  function flushAlerts() {
    timerRef.current = null;
    // Fired first after a sleep: what it holds describes the sleep, not the user's present.
    // Nothing is marked as told, so the end of the grace window pays it out if it still holds.
    if (detectWake()) return;
    batchStartRef.current = null;
    if (!toldRef.current || !baselineRef.current) return;
    // fireBatch owns the precedence rule (cut-off > blocked > outage).
    const { told, back } = fireBatch(
      toldRef.current,
      baselineRef.current,
      armedRef.current,
      configRef.current,
      outageAtRef.current,
    );
    toldRef.current = told;
    if (back.length > 0) disarm((id) => back.includes(id));
  }

  /** A settled snapshot outside the grace window: the new baseline for the alerts and the history. */
  function takeSettled(s: Snapshot) {
    toldRef.current = observe(toldRef.current, s, baselineRef.current);
    baselineRef.current = s;
    setHistory(record(historyRef.current, s, Date.now()));
    scheduleAlerts();
  }

  function handleSnapshot(s: Snapshot) {
    detectWake();
    if (!s.settled) roundSinceWakeRef.current = roundSinceMeasuredRef.current = true;
    if (isSettled(s)) {
      noteOutage(s);
      const graceUntil = wakeGraceUntilRef.current;
      if (graceUntil === null) {
        takeSettled(s);
      } else if ((roundSinceWakeRef.current && !s.cut_off) || Date.now() >= graceUntil) {
        // The network proved itself, or the window ran out. Either way this is the settled
        // state the one comparison after a wake, or the silent start, should describe.
        endWakeGrace(s);
      }
      // Otherwise: still inside the window — repaint only, baseline untouched.
    }
    showSnapshot(s);
  }

  /**
   * The only way a snapshot reaches the screen. Keeps the delta merge base (`prevSnapshotRef`) and
   * the rendered state in step: a `setSnapshot` that skipped the ref would let the next
   * `service-update` merge onto an older snapshot and revert whatever changed (audit A05/R3).
   */
  function showSnapshot(s: Snapshot) {
    prevSnapshotRef.current = s;
    setSnapshot(s);
  }

  /** A layout write (reorder/collapse) was refused: say why and repaint from the backend's truth. */
  function layoutRejected(err: unknown) {
    report(err);
    api.getSnapshot().then((s) => s && handleSnapshot(s));
  }

  /**
   * The one update check — startup, interval, visibility and Settings' button all call it.
   * Resolves true when an update is available/downloading/ready; rejects when the check failed.
   * Skipped while a download is in progress (that download is the answer).
   */
  async function runUpdateCheck(): Promise<boolean> {
    if (updatePhaseRef.current === "downloading") return true;
    lastCheckRef.current = Date.now();
    const info = await checkForUpdate();
    const next = nextUpdatePhase(
      { phase: updatePhaseRef.current, version: availableVersionRef.current },
      info,
    );
    if (next.phase !== updatePhaseRef.current) setUpdatePhase(next.phase);
    setUpdateVersion(next.version);
    return next.phase !== null;
  }
  // A failed background check is non-fatal: it retries after UPDATE_RETRY_MS.
  const updateRetryRef = useRef<number | null>(null);
  function backgroundUpdateCheck() {
    if (updateRetryRef.current !== null) window.clearTimeout(updateRetryRef.current);
    updateRetryRef.current = null;
    void runUpdateCheck()
      .then(autoInstall)
      .catch(() => {
        updateRetryRef.current = window.setTimeout(backgroundUpdateCheck, UPDATE_RETRY_MS);
      });
  }

  /**
   * With `auto_update` on, a background check that found a release downloads and installs it
   * silently; it runs from the next launch. The hero still offers a restart for anyone who wants
   * it now. A failure leaves the manual path ("available" or "ready") as it was, and rejects when
   * the download failed, so it is retried like a failed check.
   */
  async function autoInstall() {
    if (!configRef.current?.auto_update) return;
    if (await handleDownload()) await installUpdate().catch(() => {});
  }

  useEffect(() => {
    // Started at login, the app can be up before the Wi-Fi is: hold the baseline like after a wake,
    // or the network coming up would read as the end of an outage nobody was told about.
    openGrace();
    readBanners();
    window.addEventListener("focus", readBanners); // the user may come from System Settings
    // The startup update check waits for the config: it decides whether to auto-install.
    api.getConfig().then(setConfig, report).finally(backgroundUpdateCheck);
    api.takeLoadWarning().then((w) => w && setNotice(w));
    // Show the "What's new" changelog once when the app version changed since last launch.
    // Backend reads the bundled CHANGELOG, so this fires for any update path (in-app or manual).
    api.takeNewChangelog().then((entries) => {
      if (entries.length > 0) setChangelog(entries);
    });
    // status-update = full snapshot (WAN refresh + initial). service-update = per-Service delta,
    // merged onto the latest snapshot before running the same transition/alert diff.
    // `listen` resolves asynchronously; an unmount before it does must still unlisten (B05).
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const keep = (fn: () => void) => (disposed ? fn() : unlisteners.push(fn));
    // Both listeners go first, then the snapshot is fetched: a delta that lands in between waits for
    // it and is applied on top, or its row would stay on Checking until its next probe.
    const early: ServiceDelta[] = [];
    const listening = [
      api.onStatusUpdate(handleSnapshot).then(keep),
      api.onServiceUpdate((d) => {
        const base = prevSnapshotRef.current;
        if (base) handleSnapshot(mergeDelta(base, d));
        else early.push(d);
      }).then(keep),
    ];
    void Promise.allSettled(listening)
      .then(api.getSnapshot)
      .then((s) => {
        // A full push that came first is at least as new as this answer.
        if (!s || disposed || prevSnapshotRef.current) return;
        handleSnapshot(early.reduce(mergeDelta, s));
      })
      .catch(report);
    // The native app menu (macOS). A dialog already open wins: replacing it would drop its edits.
    api.onMenuAction((action) => {
      if (modalRef.current || changelogRef.current) return;
      if (action === "edit-order") toggleEditOrder();
      else setModal({ kind: action === "add-list" ? "addList" : action });
    }).then(keep);
    // Background interval: re-check every 6 h so long-running machines stay current.
    const intervalId = window.setInterval(backgroundUpdateCheck, UPDATE_CHECK_MS);
    // Wake detector: a tick that observes far more wall clock than its own interval means the
    // process was suspended (system sleep / App Nap).
    const heartbeatId = window.setInterval(detectWake, WAKE_TICK_MS);
    // Visibility re-check: webview timers throttle during laptop sleep; fire on focus
    // if at least one interval period has elapsed since the last check.
    function handleVisibilityChange() {
      if (document.visibilityState === "visible" &&
          Date.now() - lastCheckRef.current >= UPDATE_CHECK_MS) {
        backgroundUpdateCheck();
      }
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (graceTimerRef.current !== null) window.clearTimeout(graceTimerRef.current);
      window.clearInterval(intervalId);
      if (updateRetryRef.current !== null) window.clearTimeout(updateRetryRef.current);
      window.clearInterval(heartbeatId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", readBanners);
    };
  }, []);

  /** Resolves true once the update is on disk; rejects when the download failed. */
  async function handleDownload(): Promise<boolean> {
    if (updatePhaseRef.current !== "available") return updatePhaseRef.current === "ready";
    setUpdatePhase("downloading");
    setDownloadProgress(0);
    try {
      await downloadUpdate(setDownloadProgress);
      setUpdatePhase("ready");
      return true;
    } catch (err) {
      setUpdatePhase("available");
      throw new Error(`Couldn't download the update. ${err instanceof Error ? err.message : err}`);
    }
  }

  async function handleInstall() {
    try {
      await installAndRelaunch();
    } catch (err) {
      setUpdatePhase("ready");
      throw new Error(`Couldn't install the update. ${err instanceof Error ? err.message : err}`);
    }
  }
  const reportUpdate = (err: Error) => setNotice(err.message);

  async function handleInstallNow() {
    if (await handleDownload()) await handleInstall();
  }

  const lists = snapshot?.lists ?? [];

  // Switching mode remounts every list: put the keyboard focus back where the user was.
  function editOrderFrom(listId: string) {
    orderFromRef.current = listId;
    flushSync(() => setReorderMode(true));
    [...document.querySelectorAll<HTMLElement>("[data-list-grip]")]
      .find((b) => b.dataset.listGrip === listId)
      ?.focus();
  }
  function finishOrder() {
    flushSync(() => setReorderMode(false));
    const menus = [...document.querySelectorAll<HTMLElement>("[data-list-menu]")];
    (menus.find((b) => b.dataset.listMenu === orderFromRef.current) ?? menus[0])?.focus({ preventScroll: true });
  }
  // Edit order is one column: a straight vertical drag.
  const cols = reorderMode ? 1 : columnCount(windowWidth, lists.length);

  async function handleSaveList(name: string, icon: string, critical: boolean) {
    if (modal?.kind === "addList") {
      const cfg = await api.addList(name, icon, critical);
      setConfig(cfg);
    } else if (modal?.kind === "editList") {
      const cfg = await api.updateList(modal.id, name, icon, critical);
      setConfig(cfg);
    }
  }

  // Set once the last list is deleted: the "Add list" button takes the focus when it shows up.
  const focusAddListRef = useRef(false);

  async function handleDeleteList(id: string) {
    const at = lists.findIndex((l) => l.id === id);
    const next = lists[at + 1] ?? lists[at - 1];
    setConfig(await api.removeList(id));
    focusAddListRef.current = !next;
    flushSync(() => setModal(null));
    // The dialog gave the focus back to the deleted list's own button.
    const target = next
      ? [...document.querySelectorAll<HTMLElement>("[data-list-menu]")].find((b) => b.dataset.listMenu === next.id)
      : document.querySelector<HTMLElement>(".loading .empty-add");
    target?.focus();
  }

  /** Picks the neighbour before the row is gone. Call the result once the delete succeeded. */
  function focusAfterDelete(listId: string, serviceId: string) {
    const services = lists.find((l) => l.id === listId)?.services ?? [];
    const at = services.findIndex((s) => s.id === serviceId);
    const next = (services[at + 1] ?? services[at - 1])?.id;
    const find = (attr: string, id: string | undefined) =>
      [...document.querySelectorAll(`[${attr}]`)].find((el) => el.getAttribute(attr) === id) as HTMLElement | undefined;
    return () =>
      (
        find("data-service-menu", next) ??
        find("data-list-menu", listId) ??
        find("data-list-grip", listId) // Edit order has no list menu
      )?.focus({ preventScroll: true });
  }

  function removeService(listId: string, serviceId: string) {
    const refocus = focusAfterDelete(listId, serviceId);
    return api.removeService(listId, serviceId).then((cfg) => {
      setConfig(cfg);
      refocus();
    }, report);
  }

  // Retyping one host is easy; a group of them is worth a question first.
  function handleRemoveService(listId: string, serviceId: string): Promise<unknown> {
    const service = lists.find((l) => l.id === listId)?.services.find((s) => s.id === serviceId);
    if (!service || service.endpoints.length <= 1) return removeService(listId, serviceId);
    setModal({ kind: "deleteService", listId, service });
    return Promise.resolve();
  }

  async function handleDeleteService(listId: string, serviceId: string) {
    const refocus = focusAfterDelete(listId, serviceId);
    setConfig(await api.removeService(listId, serviceId));
    flushSync(() => setModal(null));
    // The dialog gave the focus back to the deleted row's own button.
    refocus();
  }

  async function handleSaveService(drafts: ServiceDraft[]) {
    if (modal?.kind === "addService") {
      const cfg = await api.addServices(modal.listId, drafts);
      setConfig(cfg);
    } else if (modal?.kind === "editService") {
      // Edit mode always yields exactly one draft (separate Label + Endpoints fields).
      const draft = drafts[0];
      if (!draft) return;
      const cfg = await api.updateService(
        modal.listId,
        modal.serviceId,
        draft.label,
        draft.endpoints,
        draft.check_block ?? null,
      );
      setConfig(cfg);
    }
  }

  // PointerSensor with a small activation distance so accidental clicks don't drag.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Layout edits paint optimistically through showSnapshot (so the merge base moves with them);
  // the backend then saves, applies the same layout to its live snapshot and pushes it.
  function handleListDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    const base = prevSnapshotRef.current;
    settleDrop((event.activatorEvent.target as Element).closest(".list"));
    if (!over || active.id === over.id || !base) return;
    const oldIndex = base.lists.findIndex((l) => l.id === active.id);
    const newIndex = base.lists.findIndex((l) => l.id === over.id);
    const reordered = arrayMove(base.lists, oldIndex, newIndex);
    showSnapshot({ ...base, lists: reordered });
    api.reorderLists(reordered.map((l) => l.id)).then(setConfig, layoutRejected);
  }

  function handleReorderServices(listId: string, newIds: string[]) {
    const base = prevSnapshotRef.current;
    if (!base) return;
    const newLists = base.lists.map((l) => {
      if (l.id !== listId) return l;
      const reordered = newIds
        .map((id) => l.services.find((s) => s.id === id))
        .filter(Boolean) as ListStatus["services"];
      return { ...l, services: reordered };
    });
    showSnapshot({ ...base, lists: newLists });
    api.reorderServices(listId, newIds).then(setConfig, layoutRejected);
  }

  function handleToggleCollapse(listId: string, collapsed: boolean) {
    const base = prevSnapshotRef.current;
    if (!base) return;
    showSnapshot({
      ...base,
      lists: base.lists.map((l) => (l.id === listId ? { ...l, collapsed } : l)),
    });
    api.setListCollapsed(listId, collapsed).then(setConfig, layoutRejected);
  }

  function handleOpenEdit(listId: string, serviceId: string, listName: string) {
    const list = config?.lists.find((l) => l.id === listId);
    const svc = list?.services.find((s) => s.id === serviceId);
    if (!svc) return;
    setModal({
      kind: "editService",
      listId,
      serviceId,
      listName,
      initial: svc,
    });
  }

  // What every service row needs beyond its own status. No icons before the config says so: the
  // request itself is what the switch turns off.
  const rowInfo: RowInfo = {
    now,
    siteIcons: config?.site_icons ?? false,
    failing: history?.failing,
    armed,
    onToggleArmed: toggleArmed,
  };

  return (
    <main
      className={`app${snapshot?.cut_off ? " cut-off" : ""}`}
      style={
        {
          "--cols": cols,
          "--list-max": `${LIST_MAX_PX}px`,
          "--list-gap": `${LIST_GAP_PX}px`,
          "--list-edge": `${LIST_EDGE_PX}px`,
        } as React.CSSProperties
      }
    >
      <StatusHero
        snapshot={snapshot}
        outageAt={outageAt}
        now={now}
        icon={config?.status_icon ?? statusIcon}
        onRefresh={api.refreshNow}
        menu={
          <HeroMenu
            onAddList={() => setModal({ kind: "addList" })}
            onEditOrder={toggleEditOrder}
            onOpenSettings={() => setModal({ kind: "settings" })}
            onOpenHistory={() => setModal({ kind: "history" })}
            canEditOrder={canEditOrder(snapshot)}
            editingOrder={reorderMode}
          />
        }
        paused={modal !== null || changelog !== null}
        updatePhase={updatePhase}
        downloadProgress={downloadProgress}
        onDownload={() => handleDownload().catch(reportUpdate)}
        onInstall={() => handleInstall().catch(reportUpdate)}
      />

      {notice && (
        <div className="notice" role="alert">
          <Icon name="alert" size={18} />
          <span>{notice}</span>
          <button className="notice-close" aria-label="Dismiss" onClick={() => setNotice(null)}>
            <Icon name="x" size={16} />
          </button>
        </div>
      )}
      {shownGap && (
        <div
          className="notice"
          role="status"
          onClickCapture={(e) => (gapKeyRef.current = e.detail === 0)}
        >
          <Icon name="alert" size={18} />
          <span>{shownGap.text}</span>
          {shownGap.fix === "macos" ? (
            <button className="link-btn" onClick={() => api.openNotificationSettings().catch(report)}>
              Open System Settings
            </button>
          ) : (
            <button className="link-btn" onClick={() => setModal({ kind: "settings" })}>
              Open Settings
            </button>
          )}
          <button className="notice-close" aria-label="Dismiss" onClick={() => dismissGap(shownGap.text)}>
            <Icon name="x" size={16} />
          </button>
        </div>
      )}

      {/* The lists scroll under the hero; their top edge fades out (see .lists). */}
      <div className="lists-wrap">
        <div className="lists">
          {/* ponytail: reorderMode gate — DndContext only rendered when needed; avoids
              useSortable being called outside a context (would throw). */}
          {reorderMode ? (
            <DndContext
              sensors={sensors}
              onDragEnd={handleListDragEnd}
              collisionDetection={listCollision}
              modifiers={[verticalOnly]}
              autoScroll={VERTICAL_SCROLL}
            >
              <SortableContext items={lists.map((l) => l.id)} strategy={verticalListSortingStrategy}>
                {lists.map((list) => (
                  <SortableListItem
                    key={list.id}
                    list={list}
                    rowInfo={rowInfo}
                    announcedDown={announcedDown.current}
                    reorderMode={true}
                    onReorderServices={handleReorderServices}
                    onToggleCollapse={handleToggleCollapse}
                    onEditOrder={() => setReorderMode(true)}
                    onRemoveService={handleRemoveService}
                    onDeleteList={(list) => setModal({ kind: "deleteList", list })}
                    onEditList={(id, name, icon, critical) =>
                      setModal({ kind: "editList", id, name, icon, critical })
                    }
                    onAddService={(listId, listName) =>
                      setModal({ kind: "addService", listId, listName })
                    }
                    onEditService={(listId, serviceId) =>
                      handleOpenEdit(listId, serviceId, list.name)
                    }
                    onCheckService={() => {}} // reorder mode: names are not clickable
                    onCheckList={() => {}}
                  />
                ))}
              </SortableContext>
            </DndContext>
          ) : (
            toColumns(lists, cols).map((column, c) => (
              <div className="lists-col" key={c}>
                {column.map((list) => (
              <ServiceList
                key={list.id}
                list={list}
                rowInfo={rowInfo}
                announcedDown={announcedDown.current}
                reorderMode={false}
                onReorderServices={handleReorderServices}
                onToggleCollapse={handleToggleCollapse}
                onEditOrder={() => editOrderFrom(list.id)}
                onRemoveService={handleRemoveService}
                onDeleteList={(list) => setModal({ kind: "deleteList", list })}
                onEditList={(id, name, icon, critical) =>
                  setModal({ kind: "editList", id, name, icon, critical })
                }
                onAddService={(listId, listName) =>
                  setModal({ kind: "addService", listId, listName })
                }
                onEditService={(listId, serviceId) =>
                  handleOpenEdit(listId, serviceId, list.name)
                }
                onCheckService={(listId, serviceId, endpointId) =>
                  api.checkNow(listId, serviceId, endpointId).catch(report)
                }
                onCheckList={(listId) => api.checkList(listId).catch(report)}
              />
                ))}
              </div>
            ))
          )}
          {lists.length === 0 &&
            (config?.lists.length === 0 ? (
              <p className="loading">
                <button
                  className="empty-add"
                  autoFocus={focusAddListRef.current}
                  onClick={() => setModal({ kind: "addList" })}
                >
                  Add list
                </button>
              </p>
            ) : (
              <p className="loading">Starting the first check…</p>
            ))}
        </div>
      </div>

      {reorderMode && (
        <button className="reorder-done-btn" onClick={finishOrder}>
          Done
        </button>
      )}

      {(modal?.kind === "addList" || modal?.kind === "editList") && (
        <ListModal
          mode={modal.kind === "addList" ? "add" : "edit"}
          initial={
            modal.kind === "editList"
              ? { name: modal.name, icon: modal.icon, critical: modal.critical }
              : { name: "", icon: "", critical: false }
          }
          onSave={handleSaveList}
          onClose={() => setModal(null)}
        />
      )}

      {(modal?.kind === "addService" || modal?.kind === "editService") && (
        <ServiceModal
          mode={modal.kind === "addService" ? "add" : "edit"}
          listName={modal.listName}
          initial={modal.kind === "editService" ? modal.initial : undefined}
          globalCheckBlock={config?.check_blocks ?? false}
          onSave={handleSaveService}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === "deleteList" && (
        <DeleteListDialog
          list={modal.list}
          onDelete={() => handleDeleteList(modal.list.id)}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === "deleteService" && (
        <DeleteServiceDialog
          service={modal.service}
          onDelete={() => handleDeleteService(modal.listId, modal.service.id)}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === "history" && (
        <RecentChanges
          entries={history?.entries ?? []}
          now={now}
          onClear={() => historyRef.current && setHistory({ ...historyRef.current, entries: [] })}
          onClose={() => setModal(null)}
        />
      )}

      <Settings
        config={config}
        banners={banners ?? "unknown"}
        open={modal?.kind === "settings"}
        onClose={() => setModal(null)}
        onSave={(patch) => api.updateSettings(patch).then(setConfig)}
        onResetConfig={() =>
          api.resetConfig().then(() => window.location.reload(), report)
        }
        updater={{
          phase: updatePhase,
          version: updateVersion,
          progress: downloadProgress,
          check: runUpdateCheck,
          installNow: handleInstallNow,
        }}
        onShowReleaseNotes={() =>
          api.getChangelog().then((entries) => {
            if (entries.length > 0) setChangelog(entries);
          })
        }
        onImport={(path) =>
          api
            .importConfig(path)
            .then(() => window.location.reload())
            .catch((err) => {
              setModal(null); // the notice renders behind the Settings modal
              report(err);
            })
        }
      />

      {/* After Settings: its "What's new" opens this on top, and unsaved changes stay put. */}
      {changelog && (
        <ChangelogModal
          entries={changelog}
          onClose={() => setChangelog(null)}
        />
      )}
    </main>
  );
}

export default App;
