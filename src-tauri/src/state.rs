//! Shared application state, registered with Tauri via `app.manage(...)` and reachable from any
//! command or the background loop through `app.state::<AppState>()`.
//!
//! All fields use `std::sync::Mutex`. We only ever clone the data out of a lock and drop the guard
//! *before* awaiting, so the locks are never held across an `.await`. (`commands::commit` holds
//! the config lock across a blocking file save on purpose, so disk order = memory order.)
//!
//! Lock order, outermost first: the tray's icon lock, `snapshot`, `clients`, `config`. `wan`, the
//! block memory and `network_unsettled_since` are taken inside `snapshot` too, never around it.
//! Whoever holds one of these may only take a later one.

use crate::clients::Clients;
use crate::models::{Config, Snapshot, WanInfo};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::async_runtime::JoinHandle;
use tokio::sync::{broadcast, Notify, Semaphore};

pub struct AppState {
    /// The live, in-memory config. Persisted to `config_path` on every mutation.
    pub config: Mutex<Config>,
    /// Where `config.json` lives (inside the per-app config dir).
    pub config_path: PathBuf,
    /// HTTP clients for the probes and the WAN lookup (`clients::rebuild` replaces them).
    pub clients: Mutex<Clients>,
    /// Most recent probe snapshot, served to the UI on startup via `get_snapshot`.
    pub snapshot: Mutex<Option<Snapshot>>,
    /// Last known WAN info, refreshed on a slower cadence than probes.
    pub wan: Mutex<Option<WanInfo>>,
    /// Shared concurrency cap: every Service probe task acquires endpoint permits here, so N
    /// tasks can't open N×endpoints sockets at once.
    pub probe_sem: Arc<Semaphore>,
    /// "Probe now" fan-out: every Service probe task (and the WAN task) is subscribed and wakes
    /// immediately. Broadcast = one sender, many receivers.
    pub probe_now: broadcast::Sender<()>,
    /// Handles to the live Service probe tasks. The supervisor aborts these before respawning, so
    /// a config change replaces the whole task set without leaking the old ones.
    pub tasks: Mutex<Vec<JoinHandle<()>>>,
    /// Bumped by every `respawn_tasks`. A probe result from an older generation is dropped:
    /// `abort()` only lands at an await, so a task already past its probe could otherwise
    /// overwrite the fresh Checking snapshot with a result for the old config.
    pub generation: AtomicU64,
    /// The probe round, bumped by every Checking paint under the snapshot lock. A result whose
    /// probe started in an older round describes the network from before a Refresh or a network
    /// change, so it is dropped.
    pub round: AtomicU64,
    /// Bumped by every `scheduler::look_again`: a "probe now" with no Checking paint, so with no new
    /// round. A Service probe task compares it to know which sweep its result answers.
    pub sweep: AtomicU64,
    /// The same for `scheduler::check_what_works`, which skips the Services that already fail.
    pub partial_sweep: AtomicU64,
    /// When network changes began to keep the snapshot unsettled; `None` once it has settled. Caps
    /// how long they can restart the round (`scheduler::may_repaint`).
    pub network_unsettled_since: Mutex<Option<Instant>>,
    /// Sites known to block this IP (ADR-0051). Cleared when the IP or the network changes or the
    /// internet drops, so a block is asked about once, not on every refresh.
    pub block_memory: crate::probe::BlockMemory,
    /// Whether the last settled snapshot was cut off, so a Checking paint in between doesn't hide
    /// that the internet came back (`probe::note_cut_off`).
    pub was_cut_off: AtomicBool,
    /// Wakes the WAN task early: the IP providers or the proxy setting changed, or a list went
    /// down or came back (a VPN on the router can change the IP with no local network event).
    pub wan_now: Notify,
    /// Set at startup when `config.json` was unusable and moved aside; taken once by the UI.
    pub load_warning: Mutex<Option<String>>,
}
