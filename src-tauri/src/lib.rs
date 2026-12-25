//! Qanary backend entrypoint.
//!
//! Wires together: load config → manage shared state → register commands → spawn one Service probe
//! task per enabled Service plus a WAN task. Each Service task probes on its own cadence and pushes
//! a `service-update` delta as its probe lands; the WAN task refreshes WAN and pushes a full
//! `status-update`. See `scheduler.rs`.

#[cfg(target_os = "macos")]
mod app_menu;
mod banners;
mod clients;
mod commands;
mod models;
mod netwatch;
mod probe;
mod scheduler;
mod state;
mod store;
mod tray;
mod tray_menu;
mod wan;

use models::Snapshot;
use state::AppState;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// Event name the frontend subscribes to for live snapshot pushes.
pub const EVENT_STATUS: &str = "status-update";
/// A click in the app menu or the tray menu that the frontend answers (`onMenuAction`).
pub const EVENT_MENU: &str = "menu-action";

/// Event name for a per-Service Status delta (one Service's status + its List's recomputed
/// `all_down` + the new overall Severity). The frontend merges it into its local snapshot.
pub const EVENT_SERVICE: &str = "service-update";

/// Emit a synthetic snapshot with all services in `Checking` state and store it.
/// Sync (no probing). Used to give instant visual feedback before a background probe resolves.
/// Starts a new probe round: a result of a probe that began before it is dropped.
///
/// The config and the WAN are read under the snapshot lock, so a paint from an older config can
/// never land over a newer one.
///
/// Every snapshot emit happens while holding the snapshot lock, so events leave in the same order
/// the snapshot changed — a later state can never be overtaken by an earlier one.
pub fn emit_checking(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    {
        let mut guard = state.snapshot.lock().unwrap();
        state.round.fetch_add(1, Ordering::SeqCst);
        let lists = probe::checking_lists(&state.config.lock().unwrap());
        let wan = state.wan.lock().unwrap().clone();
        let via_proxy = state.clients.lock().unwrap().via_proxy();
        let snapshot = Snapshot {
            // Computed, not hard-coded false: with nothing to watch there is nothing to wait for.
            settled: probe::is_settled(&lists),
            lists,
            overall: models::Severity::Green,
            wan,
            cut_off: false, // checking state is never cut-off — nothing has settled yet
            via_proxy,
        };
        let _ = app.emit(EVENT_STATUS, &snapshot);
        *guard = Some(snapshot);
    }
    tray::update_icon(app);
}

/// Push whether the checks go through the system proxy, keeping every probe status. For a network
/// change that doesn't paint Checking.
pub fn emit_route(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let mut guard = state.snapshot.lock().unwrap();
    if let Some(snap) = guard.as_mut() {
        snap.via_proxy = state.clients.lock().unwrap().via_proxy();
        let _ = app.emit(EVENT_STATUS, &*snap);
    }
}

/// Apply the config's presentation (order, collapse, name, icon, criticality) to the live snapshot
/// and push it, keeping every probe status. Used by reorder/collapse, which don't re-probe.
pub fn emit_layout(app: &tauri::AppHandle, cfg: &models::Config) {
    let state = app.state::<AppState>();
    {
        let mut guard = state.snapshot.lock().unwrap();
        if let Some(snap) = guard.as_mut() {
            probe::sync_layout(snap, cfg);
            let _ = app.emit(EVENT_STATUS, &*snap);
        }
    }
    // Order, names and criticality changed: the tray menu lists them too (lock already released).
    tray::refresh_menu(app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        // Launch-on-login: register as a macOS LaunchAgent; inject --hidden so autostart
        // launches into the tray without showing the main window.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Config path inside the per-app config dir (created on first save).
            let config_path = app
                .path()
                .app_config_dir()
                .expect("resolve app config dir")
                .join("config.json");
            let (config, load_warning) = store::load(&config_path);

            // Persist on first run so the seeded config.json exists and is hand-editable.
            if !config_path.exists() {
                if let Err(err) = store::save(&config_path, &config) {
                    eprintln!("qanary: failed to write initial config: {err}");
                }
            }

            let clients =
                clients::Clients::build(config.use_system_proxy).expect("build HTTP clients");

            // Snapshot the flags we need before moving `config` into the managed state.
            let hide_dock = config.hide_dock;
            let (status_icon, tray_filled) = config.tray_look();

            // Broadcast channel for the "probe now" signal. Capacity 1 is enough: a missed
            // value just means a task was mid-probe, which is exactly when we don't need to wake it.
            let (probe_now, _) = tokio::sync::broadcast::channel(1);

            app.manage(AppState {
                config: Mutex::new(config),
                config_path,
                clients: Mutex::new(clients),
                snapshot: Mutex::new(None),
                wan: Mutex::new(None),
                probe_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(probe::MAX_CONCURRENT)),
                probe_now,
                tasks: Mutex::new(Vec::new()),
                generation: std::sync::atomic::AtomicU64::new(0),
                round: std::sync::atomic::AtomicU64::new(0),
                sweep: std::sync::atomic::AtomicU64::new(0),
                partial_sweep: std::sync::atomic::AtomicU64::new(0),
                network_unsettled_since: Mutex::new(None),
                block_memory: probe::BlockMemory::default(),
                was_cut_off: std::sync::atomic::AtomicBool::new(false),
                wan_now: tokio::sync::Notify::new(),
                load_warning: Mutex::new(load_warning),
            });

            // macOS only: suppress the Dock icon when the user opted into tray-only mode.
            if hide_dock {
                commands::apply_dock_policy(app.handle(), true);
            }

            // Autostart launches with --hidden: keep the window hidden (tray-only start).
            if std::env::args().any(|a| a == "--hidden") {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            // Build the tray icon before emit_checking so update_icon finds the handle.
            tray::init_style(status_icon, tray_filled);
            tray::build_tray(app.handle())?;
            // ponytail: macOS only; Windows/Linux would put a menu bar inside the window, which
            // the Glass design has no room for. Revisit with the Windows port.
            #[cfg(target_os = "macos")]
            app_menu::build(app.handle())?;

            // Paint a checking snapshot (so the UI shows lists on first paint instead of
            // its loading placeholder) and spawn one Service probe task per enabled
            // Service — `respawn_tasks` does both, in the order that makes stale results impossible.
            scheduler::respawn_tasks(app.handle());
            scheduler::spawn_wan_task(app.handle());

            // Spawn the network-change watcher: fires probe_now on wifi/ethernet/VPN changes.
            netwatch::spawn_netwatch_task(app.handle());

            banners::init();

            // Release only: a dev build must not make itself the login item.
            #[cfg(all(target_os = "macos", not(debug_assertions)))]
            {
                let app = app.handle().clone();
                std::thread::spawn(move || repair_login_item(&app));
            }

            Ok(())
        })
        // Close-to-tray: intercept the close button and hide instead of quit.
        // The probe loop keeps running. Quit remains available via the tray menu.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::get_config,
            commands::refresh_now,
            commands::check_now,
            commands::check_list,
            commands::add_services,
            commands::update_service,
            commands::remove_service,
            commands::add_list,
            commands::update_list,
            commands::remove_list,
            commands::reset_config,
            commands::update_settings,
            commands::set_list_collapsed,
            commands::reorder_lists,
            commands::reorder_services,
            commands::take_new_changelog,
            commands::get_changelog,
            commands::export_config,
            commands::import_config,
            commands::take_load_warning,
            commands::restart_app,
            banners::show_banner,
            banners::banner_permission,
            banners::open_notification_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // The Dock icon was clicked, or the running app was opened again (Spotlight, Finder).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                tray::show_window(_app);
            }
        });
}

/// Point the login item at this copy when the one it names is gone (the app was moved after
/// "Launch at login" was turned on). A path that still exists is never replaced: this copy may be
/// running from a disk image or Downloads.
#[cfg(all(target_os = "macos", not(debug_assertions)))]
fn repair_login_item(app: &tauri::AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    let Ok(home) = app.path().home_dir() else {
        return;
    };
    // Where the autostart plugin writes it.
    let plist = home.join(format!(
        "Library/LaunchAgents/{}.plist",
        app.package_info().name
    ));
    if !plist.exists() {
        return; // Launch at login is off
    }
    // `raw` needs macOS 12; before that this fails and the item stays as it is.
    let read = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "ProgramArguments.0", "raw", "-o", "-"])
        .arg(&plist)
        .output();
    let Ok(read) = read else { return };
    let path = String::from_utf8_lossy(&read.stdout);
    let path = std::path::Path::new(path.trim_end_matches('\n'));
    if read.status.success() && path.is_absolute() && matches!(path.try_exists(), Ok(false)) {
        if let Err(err) = app.autolaunch().enable() {
            eprintln!("qanary: couldn't repair the login item: {err}");
        }
    }
}
