//! The probe engine: decide whether each endpoint is Up / Blocked / Down, roll up to per-service
//! and per-list status, then compute overall severity.
//!
//! Strategy (light but censorship-aware):
//!  1. **DNS + TCP connect** to `host:port` with a timeout. If it fails (DNS error, refused,
//!     timeout) the endpoint has no route → `Down`.
//!  2. If TCP succeeds, send a tiny **HTTPS HEAD** request. If the server answers *anything* the
//!     endpoint is `Up`. If the TLS/HTTP layer errors even though TCP connected, that's the classic
//!     fingerprint of interception → `Blocked`. Only on port 443: another port may well not speak
//!     HTTPS (mail, SSH, plain HTTP), so there it reads `Reachable`.
//!
//! A home-network address (`is_private_address`) stops after step 1: nothing filters the path to it,
//! and few home devices have a certificate this Mac trusts. An open port there is `Up` (ADR-0056).
//!
//! When the system proxy takes the URL (port 443, no wildcard), there is no step 1: a direct
//! connect says nothing about the proxy's route. An answer is `Up` and any failure is `Down`, never
//! `Blocked`, because the proxy hides where it failed.
//!
//! HEAD pulls almost no bytes, and we cap concurrency, so a full cycle is cheap on bandwidth.
//!
//! Known limitation: a block page that returns HTTP 200 over a *valid* cert can't be told apart
//! from the real site by this method; it will read as `Up`.
//!
//! One exception, opt-in (`Config::checks_block`, experimental): a CDN's own block page
//! (Cloudflare's "Sorry, you have been blocked", Akamai's "Access Denied", both HTTP 403) — what a
//! VPN's IP often gets. When such a HEAD answers 403 from `server: cloudflare` or `AkamaiGHost`,
//! one small GET reads the page, and a match reads as `Blocked` with a `cause`. That is asked once
//! per host and IP: the answer, blocked or clear, is remembered (`BlockMemory`) until the IP or the
//! network changes or the internet drops (ADR-0051).

use crate::clients::{connecting_to, Clients};
use crate::models::{
    now_ms, worst_state, BlockCause, Config, EndpointStatus, FailReason, ListStatus, Service,
    ServiceState, ServiceStatus, Severity, Snapshot,
};
use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use uuid::Uuid;

/// Max simultaneous probes. Bounds endpoint-level concurrency even with many-endpoint services.
pub const MAX_CONCURRENT: usize = 8;

/// Pure classifier for an endpoint that got as far as HTTPS: TCP connected, or the system proxy
/// took the request.
///
/// * HTTP answer                 → `Up`
/// * none, through the proxy     → `Down` (the proxy hides whether it was blocked)
/// * none on port 443            → `Blocked`
/// * none on any other port      → `Reachable` (it may not speak HTTPS at all)
pub fn classify(proxied: bool, port: u16, http_ok: bool) -> ServiceState {
    match (http_ok, proxied, port) {
        (true, _, _) => ServiceState::Up,
        (false, true, _) => ServiceState::Down,
        (false, false, 443) => ServiceState::Blocked,
        (false, false, _) => ServiceState::Reachable,
    }
}

/// The user wrote a home-network address (10.x, 172.16-31.x, 192.168.x). Only the stored text counts,
/// never what a name resolves to: DNS filtering answers a blocked name with a 10.x address.
fn is_private_address(host: &str) -> bool {
    host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_private())
}

/// How much of a block page to read: Cloudflare's says it in the first couple of KB.
const BLOCK_PAGE_BYTES: usize = 16 * 1024;

/// What was found for a host behind a CDN, for the current IP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Known {
    /// Its 403 is a CDN block page.
    Blocked(BlockCause),
    /// Its 403 was read and is not a block page.
    Clear,
}

#[derive(Default)]
struct MemoryInner {
    /// Bumped by every `clear`: a probe that started before it must not write its (old-network)
    /// answer into the new one.
    epoch: u64,
    found: HashMap<String, Known>,
}

/// What was found, by `host:port`, for the current IP. In memory only: a restart starts empty.
/// Cloned cheaply (shared inside).
#[derive(Clone, Default)]
pub struct BlockMemory(Arc<Mutex<MemoryInner>>);

impl BlockMemory {
    fn key(host: &str, port: u16) -> String {
        format!("{host}:{port}")
    }
    /// The memory's generation. A probe takes it before it touches the network and hands it back
    /// when it writes, so an answer from before a `clear` is dropped.
    pub fn epoch(&self) -> u64 {
        self.0.lock().unwrap().epoch
    }
    pub fn get(&self, host: &str, port: u16) -> Option<Known> {
        self.0
            .lock()
            .unwrap()
            .found
            .get(&Self::key(host, port))
            .copied()
    }
    /// Remember an answer, unless the memory was cleared since `epoch`.
    pub fn remember(&self, host: &str, port: u16, known: Known, epoch: u64) {
        let mut m = self.0.lock().unwrap();
        if m.epoch == epoch {
            m.found.insert(Self::key(host, port), known);
        }
    }
    /// Forget a host, unless the memory was cleared since `epoch`.
    pub fn forget(&self, host: &str, port: u16, epoch: u64) {
        let mut m = self.0.lock().unwrap();
        if m.epoch == epoch {
            m.found.remove(&Self::key(host, port));
        }
    }
    /// The IP or the network changed, or the internet dropped: read again on the next probe.
    pub fn clear(&self) {
        let mut m = self.0.lock().unwrap();
        m.epoch += 1;
        m.found.clear();
    }
}

/// What to do about a service's block page check, for one probe.
#[derive(Clone)]
pub struct BlockCheck {
    pub memory: BlockMemory,
}

/// What one probe makes of an answer.
#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// Not a block (or already read and clear): no request.
    Up,
    /// Already known to block this IP: no request.
    Blocked(BlockCause),
    /// A 403 from a CDN not read yet for this IP: read the page.
    Read,
}

/// `cdn` is the CDN that sent a 403 (`None` for any other answer); `remembered` is what was found
/// for this host already.
pub fn verdict(cdn: Option<BlockCause>, remembered: Option<Known>) -> Verdict {
    match (cdn, remembered) {
        (None, _) => Verdict::Up,
        (Some(c), Some(Known::Blocked(k))) if c == k => Verdict::Blocked(c),
        (Some(_), Some(Known::Clear)) => Verdict::Up,
        (Some(_), _) => Verdict::Read,
    }
}

/// Record whether a **settled** snapshot is cut off; `was_cut_off` is the last settled one's.
/// Clears the memory the moment the app becomes cut off (the internet dropped), so a later
/// reconnect reads again. True when the internet is back.
pub fn note_cut_off(
    was_cut_off: &std::sync::atomic::AtomicBool,
    memory: &BlockMemory,
    cut_off: bool,
) -> bool {
    let was = was_cut_off.swap(cut_off, std::sync::atomic::Ordering::SeqCst);
    if cut_off && !was {
        memory.clear();
    }
    was && !cut_off
}

/// Which CDN, if any, answers with this `server` header. Only these can send a block page we know.
fn cdn_of(server: Option<&str>) -> Option<BlockCause> {
    let server = server?.to_ascii_lowercase();
    if server == "cloudflare" {
        Some(BlockCause::Cloudflare)
    } else if server.contains("akamai") {
        Some(BlockCause::Akamai)
    } else {
        None
    }
}

/// The CDN whose "you are blocked" page this is: HTTP 403 from that CDN, whose body says so in the
/// CDN's own error page (Cloudflare: "you have been blocked" or "Access denied" on a page with its
/// Ray ID; Akamai: "Access Denied" with its encoded "Reference #"). The page marker matters: every
/// response through Cloudflare carries `server: cloudflare`, so an origin's own "Access denied"
/// 403 must not count. A challenge ("Checking your browser"), a plain 403 and any 5xx are not blocks.
pub fn block_cause(status: u16, server: Option<&str>, body: &str) -> Option<BlockCause> {
    if status != 403 {
        return None;
    }
    let body = body.to_ascii_lowercase();
    let has = |s: &str| body.contains(s);
    match cdn_of(server)? {
        BlockCause::Cloudflare => ((has("you have been blocked") || has("access denied"))
            && (has("cloudflare ray id") || has("cf-error-details")))
        .then_some(BlockCause::Cloudflare),
        BlockCause::Akamai => (has("access denied")
            && (has("reference&#32;&#35;") || has("reference #") || has("errors.edgesuite.net")))
        .then_some(BlockCause::Akamai),
    }
}

/// Fetch the start of the page the HEAD just got a 403 for, and see if it is a CDN's block page.
/// `Ok(None)`: read, not a block page. `Err`: nothing was read (no answer, or the body broke off
/// before the first byte), so there is no answer worth remembering.
async fn block_page_cause(client: &reqwest::Client, url: &str) -> Result<Option<BlockCause>, ()> {
    let mut resp = client.get(url).send().await.map_err(|_| ())?;
    let server = resp
        .headers()
        .get("server")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let status = resp.status().as_u16();
    let mut body = Vec::new();
    while body.len() < BLOCK_PAGE_BYTES {
        match resp.chunk().await {
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            Ok(None) => break,
            Err(_) if body.is_empty() => return Err(()),
            Err(_) => break,
        }
    }
    Ok(block_cause(
        status,
        server.as_deref(),
        &String::from_utf8_lossy(&body),
    ))
}

/// Resolve a stored host for probing.
///
/// Wildcard endpoints (`*.host.com`) can't be probed literally — DNS wildcards resolve
/// any concrete label, so we synthesise one fresh per probe round using the first 8 hex
/// chars of a UUID.  A plain host is returned unchanged.
///
/// Examples:
///   `"api.host.com"` → `"api.host.com"`
///   `"*.host.com"`   → `"3f9a1b2c.host.com"`  (random each call)
fn probe_host(stored: &str) -> String {
    if let Some(base) = stored.strip_prefix("*.") {
        // First 8 chars of a UUID v4 simple (no hyphens) → a random hex label.
        // Starts with a hex digit (0–f), which satisfies RFC 1123 (leading digit is fine).
        let label = &Uuid::new_v4().simple().to_string()[..8];
        format!("{label}.{base}")
    } else {
        stored.to_string()
    }
}

/// Head start each address gets before the next one is tried beside it (as browsers do).
const CONNECT_STAGGER: Duration = Duration::from_millis(250);

/// Resolve `host` and connect to the first of its addresses that answers, all within `timeout`.
async fn connect(host: &str, port: u16, timeout: Duration) -> Result<SocketAddr, FailReason> {
    let mut resolved = false;
    let attempt = async {
        let addrs = tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| FailReason::Dns)?;
        resolved = true;
        race_connect(alternate_families(addrs.collect())).await
    };
    let outcome = tokio::time::timeout(timeout, attempt).await;
    match outcome {
        Ok(result) => result,
        Err(_) if resolved => Err(FailReason::Timeout),
        Err(_) => Err(FailReason::Dns),
    }
}

/// Reorder so IPv6 and IPv4 take turns, keeping the resolver's first choice first: when a whole
/// family is dead, only one of its addresses stands before a working one.
fn alternate_families(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let v6_first = addrs.first().is_some_and(|a| a.is_ipv6());
    let (first, second): (Vec<_>, Vec<_>) =
        addrs.into_iter().partition(|a| a.is_ipv6() == v6_first);
    let mut second = second.into_iter();
    let mut out = Vec::new();
    for addr in first {
        out.push(addr);
        out.extend(second.next());
    }
    out.extend(second);
    out
}

/// Connect to the addresses in order, each `CONNECT_STAGGER` after the last or as soon as one
/// fails. The first to connect wins; dropping the set cancels the rest.
async fn race_connect(addrs: Vec<SocketAddr>) -> Result<SocketAddr, FailReason> {
    let mut waiting = addrs.into_iter();
    let mut racing = JoinSet::new();
    let mut reason = None;
    loop {
        if let Some(addr) = waiting.next() {
            racing.spawn(async move { TcpStream::connect(addr).await.map(|_| addr) });
        } else if racing.is_empty() {
            return Err(reason.unwrap_or(FailReason::Dns)); // no address at all: DNS gave nothing
        }
        tokio::select! {
            Some(done) = racing.join_next() => match done {
                Ok(Ok(addr)) => return Ok(addr),
                Ok(Err(err)) => {
                    // "No route" is often just the unused family; any other answer says more.
                    if matches!(reason, None | Some(FailReason::Unreachable)) {
                        reason = Some(connect_reason(err.kind()));
                    }
                }
                Err(_) => {}
            },
            _ = tokio::time::sleep(CONNECT_STAGGER), if waiting.len() > 0 => {}
        }
    }
}

fn connect_reason(kind: ErrorKind) -> FailReason {
    match kind {
        ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset => FailReason::Refused,
        ErrorKind::TimedOut => FailReason::Timeout,
        _ => FailReason::Unreachable,
    }
}

/// What one probe of one endpoint found.
#[derive(Clone, Copy)]
struct Reading {
    state: ServiceState,
    latency_ms: Option<u64>,
    cause: Option<BlockCause>,
    reason: Option<FailReason>,
}

impl Reading {
    fn new(state: ServiceState, latency_ms: Option<u64>) -> Self {
        Reading {
            state,
            latency_ms,
            cause: None,
            reason: None,
        }
    }
}

/// Probe one endpoint.
async fn probe_endpoint(
    clients: &Clients,
    host: &str,
    port: u16,
    timeout_ms: u64,
    block: Option<&BlockCheck>,
) -> Reading {
    // Taken before any network I/O: an answer that outlives a network change is not remembered.
    let epoch = block.map(|b| b.memory.epoch());
    // For wildcard endpoints (`*.host.com`), synthesise a random concrete subdomain.
    // This ensures we probe a name wildcard DNS actually resolves rather than the bare
    // apex, which often has no server.  Display always shows the stored literal (set by
    // the caller via EndpointStatus.host) — this swap is invisible to the UI.
    let is_wildcard = host.starts_with("*.");
    let target = probe_host(host);
    let url = if port == 443 {
        format!("https://{target}/")
    } else {
        format!("https://{target}:{port}/")
    };
    let proxied = if port == 443 && !is_wildcard {
        clients.proxied(&url)
    } else {
        None
    };

    // 1. DNS + TCP connect. Start the latency clock here so it covers the full reachability
    //    cost (DNS + TCP + TLS + HTTP), not just the SYN/ACK.
    let started = Instant::now();
    let connected = if proxied.is_some() {
        None
    } else {
        match connect(&target, port, Duration::from_millis(timeout_ms)).await {
            Ok(addr) => Some(addr),
            Err(reason) => {
                return Reading {
                    reason: Some(reason),
                    ..Reading::new(ServiceState::Down, None)
                }
            }
        }
    };
    // TCP-connect-only time, used as the fallback latency for Blocked endpoints
    // (where the HTTPS layer never answers, so a full-path number is meaningless).
    let tcp_ms = started.elapsed().as_millis() as u64;

    // Wildcard endpoints stop at TCP: the synthesised subdomain almost never matches the
    // zone's TLS cert, so an HTTPS probe would falsely read as Blocked. TCP reaching the
    // zone is the honest signal here → Reachable (blue). No latency (HTTPS path not run).
    if is_wildcard {
        return Reading::new(ServiceState::Reachable, None);
    }

    // A home device: the open port is the answer (ADR-0056). Not through the proxy, which made no
    // TCP connection to it.
    if connected.is_some() && is_private_address(host) {
        return Reading::new(ServiceState::Up, Some(tcp_ms));
    }

    // 2. Does the HTTPS layer answer? Any response (even 4xx/5xx) counts as Up.
    let client = proxied.unwrap_or(&clients.direct);
    let head = connecting_to(connected, client.head(&url).send()).await;
    // Taken here, not after the block check: a block-page GET must not inflate the HEAD's latency.
    let head_ms = started.elapsed().as_millis() as u64;
    // Opt-in: a 403 from a known CDN may be its block page (the server answered, but refused us).
    let walled = match block {
        None => None,
        Some(b) => {
            let cdn = match &head {
                Ok(r) if r.status().as_u16() == 403 => {
                    cdn_of(r.headers().get("server").and_then(|v| v.to_str().ok()))
                }
                _ => None,
            };
            match verdict(cdn, b.memory.get(host, port)) {
                Verdict::Blocked(c) => Some(c),
                Verdict::Read => {
                    let read = connecting_to(connected, block_page_cause(client, &url)).await;
                    eprintln!("blockcheck: read {host}:{port} -> {read:?}"); // observable for manual tests
                    match read {
                        Ok(found) => {
                            b.memory.remember(
                                host,
                                port,
                                found.map_or(Known::Clear, Known::Blocked),
                                epoch.unwrap_or(0),
                            );
                            found
                        }
                        // Not read (timeout, dropped route): remember nothing, so the next probe
                        // tries again instead of calling the site clear until the IP changes.
                        Err(()) => None,
                    }
                }
                Verdict::Up => {
                    if cdn.is_none() {
                        b.memory.forget(host, port, epoch.unwrap_or(0)); // the block lifted
                    }
                    None
                }
            }
        }
    };
    if walled.is_some() {
        // The server answered, so the latency is a real one.
        return Reading {
            cause: walled,
            ..Reading::new(ServiceState::Blocked, Some(head_ms))
        };
    }

    let state = classify(proxied.is_some(), port, head.is_ok());
    match (state, head) {
        // Full-path latency through the completed HEAD (TLS handshake included).
        (_, Ok(_)) => Reading::new(state, Some(head_ms)),
        (ServiceState::Down, Err(_)) => Reading {
            reason: Some(FailReason::Proxy),
            ..Reading::new(state, None)
        },
        // The HEAD failed, so its elapsed is noise: fall back to the TCP-only time.
        (ServiceState::Blocked, Err(err)) => {
            let reason = if err.is_timeout() {
                FailReason::Timeout
            } else {
                FailReason::Tls
            };
            Reading {
                reason: Some(reason),
                ..Reading::new(state, Some(tcp_ms))
            }
        }
        (_, Err(_)) => Reading::new(state, None),
    }
}

/// True when the user can't reach **anything** — endpoint-granular across every List/Service:
/// no Endpoint anywhere is `Up`, none is `Checking` (still settling), and at least one is
/// `Blocked`/`Down`. A single live Endpoint disqualifies it, even if its Service dot rolled up
/// to `Blocked` (see `ServiceState::rank`) — this predicate looks past the dot to the raw
/// Endpoint states so a partial outage never misreports as total cut-off. Home-network addresses
/// say nothing about the internet, so they are left out (ADR-0056). Empty → false.
pub fn is_cut_off(lists: &[ListStatus]) -> bool {
    nothing_answers(lists.iter().flat_map(|l| l.services.iter()))
}

/// The endpoint proves that the internet is there. A CDN's block page does too: it is a full HTTPS
/// answer, though the site itself refuses us. It still fails its list (ADR-0051). A home device does
/// not: it answers with the internet gone (ADR-0056).
pub fn answers(e: &EndpointStatus) -> bool {
    (e.state == ServiceState::Up && !is_private_address(&e.host)) || e.cause.is_some()
}

/// The cut-off rule for any set of services. A home device counts only while it is `Checking`, so
/// that an unfinished round never reads as cut off.
pub fn nothing_answers<'a>(services: impl IntoIterator<Item = &'a ServiceStatus>) -> bool {
    crate::models::disconnected(
        services
            .into_iter()
            .flat_map(|s| s.endpoints.iter())
            .filter(|e| e.state == ServiceState::Checking || !is_private_address(&e.host))
            .map(|e| {
                if answers(e) {
                    ServiceState::Up
                } else {
                    e.state
                }
            }),
    )
}

/// True when no Endpoint anywhere is still `Checking` — every probe of the round has landed.
///
/// This is what separates a *measurement* from a *placeholder*. `emit_checking` (ADR-0005)
/// publishes `all_down: false` and `cut_off: false` for every List before a single probe runs,
/// purely so the UI can paint the checking dots. Those values are "not measured yet", not
/// "everything recovered" — so the frontend diffs Transitions only between settled Snapshots
/// (ADR-0029). Without this flag every Refresh, mutation and network-change round fabricated a
/// full recovery alert.
pub fn is_settled(lists: &[ListStatus]) -> bool {
    !lists
        .iter()
        .flat_map(|l| l.services.iter())
        .flat_map(|s| s.endpoints.iter())
        .any(|e| e.state == ServiceState::Checking)
}

/// Critical list fully down → Red; non-critical list fully down → Yellow; else Green.
/// Cut-off (total no-access, see `is_cut_off`) overrides straight to Red — `Blocked` vs `Down`
/// is meaningless once nothing at all is reachable.
pub fn overall_severity(lists: &[ListStatus]) -> Severity {
    if is_cut_off(lists) || lists.iter().any(|l| l.all_down && l.critical) {
        Severity::Red
    } else if lists.iter().any(|l| l.all_down) {
        Severity::Yellow
    } else {
        Severity::Green
    }
}

/// Build a synthetic snapshot with every endpoint in `Checking` state.
/// Pure (no I/O). Used to give instant visual feedback before a background probe resolves.
pub fn checking_lists(config: &Config) -> Vec<ListStatus> {
    config
        .lists
        .iter()
        .map(|list| {
            let services: Vec<ServiceStatus> = list
                .services
                .iter()
                .filter(|s| s.enabled)
                .map(|s| {
                    let endpoints: Vec<EndpointStatus> = s
                        .endpoints
                        .iter()
                        .map(|ep| EndpointStatus {
                            id: ep.id.clone(),
                            host: ep.host.clone(),
                            port: ep.port,
                            state: ServiceState::Checking,
                            latency_ms: None,
                            cause: None,
                            reason: None,
                            checked_at: None,
                        })
                        .collect();
                    ServiceStatus {
                        id: s.id.clone(),
                        label: s.label.clone(),
                        state: ServiceState::Checking,
                        endpoints,
                    }
                })
                .collect();
            ListStatus {
                id: list.id.clone(),
                name: list.name.clone(),
                icon: list.icon.clone(),
                all_down: false,
                services,
                collapsed: list.collapsed,
                critical: list.critical,
            }
        })
        .collect()
}

/// Make the live snapshot's presentation match the config — list and service order, plus each
/// list's `collapsed`/`name`/`icon`/`critical` — without touching any probe status. The backend
/// owns layout in the snapshot too, so a later full `status-update` can't revert a reorder or a
/// collapse the frontend only painted locally (audit A05).
pub fn sync_layout(snap: &mut Snapshot, cfg: &Config) {
    snap.lists.sort_by_key(|l| {
        cfg.lists
            .iter()
            .position(|c| c.id == l.id)
            .unwrap_or(usize::MAX)
    });
    for list in snap.lists.iter_mut() {
        let Some(c) = cfg.lists.iter().find(|c| c.id == list.id) else {
            continue;
        };
        list.name = c.name.clone();
        list.icon = c.icon.clone();
        list.collapsed = c.collapsed;
        list.critical = c.critical;
        list.services.sort_by_key(|s| {
            c.services
                .iter()
                .position(|x| x.id == s.id)
                .unwrap_or(usize::MAX)
        });
    }
}

/// Probe one Service: fan its endpoints out under the shared semaphore, then roll up
/// worst-wins into a `ServiceStatus`. The caller is responsible for skipping disabled
/// services — this always probes whatever it's handed.
pub async fn probe_service(
    svc: &Service,
    clients: &Clients,
    sem: &Arc<Semaphore>,
    timeout_ms: u64,
    check_block: bool,
    memory: &BlockMemory,
) -> ServiceStatus {
    let block = check_block.then(|| BlockCheck {
        memory: memory.clone(),
    });
    let ep_statuses = probe_service_endpoints(
        svc.id.as_str(),
        &svc.endpoints,
        clients,
        sem,
        timeout_ms,
        block,
    )
    .await;
    let svc_state = worst_state(&ep_statuses.iter().map(|e| e.state).collect::<Vec<_>>());
    ServiceStatus {
        id: svc.id.clone(),
        label: svc.label.clone(),
        state: svc_state,
        endpoints: ep_statuses,
    }
}

/// Probe all endpoints of one service concurrently under the shared semaphore.
async fn probe_service_endpoints(
    _svc_id: &str,
    endpoints: &[crate::models::Endpoint],
    clients: &Clients,
    semaphore: &Arc<Semaphore>,
    timeout_ms: u64,
    block: Option<BlockCheck>,
) -> Vec<EndpointStatus> {
    let mut set: JoinSet<(usize, Reading)> = JoinSet::new();

    for (idx, ep) in endpoints.iter().enumerate() {
        let permit = Arc::clone(semaphore);
        let clients = clients.clone();
        let host = ep.host.clone();
        let port = ep.port;
        let block = block.clone();
        set.spawn(async move {
            let _guard = permit.acquire().await.expect("semaphore open");
            (
                idx,
                probe_endpoint(&clients, &host, port, timeout_ms, block.as_ref()).await,
            )
        });
    }

    let mut collected: Vec<Option<Reading>> = vec![None; endpoints.len()];
    while let Some(joined) = set.join_next().await {
        if let Ok((idx, reading)) = joined {
            collected[idx] = Some(reading);
        }
    }

    endpoints
        .iter()
        .enumerate()
        .map(|(idx, ep)| {
            let read = collected[idx];
            let Reading {
                state,
                latency_ms,
                cause,
                reason,
            } = read.unwrap_or(Reading::new(ServiceState::Checking, None));
            EndpointStatus {
                id: ep.id.clone(),
                host: ep.host.clone(),
                port: ep.port,
                state,
                latency_ms,
                cause,
                reason,
                checked_at: read.map(|_| now_ms()),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Config, Endpoint, Service, ServiceList};

    fn ep_status(state: ServiceState) -> EndpointStatus {
        EndpointStatus {
            id: "e".into(),
            host: "h".into(),
            port: 443,
            state,
            latency_ms: None,
            cause: None,
            reason: None,
            checked_at: None,
        }
    }

    fn svc_status(states: &[ServiceState]) -> ServiceStatus {
        let endpoints: Vec<_> = states.iter().copied().map(ep_status).collect();
        let state = worst_state(states);
        ServiceStatus {
            id: "s".into(),
            label: "s".into(),
            state,
            endpoints,
        }
    }

    fn list_status(svc_states: &[&[ServiceState]]) -> ListStatus {
        list_status_ex(svc_states, false)
    }

    fn list_status_ex(svc_states: &[&[ServiceState]], critical: bool) -> ListStatus {
        let services: Vec<_> = svc_states.iter().map(|s| svc_status(s)).collect();
        let all_down = crate::models::list_all_down(&services);
        ListStatus {
            id: "l".into(),
            name: "l".into(),
            icon: "".into(),
            all_down,
            services,
            collapsed: false,
            critical,
        }
    }

    #[test]
    fn classify_matrix() {
        assert_eq!(classify(false, 443, true), ServiceState::Up);
        assert_eq!(classify(false, 443, false), ServiceState::Blocked);
        assert_eq!(classify(false, 465, true), ServiceState::Up);
        assert_eq!(
            classify(false, 465, false),
            ServiceState::Reachable,
            "mail doesn't speak HTTPS"
        );
        assert_eq!(classify(true, 443, true), ServiceState::Up);
        assert_eq!(
            classify(true, 443, false),
            ServiceState::Down,
            "a proxy hides a block"
        );
    }

    /// A CDN's block page is a 403 from that CDN that says so; a challenge, a plain 403, a 5xx error
    /// page or another server's 403 is not.
    #[test]
    fn cdn_block_pages_are_recognised() {
        let cf =
            "<title>Attention Required! | Cloudflare</title><h2>Sorry, you have been blocked</h2>\
                  <span>Cloudflare Ray ID: <strong>0000000000000000</strong></span>";
        let cf_1020 = r#"<div id="cf-error-details"><h1>Access denied</h1> Error code 1020</div>"#;
        let akamai = "<H1>Access Denied</H1> You don't have permission to access this server. Reference&#32;&#35;18.2";
        assert_eq!(
            block_cause(403, Some("cloudflare"), cf),
            Some(BlockCause::Cloudflare)
        );
        assert_eq!(
            block_cause(403, Some("Cloudflare"), cf_1020),
            Some(BlockCause::Cloudflare)
        );
        assert_eq!(
            block_cause(403, Some("AkamaiGHost"), akamai),
            Some(BlockCause::Akamai)
        );
        assert_eq!(
            block_cause(403, Some("AkamaiGHost"), &akamai.to_uppercase()),
            Some(BlockCause::Akamai),
            "wording is matched without case"
        );
        // Every response through Cloudflare says `server: cloudflare`: the origin's own 403 page
        // (no Cloudflare error page around it) is not a block of our IP.
        assert_eq!(
            block_cause(
                403,
                Some("cloudflare"),
                "<h1>Access denied</h1> Sign in first."
            ),
            None
        );
        assert_eq!(
            block_cause(
                403,
                Some("AkamaiGHost"),
                "<h1>Access Denied</h1> No Reference here"
            ),
            None
        );
        assert_eq!(
            block_cause(
                403,
                Some("cloudflare"),
                "Just a moment... Checking your browser"
            ),
            None
        );
        assert_eq!(block_cause(403, Some("AkamaiGHost"), "Forbidden"), None);
        assert_eq!(block_cause(403, Some("cloudflare"), "Forbidden"), None);
        assert_eq!(
            block_cause(520, Some("cloudflare"), cf),
            None,
            "only a 403 is a block"
        );
        assert_eq!(
            block_cause(403, Some("nginx"), cf),
            None,
            "not from a known CDN"
        );
        assert_eq!(
            block_cause(403, Some("cloudflare"), akamai),
            None,
            "each CDN's own wording"
        );
        assert_eq!(block_cause(403, None, cf), None);
    }

    /// Read once per IP: an unread 403 is read, a known answer (block or clear) costs no request, and
    /// an answer that is not a CDN 403 is just Up.
    #[test]
    fn a_403_is_read_once_per_ip() {
        use BlockCause::*;
        let blocked = Some(Known::Blocked(Cloudflare));
        assert_eq!(
            verdict(Some(Cloudflare), None),
            Verdict::Read,
            "never read for this IP"
        );
        assert_eq!(
            verdict(Some(Cloudflare), blocked),
            Verdict::Blocked(Cloudflare),
            "known block: no GET"
        );
        assert_eq!(
            verdict(Some(Cloudflare), Some(Known::Clear)),
            Verdict::Up,
            "read and clear: no GET"
        );
        assert_eq!(
            verdict(Some(Akamai), blocked),
            Verdict::Read,
            "another CDN answers now"
        );
        assert_eq!(
            verdict(None, blocked),
            Verdict::Up,
            "no 403 any more: the block lifted"
        );
        assert_eq!(verdict(None, None), Verdict::Up);
    }

    #[test]
    fn block_memory_is_per_host_and_port_and_clears() {
        let m = BlockMemory::default();
        let blocked = Known::Blocked(BlockCause::Cloudflare);
        let e = m.epoch();
        m.remember("a.com", 443, blocked, e);
        assert_eq!(m.get("a.com", 443), Some(blocked));
        assert_eq!(m.get("a.com", 8443), None);
        assert_eq!(m.get("b.com", 443), None);
        m.remember("b.com", 443, Known::Clear, e);
        assert_eq!(m.get("b.com", 443), Some(Known::Clear));
        m.forget("a.com", 443, e);
        assert_eq!(m.get("a.com", 443), None);
        m.clone().clear(); // a clone shares the same map
        assert_eq!(m.get("b.com", 443), None);
    }

    /// A probe that began before the network changed must not write its answer afterwards: that
    /// answer is about the old route (a VPN's IP) and would shadow the new one.
    #[test]
    fn an_answer_from_before_a_clear_is_dropped() {
        let m = BlockMemory::default();
        let started = m.epoch(); // a probe begins on the VPN
        m.clear(); // the VPN is switched off
        m.remember(
            "a.com",
            443,
            Known::Blocked(BlockCause::Cloudflare),
            started,
        );
        assert_eq!(m.get("a.com", 443), None, "the old answer is not kept");
        m.remember("a.com", 443, Known::Clear, m.epoch());
        m.forget("a.com", 443, started); // a stale forget changes nothing either
        assert_eq!(m.get("a.com", 443), Some(Known::Clear));
    }

    /// The memory is dropped when the app turns cut off, once, and not while it stays so.
    #[test]
    fn going_cut_off_clears_the_block_memory_once() {
        let (flag, m) = (
            std::sync::atomic::AtomicBool::new(false),
            BlockMemory::default(),
        );
        let blocked = Known::Blocked(BlockCause::Cloudflare);
        m.remember("a.com", 443, blocked, m.epoch());
        note_cut_off(&flag, &m, false);
        assert_eq!(m.get("a.com", 443), Some(blocked), "online: kept");
        note_cut_off(&flag, &m, true);
        assert_eq!(m.get("a.com", 443), None, "cut off: cleared");
        m.remember("a.com", 443, blocked, m.epoch());
        note_cut_off(&flag, &m, true);
        assert_eq!(
            m.get("a.com", 443),
            Some(blocked),
            "still cut off: not cleared again"
        );
    }

    #[test]
    fn worst_state_precedence() {
        use ServiceState::*;
        assert_eq!(worst_state(&[Up, Blocked, Down]), Down);
        assert_eq!(worst_state(&[Up, Blocked]), Blocked);
        assert_eq!(worst_state(&[Up, Checking]), Checking);
        assert_eq!(worst_state(&[Up]), Up);
        assert_eq!(worst_state(&[]), Checking); // empty → Checking
                                                // Among settled non-failures, a single Up promotes the dot to green.
        assert_eq!(worst_state(&[Up, Reachable]), Up); // mixed → green, not blue
        assert_eq!(worst_state(&[Reachable, Reachable]), Reachable); // all wildcard → blue
        assert_eq!(worst_state(&[Reachable, Checking]), Checking); // still probing
        assert_eq!(worst_state(&[Reachable, Blocked]), Blocked);
        assert_eq!(worst_state(&[Reachable, Down]), Down);
        assert_eq!(worst_state(&[Reachable]), Reachable);
    }

    #[test]
    fn reachable_is_not_a_failure() {
        use ServiceState::*;
        // Only TCP-only endpoints: no failure seen, so not down.
        assert!(!svc_status(&[Reachable]).fully_failing());
        assert!(!list_status(&[&[Reachable]]).all_down);
        assert!(!list_status(&[&[Reachable, Up]]).all_down);
    }

    /// ADR-0048: a TCP-only endpoint is no evidence either way, so it never holds a list up.
    #[test]
    fn reachable_never_keeps_a_list_up() {
        use ServiceState::*;
        assert!(svc_status(&[Blocked, Reachable]).fully_failing());
        assert!(list_status(&[&[Blocked, Blocked], &[Reachable]]).all_down);
        assert!(list_status(&[&[Down], &[Blocked, Reachable]]).all_down);
        // A verified Up or a probe still in flight still holds it.
        assert!(!list_status(&[&[Blocked], &[Reachable, Up]]).all_down);
        assert!(!list_status(&[&[Blocked], &[Reachable, Checking]]).all_down);
        // A service with no endpoints is no evidence either way.
        assert!(list_status(&[&[], &[Down]]).all_down);
        assert!(!list_status(&[&[]]).all_down);
    }

    #[tokio::test]
    async fn wildcard_unreachable_is_down_not_reachable() {
        // A wildcard whose synthesised label can't resolve/connect must read Down,
        // never Reachable — Reachable requires an actual TCP connection.
        let svc = Service::with_endpoints("W", vec![Endpoint::new("*.127.0.0.1", 1)]);
        let clients = Clients::build(false).unwrap();
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT));
        let status = probe_service(&svc, &clients, &sem, 500, false, &BlockMemory::default()).await;
        assert_eq!(status.state, ServiceState::Down);
    }

    #[test]
    fn fully_failing_needs_no_up_and_a_failure() {
        use ServiceState::*;
        assert!(svc_status(&[Down, Blocked]).fully_failing());
        assert!(!svc_status(&[Down, Up]).fully_failing());
        assert!(!svc_status(&[Checking, Down]).fully_failing()); // Checking is not a failure
        assert!(!svc_status(&[]).fully_failing()); // empty endpoints → not failing
    }

    #[test]
    fn all_down_needs_the_whole_list_disconnected() {
        use ServiceState::*;
        // list with one fully-failing and one partially-up service → NOT all_down
        assert!(!list_status(&[&[Down, Down], &[Down, Up]]).all_down);
        // list where every service is fully failing → all_down
        assert!(list_status(&[&[Down, Blocked], &[Down]]).all_down);
        // Checking endpoint prevents fully_failing
        assert!(!list_status(&[&[Checking, Down]]).all_down);
    }

    /// Reorder + collapse reach the live snapshot, and probe statuses ride along untouched.
    #[test]
    fn sync_layout_applies_order_and_collapse_keeping_status() {
        let mut cfg = Config::default();
        let mut snap = Snapshot {
            lists: checking_lists(&cfg),
            overall: Severity::Green,
            wan: None,
            cut_off: false,
            settled: false,
            via_proxy: false,
        };
        let marked = snap.lists[0].services[0].id.clone();
        snap.lists[0].services[0].state = ServiceState::Up;

        cfg.lists.reverse();
        let last = cfg.lists.len() - 1;
        cfg.lists[last].services.reverse(); // the list that was first
        cfg.lists[0].collapsed = true;
        sync_layout(&mut snap, &cfg);

        let ids = |l: &[ListStatus]| l.iter().map(|x| x.id.clone()).collect::<Vec<_>>();
        assert_eq!(
            ids(&snap.lists),
            cfg.lists.iter().map(|x| x.id.clone()).collect::<Vec<_>>()
        );
        assert!(snap.lists[0].collapsed);
        let moved = &snap.lists[last].services;
        assert_eq!(
            moved.last().unwrap().id,
            marked,
            "service order follows config"
        );
        assert_eq!(moved.last().unwrap().state, ServiceState::Up, "status kept");
    }

    #[test]
    fn checking_lists_all_checking_not_down() {
        let ep_a = Endpoint::new("a.com", 443);
        let svc_a = Service::with_endpoints("A", vec![ep_a]);
        let ep_b = Endpoint::new("b.com", 443);
        let svc_b = Service::with_endpoints("B", vec![ep_b]);
        let config = Config {
            schema_version: crate::models::CURRENT_SCHEMA,
            lists: vec![ServiceList {
                id: "l1".into(),
                name: "Test".into(),
                icon: "".into(),
                collapsed: false,
                critical: false,
                services: vec![svc_a, svc_b],
            }],
            critical_interval_secs: 20,
            noncritical_interval_secs: 60,
            timeout_ms: 3000,
            ip_providers: vec![],
            down_notify: true,
            down_sound: true,
            up_notify: false,
            up_sound: true,
            blocked_notify: true,
            blocked_sound: true,
            notify_volume: 100,
            hide_dock: false,
            status_icon: Default::default(),
            tray_filled: false,
            tray_shape: Default::default(),
            auto_update: true,
            check_blocks: false,
            country_notify: true,
            country_sound: false,
            use_system_proxy: true,
            site_icons: true,
            ip_providers_updated: true,
            last_changelog_version: None,
        };
        let lists = checking_lists(&config);
        assert_eq!(lists.len(), 1);
        assert!(!lists[0].all_down);
        assert!(lists[0]
            .services
            .iter()
            .all(|s| s.state == ServiceState::Checking));
        assert!(lists[0].services.iter().all(|s| s
            .endpoints
            .iter()
            .all(|e| e.state == ServiceState::Checking)));
        // The emit_checking payload is the placeholder the frontend must never diff (ADR-0029).
        assert!(!is_settled(&lists));
    }

    #[tokio::test]
    async fn probe_service_rolls_up_endpoints() {
        // 127.0.0.1:1 → connection refused → Down (no network needed, deterministic + fast).
        let svc = Service::with_endpoints("X", vec![Endpoint::new("127.0.0.1", 1)]);
        let clients = Clients::build(false).unwrap();
        let sem = Arc::new(Semaphore::new(MAX_CONCURRENT));
        let status = probe_service(&svc, &clients, &sem, 500, false, &BlockMemory::default()).await;

        assert_eq!(status.id, svc.id);
        assert_eq!(status.endpoints.len(), 1, "one endpoint in, one status out");
        assert_eq!(
            status.state,
            ServiceState::Down,
            "refused TCP → worst-wins Down"
        );
        assert_eq!(status.endpoints[0].reason, Some(FailReason::Refused));
        assert!(status.fully_failing());
    }

    #[test]
    fn probe_host_plain_passes_through() {
        assert_eq!(probe_host("api.host.com"), "api.host.com");
        assert_eq!(probe_host("google.com"), "google.com");
    }

    #[test]
    fn probe_host_wildcard_synthesises_subdomain() {
        let result = probe_host("*.host.com");
        // Must end with the base domain
        assert!(result.ends_with(".host.com"), "got: {result}");
        // Must not contain the literal wildcard character
        assert!(!result.contains('*'), "got: {result}");
        // The label before the first dot must be non-empty
        let label = result.split('.').next().unwrap();
        assert!(!label.is_empty(), "empty label in: {result}");
        // Label should be 8 hex chars (first 8 of UUID simple)
        assert_eq!(label.len(), 8, "expected 8-char label, got: {label}");
    }

    #[test]
    fn probe_host_wildcard_is_random() {
        // Two calls should produce different labels (probability of collision: 1/16^8 ≈ 0).
        let a = probe_host("*.host.com");
        let b = probe_host("*.host.com");
        assert_ne!(a, b, "expected different labels per call");
    }

    #[test]
    fn severity_critical_down_is_red() {
        use ServiceState::*;
        // Critical list fully down → Red
        assert_eq!(
            overall_severity(&[
                list_status_ex(&[&[Down, Down]], true),
                list_status(&[&[Up]])
            ]),
            Severity::Red
        );
        // Non-critical list fully down → Yellow
        assert_eq!(
            overall_severity(&[list_status(&[&[Down, Down]]), list_status(&[&[Up]])]),
            Severity::Yellow
        );
        // All up → Green
        assert_eq!(
            overall_severity(&[list_status(&[&[Up]]), list_status(&[&[Up]])]),
            Severity::Green
        );
    }

    #[test]
    fn is_settled_only_when_no_endpoint_is_checking() {
        use ServiceState::*;
        // Every probe of the round has landed — the rollups are measurements.
        assert!(is_settled(&[list_status(&[&[Up, Down]])]));
        // One probe still in flight anywhere → the whole snapshot is a placeholder.
        assert!(!is_settled(&[list_status(&[&[Up, Checking]])]));
        assert!(!is_settled(&[
            list_status(&[&[Down]]),
            list_status(&[&[Checking]])
        ]));
        // Nothing to wait for.
        assert!(is_settled(&[]));
    }

    #[test]
    fn is_cut_off_matrix() {
        use ServiceState::*;
        // Screenshot case: every real endpoint Blocked, one wildcard Reachable among them → true.
        assert!(is_cut_off(&[list_status(&[
            &[Blocked, Blocked],
            &[Reachable]
        ])]));
        // Wifi-off: everything Down → true.
        assert!(is_cut_off(&[
            list_status(&[&[Down, Down]]),
            list_status(&[&[Down]])
        ]));
        // One endpoint Up among failures → not cut off, even though its service dot is worse.
        assert!(!is_cut_off(&[
            list_status(&[&[Down, Down]]),
            list_status(&[&[Up]])
        ]));
        // Any endpoint still Checking (mid-probe) → not cut off yet.
        assert!(!is_cut_off(&[list_status(&[&[Down, Checking]])]));
        // All Reachable, no real failure → not cut off (TCP reached something, wildcards can't
        // verify HTTPS anyway).
        assert!(!is_cut_off(&[list_status(&[&[Reachable, Reachable]])]));
        // No endpoints at all → not cut off.
        assert!(!is_cut_off(&[]));
        // A home device is no evidence about the internet, up or down (ADR-0056).
        let home = |state| {
            let mut l = list_status(&[&[state]]);
            l.services[0].endpoints[0].host = "192.168.1.2".into();
            l
        };
        assert!(is_cut_off(&[list_status(&[&[Down]]), home(Up)]));
        assert!(!is_cut_off(&[list_status(&[&[Reachable]]), home(Down)]));
        assert!(!is_cut_off(&[list_status(&[&[Down]]), home(Checking)]));
    }

    /// A VPN user: the Intranet is Down and every opted-in Internet site shows a Cloudflare block
    /// page. The CDN answered, so the internet works: not cut off, though both lists are all down.
    #[test]
    fn a_cdn_block_page_is_not_cut_off_but_still_fails_its_list() {
        use ServiceState::*;
        let mut walled = list_status(&[&[Blocked], &[Blocked]]);
        for s in &mut walled.services {
            s.endpoints[0].cause = Some(BlockCause::Cloudflare);
        }
        let lists = [walled, list_status(&[&[Down]])];
        assert!(!is_cut_off(&lists));
        assert!(lists[0].all_down, "a CDN-blocked list still reads all down");
        // Without a cause (interception), the same states are cut off.
        assert!(is_cut_off(&[
            list_status(&[&[Blocked], &[Blocked]]),
            list_status(&[&[Down]])
        ]));
    }

    #[test]
    fn overall_severity_red_on_cut_off_even_when_non_critical() {
        use ServiceState::*;
        // Non-critical list, but every endpoint everywhere is Blocked/Down → cut off → Red,
        // not the Yellow that a plain all_down non-critical list would get.
        assert_eq!(
            overall_severity(&[list_status(&[&[Blocked, Down]])]),
            Severity::Red
        );
    }
}
