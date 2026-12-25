// Thin wrappers over the Tauri command bridge + the status event.
// Tauri maps camelCase JS arg keys to the snake_case Rust parameters automatically.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Config, ServiceDelta, ServiceDraft, Snapshot } from "./types";

export const getSnapshot = () => invoke<Snapshot | null>("get_snapshot");
export const getConfig = () => invoke<Config>("get_config");

/** Probe everything immediately; results arrive as `status-update` / `service-update` events. */
export const refreshNow = () => invoke<void>("refresh_now");

/** Re-check every service of one list now; the other lists are left alone. */
export const checkList = (listId: string) => invoke<void>("check_list", { listId });

/**
 * Re-check one service now — every endpoint of it, or just `endpointId` — leaving the rest alone.
 * It shows "checking" at once; the result arrives as an ordinary `service-update`.
 */
export const checkNow = (listId: string, serviceId: string, endpointId?: string) =>
  invoke<void>("check_now", { listId, serviceId, endpointId });

/** Add one or more services (each with endpoints) to a list. */
export const addServices = (listId: string, services: ServiceDraft[]) =>
  invoke<Config>("add_services", { listId, services });

/** Replace a service's label, endpoints and block-check override (wholesale edit). null = follow Settings. */
export const updateService = (
  listId: string,
  serviceId: string,
  label: string,
  endpoints: { host: string; port?: number }[],
  checkBlock: boolean | null,
) => invoke<Config>("update_service", { listId, serviceId, label, endpoints, checkBlock });

export const removeService = (listId: string, serviceId: string) =>
  invoke<Config>("remove_service", { listId, serviceId });

export const addList = (name: string, icon: string, critical: boolean) =>
  invoke<Config>("add_list", { name, icon, critical });

export const updateList = (listId: string, name: string, icon: string, critical: boolean) =>
  invoke<Config>("update_list", { listId, name, icon, critical });

export const removeList = (listId: string) => invoke<Config>("remove_list", { listId });

export const resetConfig = () => invoke<Config>("reset_config");

/** Write the current config to a user-picked file path. */
export const exportConfig = (path: string) =>
  invoke<void>("export_config", { path });

/** Load a config from `path`, migrate it, and replace the live config. Returns the migrated config. */
export const importConfig = (path: string) =>
  invoke<Config>("import_config", { path });

export const setListCollapsed = (listId: string, collapsed: boolean) =>
  invoke<Config>("set_list_collapsed", { listId, collapsed });

/** Startup warning when config.json was unusable and moved aside. Returned once, then null. */
export const takeLoadWarning = () => invoke<string | null>("take_load_warning");

/** Reorder top-level lists by id. Save-only — no re-probe. */
export const reorderLists = (orderedIds: string[]) =>
  invoke<Config>("reorder_lists", { orderedIds });

/** Reorder services within a list by id. Save-only — no re-probe. */
export const reorderServices = (listId: string, orderedIds: string[]) =>
  invoke<Config>("reorder_services", { listId, orderedIds });

/** The Settings form's Save as one write; omitted fields stay unchanged. */
export type SettingsPatch = Partial<
  Pick<
    Config,
    | "critical_interval_secs"
    | "noncritical_interval_secs"
    | "timeout_ms"
    | "ip_providers"
    | "down_notify"
    | "down_sound"
    | "up_notify"
    | "up_sound"
    | "blocked_notify"
    | "blocked_sound"
    | "country_notify"
    | "country_sound"
    | "notify_volume"
    | "hide_dock"
    | "status_icon"
    | "tray_filled"
    | "tray_shape"
    | "auto_update"
    | "check_blocks"
    | "use_system_proxy"
    | "site_icons"
  >
>;

export const updateSettings = (patch: SettingsPatch) =>
  invoke<Config>("update_settings", { patch });

/**
 * Whether macOS shows Qanary's banners. The notification plugin can't tell: it always answers
 * "granted" on desktop. "unknown" = another system, or not started from an app bundle.
 */
export type BannerPermission = "allowed" | "blocked" | "not_asked" | "unknown";
export const bannerPermission = () => invoke<BannerPermission>("banner_permission");

/** Show a banner. Rejects when the system refuses it. */
export const showBanner = (banner: { title: string; body: string }) =>
  invoke<void>("show_banner", banner);

/** Open Qanary's page in the macOS notification settings. */
export const openNotificationSettings = () => invoke<void>("open_notification_settings");

/** Quit and start again (after an update). Never resolves on success; rejects with a message. */
export const restartApp = () => invoke<void>("restart_app");

/** A single version's release notes. */
export interface ChangelogEntry {
  version: string;
  body: string;
  /** True for the trailing "your previous version" anchor card (only from takeNewChangelog). */
  isPrevious?: boolean;
}

/**
 * On startup: returns all CHANGELOG entries released since the user last saw notes
 * (newest-first). Empty array when already up-to-date or on a fresh install (quiet).
 * Records running version as last-seen so it fires only once per version.
 */
export const takeNewChangelog = () =>
  invoke<ChangelogEntry[]>("take_new_changelog");

/**
 * Returns all CHANGELOG entries (newest-first) for the manual "What's new"
 * button in Settings. Does not touch last_changelog_version.
 */
export const getChangelog = () =>
  invoke<ChangelogEntry[]>("get_changelog");

/** Subscribe to live snapshot pushes. Returns a promise of the unlisten fn. */
export const onStatusUpdate = (cb: (s: Snapshot) => void): Promise<UnlistenFn> =>
  listen<Snapshot>("status-update", (event) => cb(event.payload));

/** What the native app menu asks for (`app_menu.rs`). */
export type MenuAction = "settings" | "add-list" | "edit-order" | "history";

/** Subscribe to native app-menu clicks. Returns a promise of the unlisten fn. */
export const onMenuAction = (cb: (a: MenuAction) => void): Promise<UnlistenFn> =>
  listen<MenuAction>("menu-action", (event) => cb(event.payload));

/** Subscribe to per-Service Status deltas. Returns a promise of the unlisten fn. */
export const onServiceUpdate = (cb: (d: ServiceDelta) => void): Promise<UnlistenFn> =>
  listen<ServiceDelta>("service-update", (event) => cb(event.payload));
