//! The per-Service probe scheduler.
//!
//! One async **Service probe task** per enabled Service owns its own cadence and last-known
//! state, and pushes a **Status delta** the instant its probe lands. A supervisor respawns all
//! tasks on config change; a broadcast "probe now" signal (manual Refresh) wakes them all. WAN
//! refresh is its own task that pushes a full `status-update` snapshot.
//!
//! This module is heavily commented — the reader is new to Rust.

use crate::models::{
    worst_state, EndpointStatus, Service, ServiceDelta, ServiceState, ServiceStatus, Snapshot,
};
use crate::state::AppState;
use crate::{EVENT_SERVICE, EVENT_STATUS};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::broadcast::{error::TryRecvError, Receiver};

// ---------------------------------------------------------------------------
// Cadence helpers. A failing Service keeps its base interval: that is when the user is waiting to
// see it come back, and an outage can end without any local network event.
// ---------------------------------------------------------------------------

/// Spread of the random jitter as a fraction of the interval (±12.5%). Small relative to the
/// base so tasks de-correlate without meaningfully changing cadence.
const JITTER_FRAC: u32 = 8; // 1/8 = 12.5%

/// Add a small ± random spread so all tasks don't probe in lockstep. Randomness comes from the
/// system clock's nanosecond field — cheap and dependency-free; we don't need crypto-quality
/// randomness, just de-correlation.
///
/// ponytail: clock-nanos entropy instead of pulling in the `rand` crate. Swap to `rand` only if
/// a real statistical distribution is ever needed here.
pub fn jitter(d: Duration) -> Duration {
    let span = d / JITTER_FRAC; // full width of the ± window
    if span.is_zero() {
        return d;
    }
    // Nanos of "now" as a pseudo-random pick in [0, 2*span); subtract span to center on 0.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let window = span.as_millis().saturating_mul(2).max(1) as u64;
    let offset_ms = (nanos as u64) % window; // [0, 2*span)
    let centered = offset_ms as i64 - span.as_millis() as i64; // [-span, +span)
    let base_ms = d.as_millis() as i64;
    Duration::from_millis((base_ms + centered).max(0) as u64)
}

// ---------------------------------------------------------------------------
// Service probe task
// ---------------------------------------------------------------------------

/// Minimum probe interval so a misconfigured base can't hammer the network. Mirrors the floor
/// applied in `update_settings`.
const MIN_INTERVAL_SECS: u64 = 10;

/// Pick a Service's base interval from its parent list's criticality, then apply the floor.
/// Pure so it's unit-testable without an `AppHandle`.
pub fn base_interval(critical: bool, critical_secs: u64, noncritical_secs: u64) -> u64 {
    let secs = if critical {
        critical_secs
    } else {
        noncritical_secs
    };
    secs.max(MIN_INTERVAL_SECS)
}

/// How long to wait before the second probe that confirms a failure.
const CONFIRM_DELAY: Duration = Duration::from_secs(2);

/// Forget any "probe now" signal sent so far. Called right before a probe starts: that probe
/// already answers them, so they must not cause another one after it.
fn drain(signal_rx: &mut Receiver<()>) {
    while !matches!(
        signal_rx.try_recv(),
        Err(TryRecvError::Empty | TryRecvError::Closed)
    ) {}
}

/// Probe everything now, the WAN lookup included, with no Checking paint. The round stays the same,
/// so a probe that is already running finishes, and its Service is probed again after it.
pub fn look_again(state: &AppState) {
    state.sweep.fetch_add(1, Ordering::SeqCst);
    let _ = state.probe_now.send(()); // Err just means no subscribers yet: harmless
}

/// `look_again` for a doubt: is the internet still there? Only what still reads as working can answer
/// that. The Services that already fail would hold the shared permits until they time out, and the
/// answer would come too late for the alert (`ALERT_PROOF_MAX_MS` in App.tsx).
fn check_what_works(state: &AppState) {
    state.partial_sweep.fetch_add(1, Ordering::SeqCst);
    let _ = state.probe_now.send(());
}

/// The rounds and sweeps a probe answers: read before it starts, compared after it.
#[derive(Clone, Copy, PartialEq)]
struct Asked {
    round: u64,
    sweep: u64,
    partial_sweep: u64,
}

impl Asked {
    fn now(state: &AppState) -> Self {
        Self {
            round: state.round.load(Ordering::SeqCst),
            sweep: state.sweep.load(Ordering::SeqCst),
            partial_sweep: state.partial_sweep.load(Ordering::SeqCst),
        }
    }
}

/// How a Service stands while its task waits for the next probe.
struct Standing {
    /// None of its endpoints works, so it sits out a `check_what_works`. Not when that reading is
    /// older than a critical interval, or when nothing else answers either: then its own failure can
    /// be the old news.
    failing: bool,
    /// While a list is down, the first Service that still answers is checked at the critical
    /// interval. It is the proof that the internet is there, and in a list that is not critical that
    /// proof could be many minutes old. When nothing answers, every Service is: any of them can be
    /// the first to show that the internet is back.
    witness: bool,
}

fn standing(snap: &Snapshot, list_id: &str, service_id: &str) -> Standing {
    let first_answering = snap
        .lists
        .iter()
        .flat_map(|l| l.services.iter().map(move |s| (&l.id, s)))
        .find(|(_, s)| s.endpoints.iter().any(crate::probe::answers));
    Standing {
        failing: find_service(snap, list_id, service_id)
            .is_some_and(|s| crate::probe::nothing_answers([s])),
        witness: snap.lists.iter().any(|l| l.all_down)
            && first_answering.is_none_or(|(l, s)| l == list_id && s.id == service_id),
    }
}

/// Wait until the Service's next probe is due, or something asks for one that `answered` is too old
/// for. Looks again at least every critical interval, because a list can go down meanwhile.
async fn until_due(
    app: &AppHandle,
    list_id: &str,
    service_id: &str,
    (base, critical): (Duration, Duration),
    answered: Asked,
    signal_rx: &mut Receiver<()>,
) {
    let start = Instant::now();
    let mut signalled = false;
    loop {
        let state = app.state::<AppState>();
        let Standing { failing, witness } = state
            .snapshot
            .lock()
            .unwrap()
            .as_ref()
            .map(|snap| standing(snap, list_id, service_id))
            .unwrap_or(Standing {
                failing: false,
                witness: false,
            });
        let asked = Asked::now(&state);
        let sits_out = failing && !witness && start.elapsed() < critical;
        if asked.round != answered.round
            || asked.sweep != answered.sweep
            || (asked.partial_sweep != answered.partial_sweep && !sits_out)
        {
            if signalled {
                // On a refresh, settle briefly so the UI's checking paint lands first.
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            return;
        }
        let pace = if witness { critical } else { base };
        let left = pace.saturating_sub(start.elapsed());
        if left.is_zero() {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(left.min(critical)) => {}
            // A lagged receiver is fine: the counters above say what was asked.
            _ = signal_rx.recv() => signalled = true,
        }
    }
}

/// How long network changes may keep the snapshot from settling.
const NETWORK_UNSETTLED_MAX: Duration = Duration::from_secs(30);

/// Whether a network change at `now` may paint Checking and start a new round. Every new round
/// drops what the last one found, and nothing alerts before a round finishes, so a network that
/// changes every few seconds would hide a real outage. `since` is the first change since the last
/// settled snapshot; `land` clears it.
pub fn may_repaint(since: &mut Option<Instant>, now: Instant) -> bool {
    now.duration_since(*since.get_or_insert(now)) < NETWORK_UNSETTLED_MAX
}

/// Run `probe` to its end, or give it up (`None`) as soon as a new round starts: its result would be
/// dropped anyway. Dropping the future aborts its endpoint tasks, which frees their permits for the
/// new round. A signal inside the same round (`look_again`) doesn't stop it.
async fn unless_new_round<T>(
    probe: impl Future<Output = T>,
    round: &AtomicU64,
    started: u64,
    signal_rx: &mut Receiver<()>,
) -> Option<T> {
    // `&mut probe` below needs a future that stays at one place in memory.
    tokio::pin!(probe);
    loop {
        tokio::select! {
            result = &mut probe => return Some(result),
            // Can't spin on a closed channel: the sender lives in `AppState`, as long as the app.
            _ = signal_rx.recv() => {
                if round.load(Ordering::SeqCst) != started {
                    return None;
                }
            }
        }
    }
}

/// One **Service probe task**: probe this Service forever, pushing a Status delta each time, on a
/// cadence it owns. Runs until aborted by the supervisor (config change).
///
/// `signal_rx` is this task's subscription to the shared "probe now" broadcast — a manual Refresh
/// wakes every task at once.
async fn run_service_task(
    app: AppHandle,
    list_id: String,
    service: Service,
    mut signal_rx: Receiver<()>,
    generation: u64,
) {
    // True while the probe about to run is the second look at a failure (see `newly_failing`).
    let mut confirming = false;
    // What this task's last published probe answered.
    let mut answered = Asked::now(&app.state::<AppState>());

    loop {
        // Order matters: drain, then the round and the sweeps, then the clients. A Refresh or
        // network change that lands after the drain still has its signal waiting, and one that
        // lands after the round is read makes this result stale.
        drain(&mut signal_rx);
        // Read the live settings, then DROP each guard before any await (the config can mutate;
        // we always pick up the latest). Honour the floor.
        let (asked, base, fast, timeout_ms, check_block, clients, sem, memory) = {
            let state = app.state::<AppState>();
            let asked = Asked::now(&state);
            let clients = state.clients.lock().unwrap().clone();
            let cfg = state.config.lock().unwrap();
            // Base interval is decided by this Service's parent list criticality.
            let critical = cfg
                .lists
                .iter()
                .find(|l| l.id == list_id)
                .map(|l| l.critical)
                .unwrap_or(false);
            let interval = |critical| {
                Duration::from_secs(base_interval(
                    critical,
                    cfg.critical_interval_secs,
                    cfg.noncritical_interval_secs,
                ))
            };
            let (base, fast) = (interval(critical), interval(true));
            let check_block = cfg.checks_block(&service);
            (
                asked,
                base,
                fast,
                cfg.timeout_ms,
                check_block,
                clients,
                state.probe_sem.clone(),
                state.block_memory.clone(),
            )
        };

        // Probe with NO lock held (network I/O).
        let probe =
            crate::probe::probe_service(&service, &clients, &sem, timeout_ms, check_block, &memory);
        let state = app.state::<AppState>();
        let round = asked.round;
        let Some(status) = unless_new_round(probe, &state.round, round, &mut signal_rx).await
        else {
            continue; // everything shows Checking again: probe at once
        };

        // A failure of something that was fine gets a second look before anyone sees it, so one
        // lost packet is no outage. A signal ends the wait early: the next probe is that second
        // look, or the first of a new round.
        if !confirming && needs_confirm(&app, &list_id, round, &status) {
            confirming = true;
            tokio::select! {
                _ = tokio::time::sleep(CONFIRM_DELAY) => {}
                _ = signal_rx.recv() => {}
            }
            continue;
        }
        confirming = false;

        // Merge this Service's status into the shared snapshot, recompute rollups, and emit the
        // delta. The lock is held only for this synchronous call, never across an await.
        match land(
            &app,
            &list_id,
            &service.id,
            Origin {
                generation,
                round,
                in_sweep: (asked.sweep, asked.partial_sweep)
                    != (answered.sweep, answered.partial_sweep),
            },
            |_| status,
        ) {
            Landing::Applied => crate::tray::update_icon(&app),
            // The round has moved on: the wait below ends at once.
            Landing::OldRound | Landing::Dropped => {}
        }
        answered = asked;

        let paces = (jitter(base), jitter(fast.min(base)));
        until_due(&app, &list_id, &service.id, paces, answered, &mut signal_rx).await;
    }
}

/// True when `fresh` fails an endpoint that is shown as working. An endpoint shown as `Checking`
/// (launch, Refresh, a network change, a one-off check) doesn't count: nothing would flip, and the
/// user is waiting for the answer.
fn newly_failing(shown: &ServiceStatus, fresh: &ServiceStatus) -> bool {
    fresh.endpoints.iter().any(|f| {
        matches!(f.state, ServiceState::Down | ServiceState::Blocked)
            && shown.endpoints.iter().any(|s| {
                s.id == f.id && matches!(s.state, ServiceState::Up | ServiceState::Reachable)
            })
    })
}

/// `newly_failing` against the live snapshot. Never for a result from an older round: `land` drops
/// that one.
fn needs_confirm(app: &AppHandle, list_id: &str, round: u64, fresh: &ServiceStatus) -> bool {
    let state = app.state::<AppState>();
    let guard = state.snapshot.lock().unwrap();
    if state.round.load(Ordering::SeqCst) != round {
        return false;
    }
    guard
        .as_ref()
        .and_then(|snap| find_service(snap, list_id, &fresh.id))
        .is_some_and(|shown| newly_failing(shown, fresh))
}

fn find_service<'a>(
    snap: &'a Snapshot,
    list_id: &str,
    service_id: &str,
) -> Option<&'a ServiceStatus> {
    snap.lists
        .iter()
        .find(|l| l.id == list_id)?
        .services
        .iter()
        .find(|s| s.id == service_id)
}

/// What became of a probe result.
#[derive(Debug, PartialEq)]
enum Landing {
    Applied,
    /// The probe started before the last Checking paint: dropped.
    OldRound,
    /// From a superseded task generation, before the first snapshot, or for an unknown list or
    /// service: dropped.
    Dropped,
}

/// Where a result belongs: the task generation and the probe round it started in.
#[derive(Clone, Copy)]
struct Origin {
    generation: u64,
    round: u64,
    /// The Service's first result after a sweep, which measures already what this result could ask.
    in_sweep: bool,
}

/// Why a result may not touch the snapshot, if it may not. `abort()` lands only at an await, so a
/// task from before the last `respawn_tasks` can still finish its probe: that result describes a
/// config that no longer exists.
fn outdated(live: Origin, result: Origin) -> Option<Landing> {
    if live.generation != result.generation {
        Some(Landing::Dropped)
    } else if live.round != result.round {
        Some(Landing::OldRound)
    } else {
        None
    }
}

/// The one way a probe result reaches the live snapshot. Rewrites one Service from its *current*
/// status (so a one-off check can't clobber a result that landed a moment earlier), rolls up and
/// emits the Status delta.
///
/// Load-bearing: the snapshot `Mutex` is taken and dropped entirely within this synchronous
/// function — no `.await` happens while it's held. The generation and round checks and the emit
/// all happen under it, so a stale result can't slip in after `emit_checking` and events leave in
/// order.
fn land(
    app: &AppHandle,
    list_id: &str,
    service_id: &str,
    origin: Origin,
    derive: impl FnOnce(&ServiceStatus) -> ServiceStatus,
) -> Landing {
    let state = app.state::<AppState>();
    let mut guard = state.snapshot.lock().unwrap();
    let live = Origin {
        generation: state.generation.load(Ordering::SeqCst),
        round: state.round.load(Ordering::SeqCst),
        ..origin
    };
    if let Some(dropped) = outdated(live, origin) {
        return dropped;
    }
    let Some(snap) = guard.as_mut() else {
        return Landing::Dropped;
    };
    let Some(shown) = find_service(snap, list_id, service_id) else {
        return Landing::Dropped;
    };
    let next = derive(shown);
    // Not "it answered before": a one-off check shows Checking by now. In a list that was down
    // already, it was failing before that check too.
    let stopped = !crate::probe::nothing_answers([shown]) && crate::probe::nothing_answers([&next]);

    let down_lists = |snap: &Snapshot| snap.lists.iter().map(|l| l.all_down).collect::<Vec<_>>();
    let (was_settled, was_down, was_cut_off) = (snap.settled, down_lists(snap), snap.cut_off);
    let Some(delta) = recompute_delta(snap, list_id, next) else {
        return Landing::Dropped;
    };
    // Only a settled snapshot says whether the internet is there; until then `cut_off` is false.
    let mut back_online = false;
    if delta.settled {
        back_online =
            crate::probe::note_cut_off(&state.was_cut_off, &state.block_memory, delta.cut_off);
        *state.network_unsettled_since.lock().unwrap() = None;
    }

    // The end of a one-off check can release what other lists were holding (`recompute_delta`),
    // and a delta carries only its own list: then the whole snapshot goes out.
    let is_down = down_lists(snap);
    let others_moved = snap
        .lists
        .iter()
        .zip(was_down.iter().zip(&is_down))
        .any(|(l, (was, is))| l.id != list_id && was != is);
    let _ = if others_moved {
        app.emit(EVENT_STATUS, &*snap)
    } else {
        app.emit(EVENT_SERVICE, &delta)
    };

    let stopped = stopped
        && snap
            .lists
            .iter()
            .zip(&was_down)
            .any(|(l, was)| l.id == list_id && !was);

    // Look now rather than let each service wait out its interval. A round in flight measures
    // everything anyway.
    let went_down = was_down.iter().zip(&is_down).any(|(was, is)| *is && !*was);
    let newly_cut_off = snap.cut_off && !was_cut_off;
    if back_online {
        // A service that failed early in this round would stay down.
        look_again(&state);
    } else if was_settled && newly_cut_off && origin.in_sweep {
        // What sat out this sweep failed before it, and may work by now: a VPN on the router that
        // drops swaps which list works. Only those answer this; the rest have just been measured.
        let _ = state.probe_now.send(());
    } else if was_settled
        && (went_down
            || newly_cut_off
            // A sweep's own failures ask nothing new, or each would start the next one.
            || (stopped && is_down.contains(&true) && !origin.in_sweep))
    {
        // Is it only this, or the whole internet? What the others show can be minutes old.
        check_what_works(&state);
    } else if was_settled && was_down != is_down {
        state.wan_now.notify_one(); // the IP may have changed with it
    }
    Landing::Applied
}

// ---------------------------------------------------------------------------
// One-off checks ("check this one now")
// ---------------------------------------------------------------------------

/// A Service's status with some endpoints put back to `Checking` — all of them when
/// `endpoint_id` is `None`, else just that one — so the UI can show "being re-checked" at once.
/// Pure. The Service's own state is rolled up again from its endpoints.
pub fn checking_status(current: &ServiceStatus, endpoint_id: Option<&str>) -> ServiceStatus {
    let mut s = current.clone();
    for ep in s.endpoints.iter_mut() {
        if endpoint_id.is_none_or(|id| ep.id == id) {
            ep.state = ServiceState::Checking;
            ep.latency_ms = None;
            ep.cause = None;
            ep.reason = None;
            ep.checked_at = None;
        }
    }
    s.state = worst_state(&s.endpoints.iter().map(|e| e.state).collect::<Vec<_>>());
    s
}

/// A Service's status with one endpoint's fresh result swapped in and the Service's state rolled
/// up again. An endpoint that is no longer in the Service (it was edited meanwhile) changes nothing.
pub fn merge_endpoint(current: &ServiceStatus, fresh: &EndpointStatus) -> ServiceStatus {
    let mut s = current.clone();
    if let Some(slot) = s.endpoints.iter_mut().find(|e| e.id == fresh.id) {
        *slot = fresh.clone();
    }
    s.state = worst_state(&s.endpoints.iter().map(|e| e.state).collect::<Vec<_>>());
    s
}

/// Put a Service (or one of its endpoints) back to `Checking` in the snapshot **without touching
/// the rollups**: `all_down`, `overall`, `cut_off` and `settled` stay exactly as they were, and
/// the returned delta carries those unchanged values. Re-checking one site is local — it must not
/// make the whole app look like it is refreshing (gray orb), nor flip an Offline machine out of
/// "offline" for the length of one probe. The real result later goes through `recompute_delta`.
/// `None` for an unknown list/service.
pub fn mark_checking(
    snap: &mut Snapshot,
    list_id: &str,
    service_id: &str,
    endpoint_id: Option<&str>,
) -> Option<ServiceDelta> {
    let list = snap.lists.iter_mut().find(|l| l.id == list_id)?;
    let slot = list.services.iter_mut().find(|s| s.id == service_id)?;
    *slot = checking_status(slot, endpoint_id);
    Some(ServiceDelta {
        list_id: list_id.to_string(),
        service: slot.clone(),
        list_all_down: list.all_down,
        overall: snap.overall,
        cut_off: snap.cut_off,
        settled: snap.settled,
    })
}

/// `mark_checking` on the live snapshot, with the same lock discipline and generation check as
/// `land`. Returns the round the check belongs to, or `None` when the target wasn't marked.
fn apply_marking(
    app: &AppHandle,
    list_id: &str,
    service_id: &str,
    generation: u64,
    endpoint_id: Option<&str>,
) -> Option<u64> {
    let state = app.state::<AppState>();
    let mut guard = state.snapshot.lock().unwrap();
    if state.generation.load(Ordering::SeqCst) != generation {
        return None;
    }
    let delta = mark_checking(guard.as_mut()?, list_id, service_id, endpoint_id)?;
    let _ = app.emit(EVENT_SERVICE, &delta);
    Some(state.round.load(Ordering::SeqCst))
}

/// Re-check one Service now — every endpoint of it, or only `endpoint_id` — leaving everything
/// else (other services, the schedule, the WAN lookup) alone. The target shows `Checking` at once;
/// the result arrives later as an ordinary Status delta.
///
/// Errors only for something that can't be checked: a list/service that isn't there (or is
/// disabled), or an endpoint that isn't in that service.
pub fn check_now(
    app: &AppHandle,
    list_id: &str,
    service_id: &str,
    endpoint_id: Option<&str>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let (mut service, timeout_ms, check_block) = {
        let cfg = state.config.lock().unwrap();
        let service = cfg
            .lists
            .iter()
            .find(|l| l.id == list_id)
            .and_then(|l| l.services.iter().find(|s| s.id == service_id && s.enabled))
            .cloned()
            .ok_or("That service isn't being checked")?;
        let check_block = cfg.checks_block(&service);
        (service, cfg.timeout_ms, check_block)
    };
    if let Some(eid) = endpoint_id {
        service.endpoints.retain(|e| e.id == eid);
        if service.endpoints.is_empty() {
            return Err("That endpoint isn't part of the service".into());
        }
    }

    let generation = state.generation.load(Ordering::SeqCst);
    let mut signal_rx = state.probe_now.subscribe(); // before the round is read, to miss none
    let Some(round) = apply_marking(app, list_id, service_id, generation, endpoint_id) else {
        return Err("That service has no status yet".into());
    };

    let clients = state.clients.lock().unwrap().clone();
    let (sem, memory) = (state.probe_sem.clone(), state.block_memory.clone());
    let (app, list_id, service_id) = (app.clone(), list_id.to_string(), service_id.to_string());
    let endpoint_only = endpoint_id.is_some();
    tauri::async_runtime::spawn(async move {
        // Probe with NO lock held (network I/O).
        let probe =
            crate::probe::probe_service(&service, &clients, &sem, timeout_ms, check_block, &memory);
        let state = app.state::<AppState>();
        let Some(fresh) = unless_new_round(probe, &state.round, round, &mut signal_rx).await else {
            return; // the new round measures it
        };
        let landed = land(
            &app,
            &list_id,
            &service_id,
            Origin {
                generation,
                round,
                in_sweep: false,
            },
            |cur| match endpoint_only {
                true => fresh
                    .endpoints
                    .iter()
                    .fold(cur.clone(), |s, ep| merge_endpoint(&s, ep)),
                false => fresh.clone(),
            },
        );
        if let Landing::Applied = landed {
            crate::tray::update_icon(&app);
        }
    });
    Ok(())
}

/// The ids of the services in `list_id` that are being checked (enabled ones), in order. `None` for
/// a list that isn't there. Pure, so "which services does a list check cover" is testable.
pub fn enabled_service_ids(cfg: &crate::models::Config, list_id: &str) -> Option<Vec<String>> {
    let list = cfg.lists.iter().find(|l| l.id == list_id)?;
    Some(
        list.services
            .iter()
            .filter(|s| s.enabled)
            .map(|s| s.id.clone())
            .collect(),
    )
}

/// Re-check every service of one list now, leaving all other lists alone. Each service shows
/// `Checking` at once and lands its own result, exactly like `check_now`.
pub fn check_list_now(app: &AppHandle, list_id: &str) -> Result<(), String> {
    let ids = {
        let state = app.state::<AppState>();
        let cfg = state.config.lock().unwrap();
        enabled_service_ids(&cfg, list_id).ok_or("That list isn't there")?
    };
    // One service that can't be checked (removed a moment ago) must not stop the rest.
    for id in ids {
        let _ = check_now(app, list_id, &id, None);
    }
    Ok(())
}

/// Pure rollup: replace the Service in `list_id`, recompute every List's `all_down` and the overall
/// Severity (writing them back into `snap`), and return the Status delta to emit. `None` on an
/// unknown list/service id. Split out from `land` so it's unit-testable without an `AppHandle`.
///
/// While a one-off check is in flight the rollups stay as they were. A settled snapshot with a
/// `Checking` endpoint means exactly that (a round clears `settled` first), and rolling up around
/// the placeholder would end a real alarm until the check is done.
fn recompute_delta(
    snap: &mut Snapshot,
    list_id: &str,
    status: ServiceStatus,
) -> Option<ServiceDelta> {
    let index = snap.lists.iter().position(|l| l.id == list_id)?;
    let slot = snap.lists[index]
        .services
        .iter_mut()
        .find(|s| s.id == status.id)?;
    *slot = status.clone();

    // Written back into the stored Snapshot as well as the delta: the WAN task emits that stored
    // Snapshot wholesale on `status-update`, so a stale value there would mislead the frontend.
    let settled = crate::probe::is_settled(&snap.lists);
    if settled || !snap.settled {
        for list in snap.lists.iter_mut() {
            list.all_down = crate::models::list_all_down(&list.services);
        }
        snap.overall = crate::probe::overall_severity(&snap.lists);
        snap.cut_off = crate::probe::is_cut_off(&snap.lists);
        snap.settled = settled;
    }

    Some(ServiceDelta {
        list_id: list_id.to_string(),
        service: status,
        list_all_down: snap.lists[index].all_down,
        overall: snap.overall,
        cut_off: snap.cut_off,
        settled: snap.settled,
    })
}

// ---------------------------------------------------------------------------
// Supervisor + WAN task
// ---------------------------------------------------------------------------

/// Abort all running Service probe tasks, paint Checking, and spawn a fresh one per enabled
/// Service. Called on startup and after every config mutation.
///
/// Order matters: abort → bump generation → Checking → spawn. Bumping before the Checking paint
/// means any old task still finishing its probe is dropped by `land` instead of
/// overwriting the Checking state with a result for the old config.
///
/// ponytail: abort-all then respawn-all — mutations are rare and user-driven, so per-Service task
/// diffing isn't worth it. Add diffing only if respawn churn ever shows up as a problem.
pub fn respawn_tasks(app: &AppHandle) {
    let state = app.state::<AppState>();

    // Stop the old generation first so we never double-probe a Service.
    {
        let mut tasks = state.tasks.lock().unwrap();
        for handle in tasks.drain(..) {
            handle.abort();
        }
    }
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    crate::emit_checking(app);

    // Snapshot what to spawn from the current config (clone out, drop the lock).
    let plan: Vec<(String, Service)> = {
        let cfg = state.config.lock().unwrap();
        cfg.lists
            .iter()
            .flat_map(|list| {
                let list_id = list.id.clone();
                list.services
                    .iter()
                    .filter(|s| s.enabled)
                    .map(move |s| (list_id.clone(), s.clone()))
            })
            .collect()
    };

    let mut handles = Vec::with_capacity(plan.len());
    for (list_id, service) in plan {
        let app = app.clone();
        let signal_rx = state.probe_now.subscribe();
        // tauri::async_runtime::spawn carries its own runtime handle, so this works from `setup`
        // (the main thread, with no Tokio reactor in scope). Its JoinHandle has `.abort()` too.
        handles.push(tauri::async_runtime::spawn(run_service_task(
            app, list_id, service, signal_rx, generation,
        )));
    }
    *state.tasks.lock().unwrap() = handles;
}

/// Refresh WAN every ~5 min (and on a "probe now" signal). Pushes a full `status-update` snapshot
/// reusing the existing event + frontend listener, rather than inventing a WAN-specific delta.
const WAN_REFRESH: Duration = Duration::from_secs(300);

/// Retry cadence after a failed/empty WAN fetch (e.g. right after a network/VPN change, before
/// the new route is ready) — much shorter than `WAN_REFRESH` so the header catches up in seconds
/// instead of waiting out the full 5 min cycle.
const WAN_RETRY: Duration = Duration::from_secs(10);

/// Least time between two probe rounds that a new IP starts. With a proxy or VPN that spreads its
/// connections over several exits, every lookup can find another IP.
const IP_ROUND_GAP: Duration = Duration::from_secs(30);

/// How long to wait before the next WAN fetch, given whether the last one succeeded. Pure so it's
/// unit-testable without an `AppHandle`. Keyed off the *fetch's* outcome, not whether a WAN IP is
/// cached — a failed refetch must keep retrying fast even if an old IP is still on screen.
pub fn next_wan_delay(last_ok: bool) -> Duration {
    if last_ok {
        WAN_REFRESH
    } else {
        WAN_RETRY
    }
}

/// True when any enabled service has the (experimental) block check on.
fn watches_blocks(cfg: &crate::models::Config) -> bool {
    cfg.lists
        .iter()
        .flat_map(|l| &l.services)
        .any(|s| s.enabled && cfg.checks_block(s))
}

/// True when a WAN lookup makes the block memory stale: the IP differs from the last known one,
/// and the memory was not already cleared since that last lookup. The first lookup at launch
/// changes nothing (the memory starts empty). After a network change netwatch has cleared it
/// before this fetch began, so what it holds was read on the new route; clearing again would
/// read every block page a second time. `fetch_started` and `seen` are memory epochs: taken
/// before this fetch, and after the last lookup was handled.
fn memory_stale_after_lookup(
    prev: Option<&crate::models::WanInfo>,
    fresh: &crate::models::WanInfo,
    fetch_started: u64,
    seen: u64,
) -> bool {
    prev.is_some_and(|p| p.ip != fresh.ip) && fetch_started == seen
}

/// Spawn the single WAN task. Built once in `setup`.
pub fn spawn_wan_task(app: &AppHandle) {
    let app = app.clone();
    let mut signal_rx = app.state::<AppState>().probe_now.subscribe();
    tauri::async_runtime::spawn(async move {
        let mut seen = app.state::<AppState>().block_memory.epoch();
        // A new IP asked for a probe round that `IP_ROUND_GAP` still holds back.
        let mut round_due = false;
        let mut last_round: Option<Instant> = None;
        loop {
            drain(&mut signal_rx); // this fetch answers them
            let fetch_started = app.state::<AppState>().block_memory.epoch();
            // Clone client + providers out of the lock before awaiting.
            let (client, providers) = {
                let state = app.state::<AppState>();
                let client = state.clients.lock().unwrap().wan.clone();
                let providers = state.config.lock().unwrap().ip_providers.clone();
                (client, providers)
            };

            // Capture the fetch's own outcome — this (not whether a WAN IP is cached) drives the
            // next wait, so a failed post-change refetch keeps retrying fast (see next_wan_delay).
            let fetched = crate::wan::fetch_wan(&client, &providers).await;
            let last_ok = fetched.is_some();
            if let Some(info) = fetched {
                let state = app.state::<AppState>();
                // Read the config before taking the WAN lock: never hold both.
                let watching = watches_blocks(&state.config.lock().unwrap());
                let mut wan = state.wan.lock().unwrap();
                // The epoch this IP's memory starts at: ours after a clear here; otherwise the
                // fetch's start, so a clear that lands mid-fetch (a network change) still counts
                // as "already cleared" for the next lookup.
                let stale = memory_stale_after_lookup(wan.as_ref(), &info, fetch_started, seen);
                seen = fetch_started;
                if stale {
                    state.block_memory.clear();
                    seen = state.block_memory.epoch();
                    // Only when some service uses the block check: a probe round at once rather
                    // than wait for the timer, so a stale answer does not linger. With no switch on,
                    // an IP change triggers nothing new.
                    round_due = watching;
                }
                *wan = Some(crate::wan::keep_country(info, wan.as_ref()));
            }
            if round_due && last_round.is_none_or(|at| at.elapsed() >= IP_ROUND_GAP) {
                look_again(&app.state::<AppState>());
                // Take back our own signal, or it would start the next lookup at once. Only one: a
                // network change signalled during this lookup must still start one.
                let _ = signal_rx.try_recv();
                round_due = false;
                last_round = Some(Instant::now());
            }

            // Put the fresh WAN into the stored snapshot and emit it (under the snapshot lock, so
            // it can't overtake a later delta). The Service tasks own the lists.
            {
                let state = app.state::<AppState>();
                let wan = state.wan.lock().unwrap().clone();
                let mut guard = state.snapshot.lock().unwrap();
                if let Some(snap) = guard.as_mut() {
                    snap.wan = wan;
                    let _ = app.emit(EVENT_STATUS, &*snap);
                }
            }
            crate::tray::refresh_menu(&app); // it shows the IP

            // Refresh on schedule; retry sooner after a failed fetch; wake on a "probe now" signal
            // or `wan_now`.
            let mut wait = next_wan_delay(last_ok);
            if let (true, Some(at)) = (round_due, last_round) {
                wait = wait.min(IP_ROUND_GAP.saturating_sub(at.elapsed()));
            }
            let state = app.state::<AppState>();
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = signal_rx.recv() => {}
                _ = state.wan_now.notified() => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_interval_picks_by_criticality_and_floors() {
        assert_eq!(base_interval(true, 20, 60), 20, "critical → critical_secs");
        assert_eq!(
            base_interval(false, 20, 60),
            60,
            "non-critical → noncritical_secs"
        );
        // Below the floor → clamped to MIN_INTERVAL_SECS (10).
        assert_eq!(
            base_interval(true, 3, 60),
            10,
            "critical below floor clamps to 10"
        );
        assert_eq!(
            base_interval(false, 20, 1),
            10,
            "non-critical below floor clamps to 10"
        );
    }

    #[test]
    fn jitter_stays_within_bounds() {
        let d = Duration::from_secs(8);
        let span = d / JITTER_FRAC; // 1s
        for _ in 0..200 {
            let j = jitter(d);
            assert!(j >= d - span, "jitter {j:?} below lower bound");
            assert!(j <= d + span, "jitter {j:?} above upper bound");
        }
    }

    #[test]
    fn jitter_zero_interval_is_noop() {
        assert_eq!(jitter(Duration::ZERO), Duration::ZERO);
    }

    #[test]
    fn next_wan_delay_picks_by_last_fetch_outcome() {
        assert_eq!(
            next_wan_delay(true),
            WAN_REFRESH,
            "success → full 300s cadence"
        );
        assert_eq!(
            next_wan_delay(false),
            WAN_RETRY,
            "failure → short 10s retry"
        );
    }

    // ----- delta rollup -----

    use crate::models::{EndpointStatus, ListStatus, ServiceState, Severity};

    fn svc(id: &str, state: ServiceState) -> ServiceStatus {
        ServiceStatus {
            id: id.into(),
            label: id.into(),
            state,
            endpoints: vec![EndpointStatus {
                id: format!("{id}-e"),
                host: "h".into(),
                port: 443,
                state,
                latency_ms: None,
                cause: None,
                reason: None,
                checked_at: None,
            }],
        }
    }

    fn snap_with(critical: bool, services: Vec<ServiceStatus>) -> Snapshot {
        Snapshot {
            lists: vec![ListStatus {
                id: "l1".into(),
                name: "L".into(),
                icon: "".into(),
                all_down: false,
                services,
                collapsed: false,
                critical,
            }],
            overall: Severity::Green,
            wan: None,
            cut_off: false,
            settled: true,
            via_proxy: false,
        }
    }

    #[test]
    fn delta_replaces_service_and_recomputes_rollup() {
        // Critical list, two services: one already Down, one Up. Flip the Up one to Down → the
        // whole list is now all_down → overall Red.
        let mut snap = snap_with(
            true,
            vec![svc("a", ServiceState::Down), svc("b", ServiceState::Up)],
        );
        let delta = recompute_delta(&mut snap, "l1", svc("b", ServiceState::Down)).unwrap();

        assert_eq!(delta.service.id, "b");
        assert_eq!(delta.service.state, ServiceState::Down, "service replaced");
        assert!(delta.list_all_down, "every service now fully failing");
        assert_eq!(delta.overall, Severity::Red, "critical list all_down → Red");
        // Written back into the snapshot too.
        assert!(snap.lists[0].all_down);
        assert_eq!(snap.overall, Severity::Red);
    }

    // ----- one-off checks -----

    /// (state, latency) of each endpoint — `EndpointStatus` has no `==`, and these are what matter.
    fn shape(s: &ServiceStatus) -> Vec<(ServiceState, Option<u64>)> {
        s.endpoints
            .iter()
            .map(|e| (e.state, e.latency_ms))
            .collect()
    }

    /// A group: three endpoints, each its own state.
    fn group(states: &[ServiceState]) -> ServiceStatus {
        let endpoints: Vec<EndpointStatus> = states
            .iter()
            .enumerate()
            .map(|(i, s)| EndpointStatus {
                id: format!("e{i}"),
                host: format!("h{i}"),
                state: *s,
                latency_ms: Some(10 + i as u64),
                ..svc("e", *s).endpoints.remove(0)
            })
            .collect();
        ServiceStatus {
            id: "g".into(),
            label: "Claude".into(),
            state: worst_state(states),
            endpoints,
        }
    }

    #[test]
    fn the_extra_round_after_an_ip_change_is_only_for_block_check_users() {
        let mut cfg = crate::models::Config::default();
        assert!(!watches_blocks(&cfg), "defaults: nothing watches");
        let list = cfg.lists.first_mut().expect("a default list");
        let svc = list.services.first_mut().expect("a default service");
        svc.check_block = Some(true);
        assert!(watches_blocks(&cfg));
        cfg.lists[0].services[0].enabled = false;
        assert!(!watches_blocks(&cfg), "a disabled service is not probed");
        cfg.lists[0].services[0].enabled = true;
        cfg.lists[0].services[0].check_block = None;
        cfg.check_blocks = true;
        assert!(watches_blocks(&cfg), "the global switch counts");
        for s in cfg.lists.iter_mut().flat_map(|l| &mut l.services) {
            s.check_block = Some(false);
        }
        assert!(!watches_blocks(&cfg), "every service opted out");
    }

    #[test]
    fn only_a_new_ip_the_memory_has_not_seen_clears_it() {
        let wan = |ip: &str| crate::models::WanInfo {
            ip: ip.into(),
            country_code: "US".into(),
            country_name: "United States".into(),
            flag_emoji: String::new(),
            checked_at: 0,
            provider: "ifconfig.me/ip".into(),
        };
        let (a, b) = (wan("1.1.1.1"), wan("2.2.2.2"));
        assert!(
            !memory_stale_after_lookup(None, &a, 0, 0),
            "first lookup: the memory starts empty"
        );
        assert!(!memory_stale_after_lookup(Some(&a), &a, 0, 0), "same IP");
        assert!(
            memory_stale_after_lookup(Some(&a), &b, 3, 3),
            "a new IP, nothing cleared since"
        );
        // Netwatch cleared (epoch 3 -> 4) before this fetch: the memory was refilled on the new
        // route, so clearing again would read each block page twice.
        assert!(
            !memory_stale_after_lookup(Some(&a), &b, 4, 3),
            "already cleared by the network change"
        );
    }

    #[test]
    fn checking_clears_a_block_cause() {
        let mut g = svc("g", ServiceState::Blocked);
        g.endpoints[0].cause = Some(crate::models::BlockCause::Cloudflare);
        assert_eq!(checking_status(&g, None).endpoints[0].cause, None);
    }

    #[test]
    fn checking_status_marks_the_whole_service_or_one_endpoint() {
        use ServiceState::*;
        let g = group(&[Up, Down, Up]);

        let all = checking_status(&g, None);
        assert!(all
            .endpoints
            .iter()
            .all(|e| e.state == Checking && e.latency_ms.is_none()));
        assert_eq!(all.state, Checking);

        let one = checking_status(&g, Some("e1"));
        assert_eq!(
            one.endpoints.iter().map(|e| e.state).collect::<Vec<_>>(),
            [Up, Checking, Up],
            "only the asked endpoint goes back to Checking"
        );
        assert_eq!(
            one.endpoints[0].latency_ms,
            Some(10),
            "the others keep their latency"
        );
        assert_eq!(
            one.state, Checking,
            "worst-wins: a Checking endpoint makes the group Checking"
        );
        assert_eq!(one.id, "g");
        assert_eq!(one.label, "Claude");

        // An unknown endpoint id changes nothing.
        assert_eq!(shape(&checking_status(&g, Some("nope"))), shape(&g));
    }

    #[test]
    fn merge_endpoint_swaps_one_result_in_and_rolls_up_again() {
        use ServiceState::*;
        // A group mid-check: e1 is being re-checked, the others are settled.
        let mid = checking_status(&group(&[Up, Down, Up]), Some("e1"));
        let fresh = EndpointStatus {
            id: "e1".into(),
            latency_ms: Some(42),
            ..svc("e", Up).endpoints.remove(0)
        };

        let merged = merge_endpoint(&mid, &fresh);
        assert_eq!(merged.endpoints[1].state, Up);
        assert_eq!(merged.endpoints[1].latency_ms, Some(42));
        assert_eq!(merged.state, Up, "all Up now");

        // …and when it is still Down, the group stays Down.
        let still = EndpointStatus {
            id: "e1".into(),
            latency_ms: None,
            ..svc("e", Down).endpoints.remove(0)
        };
        assert_eq!(merge_endpoint(&mid, &still).state, Down);

        // A result for an endpoint that is gone (edited meanwhile) changes nothing.
        let gone = EndpointStatus {
            id: "zzz".into(),
            latency_ms: None,
            ..svc("e", Down).endpoints.remove(0)
        };
        assert_eq!(
            shape(&merge_endpoint(&group(&[Up, Up, Up]), &gone)),
            shape(&group(&[Up, Up, Up]))
        );
    }

    /// The two steps of a one-off check, on a snapshot: the target shows Checking with every
    /// rollup left alone, then the real result rolls everything up.
    #[test]
    fn a_one_off_check_marks_only_the_target_then_settles() {
        use ServiceState::*;
        let mut snap = snap_with(false, vec![group(&[Up, Down, Up]), svc("other", Up)]);

        let marked = mark_checking(&mut snap, "l1", "g", Some("e1")).unwrap();
        assert_eq!(marked.service.state, Checking);
        assert_eq!(snap.lists[0].services[0].endpoints[1].state, Checking);
        assert_eq!(
            snap.lists[0].services[0].endpoints[0].state, Up,
            "other hosts untouched"
        );
        assert_eq!(
            snap.lists[0].services[1].state, Up,
            "the other service is untouched"
        );
        // Nothing global moved: the rest of the app must not look like it is refreshing.
        assert!(
            marked.settled && snap.settled,
            "a local re-check is not an unsettled snapshot"
        );
        assert_eq!(marked.overall, Severity::Green);
        assert!(!marked.cut_off && !marked.list_all_down);

        let fresh = EndpointStatus {
            id: "e1".into(),
            latency_ms: Some(30),
            ..svc("e", Up).endpoints.remove(0)
        };
        let merged = merge_endpoint(&snap.lists[0].services[0].clone(), &fresh);
        let landed = recompute_delta(&mut snap, "l1", merged).unwrap();
        assert_eq!(landed.service.state, Up);
        assert!(landed.settled);
        assert_eq!(landed.overall, Severity::Green);
    }

    /// An offline machine stays "offline" while one site is re-checked (it used to flip to a plain
    /// alarm for the length of the probe, because a Checking endpoint ends cut-off).
    #[test]
    fn a_one_off_check_does_not_lift_cut_off() {
        use ServiceState::*;
        let mut snap = snap_with(true, vec![svc("a", Down), svc("b", Down)]);
        recompute_delta(&mut snap, "l1", svc("a", Down)); // settle the rollups: all down, cut off
        assert!(snap.cut_off && snap.lists[0].all_down && snap.overall == Severity::Red);

        let marked = mark_checking(&mut snap, "l1", "a", None).unwrap();
        assert_eq!(marked.service.state, Checking);
        assert!(
            marked.cut_off && snap.cut_off,
            "still offline while it re-checks"
        );
        assert!(marked.list_all_down && snap.lists[0].all_down);
        assert_eq!(marked.overall, Severity::Red);
        assert!(marked.settled);

        // Both services re-checked (a click on the list): the alarm holds until the last lands.
        mark_checking(&mut snap, "l1", "b", None).unwrap();
        let first = recompute_delta(&mut snap, "l1", svc("a", Up)).unwrap();
        assert!(
            first.cut_off && first.list_all_down && first.settled,
            "b is still out"
        );
        let last = recompute_delta(&mut snap, "l1", svc("b", Down)).unwrap();
        assert!(
            !last.cut_off && !last.list_all_down && last.settled,
            "a answered"
        );
    }

    #[test]
    fn marking_an_unknown_target_does_nothing() {
        let mut snap = snap_with(false, vec![svc("a", ServiceState::Up)]);
        assert!(mark_checking(&mut snap, "nope", "a", None).is_none());
        assert!(mark_checking(&mut snap, "l1", "nope", None).is_none());
        assert_eq!(snap.lists[0].services[0].state, ServiceState::Up);
    }

    #[test]
    fn a_list_check_covers_exactly_its_enabled_services() {
        use crate::models::{Config, Endpoint, Service};
        let mut cfg = Config::default();
        let list = &mut cfg.lists[0];
        let all_ids: Vec<String> = list.services.iter().map(|s| s.id.clone()).collect();
        assert!(all_ids.len() >= 2, "the seeded list has several services");

        // Every service enabled → every id, in the list's order.
        assert_eq!(
            enabled_service_ids(&cfg, &cfg.lists[0].id),
            Some(all_ids.clone())
        );

        // A disabled one is skipped, a newly added one is included.
        cfg.lists[0].services[0].enabled = false;
        let mut extra = Service::with_endpoints("Extra", vec![Endpoint::new("example.com", 443)]);
        extra.enabled = true;
        let extra_id = extra.id.clone();
        cfg.lists[0].services.push(extra);
        let mut want: Vec<String> = all_ids[1..].to_vec();
        want.push(extra_id);
        assert_eq!(enabled_service_ids(&cfg, &cfg.lists[0].id), Some(want));

        // Another list is not part of it, and an unknown list is None.
        let other = cfg.lists[1].id.clone();
        assert!(enabled_service_ids(&cfg, &other)
            .unwrap()
            .iter()
            .all(|id| !all_ids.contains(id)));
        assert_eq!(enabled_service_ids(&cfg, "nope"), None);
    }

    #[test]
    fn a_result_from_before_a_respawn_or_a_new_round_is_dropped() {
        let at = |generation, round| Origin {
            generation,
            round,
            in_sweep: false,
        };
        assert_eq!(
            outdated(at(2, 5), at(1, 4)),
            Some(Landing::Dropped),
            "the config changed"
        );
        assert_eq!(
            outdated(at(2, 5), at(2, 4)),
            Some(Landing::OldRound),
            "Refresh or a network change"
        );
        assert_eq!(outdated(at(2, 5), at(2, 5)), None);
    }

    /// A network that changes every few seconds must not restart the round for ever: nothing would
    /// settle, and an outage in that time would never alert.
    #[test]
    fn network_changes_stop_restarting_the_round_after_a_while() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut since = None;
        assert!(may_repaint(&mut since, at(0)));
        assert!(may_repaint(&mut since, at(12)) && may_repaint(&mut since, at(24)));
        assert!(!may_repaint(&mut since, at(36)), "now let it settle");
        since = None; // `land`: it settled
        assert!(may_repaint(&mut since, at(48)));
    }

    #[test]
    fn delta_recovery_clears_all_down() {
        let mut snap = snap_with(
            true,
            vec![svc("a", ServiceState::Down), svc("b", ServiceState::Down)],
        );
        snap.lists[0].all_down = true;
        let delta = recompute_delta(&mut snap, "l1", svc("b", ServiceState::Up)).unwrap();
        assert!(!delta.list_all_down, "one service back up → not all_down");
        assert_eq!(delta.overall, Severity::Green);
    }

    #[test]
    fn delta_unknown_ids_return_none() {
        let mut snap = snap_with(false, vec![svc("a", ServiceState::Up)]);
        assert!(recompute_delta(&mut snap, "nope", svc("a", ServiceState::Down)).is_none());
        assert!(recompute_delta(&mut snap, "l1", svc("ghost", ServiceState::Down)).is_none());
    }
}
