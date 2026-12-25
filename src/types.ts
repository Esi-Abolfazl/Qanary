// Mirror of the Rust types in `src-tauri/src/models.rs`. Keep the two in sync.
// serde serialises the enums in lowercase, so these are lowercase string unions.

export type ServiceState = "up" | "reachable" | "blocked" | "down" | "checking";
export type Severity = "green" | "yellow" | "red";

// ----- Runtime snapshot (read-only, pushed from the backend) -----

export interface EndpointStatus {
  id: string;
  host: string;
  port: number;
  state: ServiceState;
  latency_ms: number | null;
  /** Why it fails, when the probe could tell. */
  reason: FailReason | null;
  /** When it was measured, ms since epoch. null = never. */
  checked_at: number | null;
  /** Why it reads "blocked" though the server answered: a CDN's block page (ADR-0051). */
  cause?: BlockCause;
}

/** The step that failed: name lookup, TCP connect (3), HTTPS, or the system proxy. */
export type FailReason = "dns" | "refused" | "timeout" | "unreachable" | "tls" | "proxy";

/** A server that answered but refused us on purpose (usually the user's VPN/proxy IP). */
export type BlockCause = "cloudflare" | "akamai";

export interface ServiceStatus {
  id: string;
  label: string;
  /** Worst-wins state across all endpoints. Drives the service dot color. */
  state: ServiceState;
  endpoints: EndpointStatus[];
}

export interface ListStatus {
  id: string;
  name: string;
  icon: string;
  services: ServiceStatus[];
  all_down: boolean;
  collapsed: boolean;
  critical: boolean;
}

export interface WanInfo {
  ip: string;
  country_code: string;
  country_name: string;
  flag_emoji: string;
  /** ms since epoch. */
  checked_at: number;
  /** The IP provider that answered, as configured. Two providers can see two different exits. */
  provider: string;
}

export interface Snapshot {
  lists: ListStatus[];
  overall: Severity;
  wan: WanInfo | null;
  /** True when no Endpoint on the internet is reachable — see `probe::is_cut_off` in the backend. */
  cut_off: boolean;
  /**
   * True when no Endpoint is still `checking` — see `probe::is_settled` in the backend. An
   * unsettled Snapshot carries placeholder rollups (`emit_checking` publishes `all_down: false`
   * before any probe runs), so it is displayed but never diffed for Transitions (ADR-0029).
   */
  settled: boolean;
  /** A system proxy is on and the checks go through it. */
  via_proxy: boolean;
}

/**
 * A per-Service Status delta pushed on `service-update`: one Service's new status plus its
 * List's recomputed `all_down` and the new overall Severity. Merged into the local Snapshot.
 * Mirrors `ServiceDelta` in `src-tauri/src/models.rs`.
 */
export interface ServiceDelta {
  list_id: string;
  service: ServiceStatus;
  list_all_down: boolean;
  overall: Severity;
  cut_off: boolean;
  settled: boolean;
}

// ----- Persisted config (returned by mutation commands) -----

export interface Endpoint {
  id: string;
  host: string;
  port: number;
}

export interface Service {
  id: string;
  label: string;
  enabled: boolean;
  endpoints: Endpoint[];
  /** Override of the global CDN block check (`Config.check_blocks`, ADR-0051). Absent or null = follow it. */
  check_block?: boolean | null;
}

export interface ServiceList {
  id: string;
  name: string;
  icon: string;
  services: Service[];
  collapsed: boolean;
  critical: boolean;
}

/** The picture that carries the status: concentric rings or a heartbeat. The in-app orb and the
 *  menu-bar icon both draw it (ADR-0044). */
export type StatusIcon = "rings" | "pulse";

/** Which picture the menu-bar icon draws: the app's status icon (`same`), or its own (ADR-0044). */
export type TrayShape = "same" | StatusIcon;

export interface Config {
  schema_version: number;
  lists: ServiceList[];
  critical_interval_secs: number;
  noncritical_interval_secs: number;
  timeout_ms: number;
  ip_providers: string[];
  down_notify: boolean;
  down_sound: boolean;
  up_notify: boolean;
  up_sound: boolean;
  /** Notify when a critical list goes fully blocked (whole-list TLS interception). */
  blocked_notify: boolean;
  /** Sound on a fully-blocked alert (reuses the down sound asset). */
  blocked_sound: boolean;
  /** Notify when the exit country changes (a VPN dropped or connected). */
  country_notify: boolean;
  country_sound: boolean;
  /**
   * One level for every alert sound, percent 0..100 in steps of 1. 0 = muted.
   * Independent of the four `*_sound` flags, see `alerts.ts::soundAudible` (ADR-0028).
   */
  notify_volume: number;
  hide_dock: boolean;
  /** Experimental: read a CDN's block page for every service that doesn't override it (ADR-0051). */
  check_blocks: boolean;
  /** Follow the system proxy for HTTPS checks and the IP lookup. */
  use_system_proxy: boolean;
  /** Load service icons from Google, which then sees the monitored host names. */
  site_icons: boolean;
  /** The orb's and the menu-bar icon's picture. In the config because the backend draws the tray. */
  status_icon: StatusIcon;
  /** Menu bar only: the icon cut out of a filled rounded square instead of drawn bare. */
  tray_filled: boolean;
  /** Menu bar only: follow the status icon, or draw its own picture whatever the orb shows. */
  tray_shape: TrayShape;
  /** Install a found update in the background; it runs from the next launch. */
  auto_update: boolean;
  last_changelog_version: string | null;
}

// ----- Input types for add/edit commands -----

export interface EndpointDraft {
  host: string;
  port?: number;
}

export interface ServiceDraft {
  label: string;
  endpoints: EndpointDraft[];
  check_block?: boolean | null;
}
