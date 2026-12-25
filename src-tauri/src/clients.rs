//! The HTTP clients behind the probes and the WAN lookup, kept as one set.
//!
//! The set is rebuilt (`rebuild`) when the network or the system proxy changes and when
//! `use_system_proxy` changes: reqwest reads the system proxy only when a client is built.

use crate::state::AppState;
use hyper_util::client::proxy::matcher::Matcher;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::redirect::Policy;
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Overall HTTP timeout for HEAD probes and the WAN lookup. Separate from `Config::timeout_ms`,
/// which only bounds the DNS + TCP step; see that field for why.
const HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// A common, generic name: the probed servers (Iranian ones included) must not be able to tie an
/// IP to this app. Not an empty one, which a CDN may refuse.
const USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

/// Cloned cheaply (shared inside).
#[derive(Clone)]
pub struct Clients {
    /// Probes that go out by the direct route. Never follows redirects: any HTTPS answer (a 3xx
    /// included) proves the host is reachable, and following it could land on a filtered host and
    /// read as Blocked (audit A08).
    pub direct: reqwest::Client,
    /// The same, through the system proxy, with the rules that say which URLs it takes. `None`
    /// when there is no usable proxy for HTTPS or the user turned `use_system_proxy` off.
    proxied: Option<(reqwest::Client, Arc<Matcher>)>,
    /// Hosts the system proxy settings leave out. The matcher doesn't read these.
    exceptions: Arc<Exceptions>,
    /// The WAN lookup; follows redirects (IP providers may redirect). Doesn't read `exceptions`.
    pub wan: reqwest::Client,
}

impl Clients {
    pub fn build(use_system_proxy: bool) -> reqwest::Result<Self> {
        let matcher = Matcher::from_system();
        let any_https = "https://example.com/".parse().expect("a valid URL");
        let use_proxy = use_system_proxy && matcher.intercept(&any_https).is_some();

        let probe = || http().redirect(Policy::none());
        // Side by side: each build reads the keychain's roots, over 100 ms on macOS.
        let (direct, proxied, wan) = std::thread::scope(|s| {
            let direct = s.spawn(|| build(|| probe().no_proxy().dns_resolver(Arc::new(Pinned))));
            let proxied = s.spawn(|| use_proxy.then(|| build(probe)).transpose());
            let wan = build(|| if use_proxy { http() } else { http().no_proxy() });
            (
                direct.join().expect("client build"),
                proxied.join().expect("client build"),
                wan,
            )
        });
        Ok(Clients {
            direct: direct?,
            proxied: proxied?.map(|c| (c, Arc::new(matcher))),
            exceptions: Arc::new(Exceptions::from_system()),
            wan: wan?,
        })
    }

    /// True when a system proxy is on and used for the checks.
    pub fn via_proxy(&self) -> bool {
        self.proxied.is_some()
    }

    /// The proxy client when the system proxy takes this URL.
    pub fn proxied(&self, url: &str) -> Option<&reqwest::Client> {
        let (client, matcher) = self.proxied.as_ref()?;
        let url = url.parse().ok()?;
        matcher.intercept(&url)?;
        (!self.exceptions.contains(url.host()?)).then_some(client)
    }
}

/// The "Bypass proxy settings for these Hosts & Domains" part of the macOS proxy settings. Empty on
/// other systems.
#[derive(Default)]
struct Exceptions {
    hosts: Vec<String>,
    /// "Exclude simple hostnames": names without a dot, such as `nas`.
    simple_names: bool,
}

impl Exceptions {
    #[cfg(target_os = "macos")]
    fn from_system() -> Self {
        use core_foundation::array::CFArray;
        use core_foundation::base::{CFType, TCFType};
        use core_foundation::number::CFNumber;
        use core_foundation::string::CFString;
        use system_configuration::dynamic_store::SCDynamicStoreBuilder;

        let store = SCDynamicStoreBuilder::new("qanary-proxy").build();
        let Some(proxies) = store.and_then(|s| s.get_proxies()) else {
            return Self::default();
        };
        let hosts = proxies
            .find(CFString::from_static_string("ExceptionsList"))
            .and_then(|list| list.downcast::<CFArray>())
            .map(|list| {
                list.iter()
                    // SAFETY: the array comes from a property list, so each item is a live CF
                    // object; `downcast` then checks that it is a string.
                    .filter_map(|item| {
                        unsafe { CFType::wrap_under_get_rule(*item) }.downcast::<CFString>()
                    })
                    .map(|host| host.to_string())
                    .collect()
            })
            .unwrap_or_default();
        let simple_names = proxies
            .find(CFString::from_static_string("ExcludeSimpleHostnames"))
            .and_then(|flag| flag.downcast::<CFNumber>())
            .and_then(|flag| flag.to_i32())
            .is_some_and(|flag| flag != 0);
        Self {
            hosts,
            simple_names,
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn from_system() -> Self {
        Self::default()
    }

    /// True when `host` goes out directly. A name is never resolved for this, as in a browser: an
    /// address range matches only a host written as an address.
    fn contains(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let ip = host.parse::<Ipv4Addr>().ok();
        // macOS never sends this computer's own names to the proxy, listed or not.
        host == "localhost"
            || ip.is_some_and(|ip| ip.is_loopback())
            || (self.simple_names && !host.contains('.'))
            || self
                .hosts
                .iter()
                .any(|entry| excepts(&entry.to_ascii_lowercase(), &host, ip))
    }
}

/// One entry of the exceptions list against a host, both in lowercase. `example.com` is that host
/// alone and `.example.com` or `*.example.com` its subdomains, as macOS reads them. No IPv6 ranges:
/// a service can't have an IPv6 address.
fn excepts(entry: &str, host: &str, ip: Option<Ipv4Addr>) -> bool {
    if let Some((net, bits)) = entry.split_once('/') {
        return ip.is_some_and(|ip| in_range(net, bits, ip));
    }
    if entry.starts_with('.') {
        return host.ends_with(entry);
    }
    // Each `*` stands for any text, so the parts between them must appear in this order.
    let Some((first, rest)) = entry.split_once('*') else {
        return host == entry;
    };
    let (middle, last) = rest.rsplit_once('*').unwrap_or(("", rest));
    let Some(mut left) = host.strip_prefix(first).and_then(|h| h.strip_suffix(last)) else {
        return false;
    };
    middle.split('*').all(|part| match left.split_once(part) {
        Some((_, after)) => {
            left = after;
            true
        }
        None => false,
    })
}

/// `192.168.0.0/16`, or the short `192.168/16` that macOS writes: missing numbers are 0.
fn in_range(net: &str, bits: &str, ip: Ipv4Addr) -> bool {
    let missing = 3usize.saturating_sub(net.matches('.').count());
    let Ok(net) = format!("{net}{}", ".0".repeat(missing)).parse::<Ipv4Addr>() else {
        return false;
    };
    let Some(host_bits) = bits.parse().ok().and_then(|bits| 32u32.checked_sub(bits)) else {
        return false;
    };
    let mask = u32::MAX.checked_shl(host_bits).unwrap_or(0);
    u32::from(net) & mask == u32::from(ip) & mask
}

fn http() -> reqwest::ClientBuilder {
    // No idle keep-alive: every probe HEAD / WAN GET opens a fresh connection over the *current*
    // route, so a post-VPN/network-change request can't reuse a socket still bound to the old
    // interface (ADR-0025).
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(USER_AGENT)
        .pool_max_idle_per_host(0)
}

/// reqwest refuses to build when no certificate in the system store is usable; the bundled roots
/// alone still work then.
fn build(make: impl Fn() -> reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
    make()
        .build()
        .or_else(|_| make().tls_built_in_native_certs(false).build())
}

tokio::task_local! {
    /// Where the request being sent must connect. A task-local is a variable that exists only while
    /// one future runs, so each check has its own and nothing is left behind.
    static CONNECT_TO: Option<SocketAddr>;
}

/// Run `request` (a direct one) so that it connects to `addr`, the address whose TCP connect just
/// worked. Without this, reqwest resolves again and can spend its whole timeout on a dead address.
/// `None` for a proxied request, which leaves the route to the proxy.
pub async fn connecting_to<F: Future>(addr: Option<SocketAddr>, request: F) -> F::Output {
    CONNECT_TO.scope(addr, request).await
}

/// Resolver for the direct client: the address from `connecting_to`, else the system's DNS.
struct Pinned;

impl Resolve for Pinned {
    fn resolve(&self, name: Name) -> Resolving {
        // reqwest calls this inside the request's own future, because the clients keep no idle
        // connections (`http`). With a pool it could connect in a separate task, without the value.
        let pinned = CONNECT_TO.try_with(|addr| *addr).ok().flatten();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = match pinned {
                Some(addr) => vec![addr],
                None => tokio::net::lookup_host((name.as_str(), 0)).await?.collect(),
            };
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

/// Rebuild the live set for the current network, system proxy and settings. Holds the clients lock
/// throughout, so two rebuilds can't finish in the wrong order and a probe that starts meanwhile
/// waits for the new set.
pub fn rebuild(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut live = state.clients.lock().unwrap();
    let use_system_proxy = state.config.lock().unwrap().use_system_proxy;
    match Clients::build(use_system_proxy) {
        Ok(fresh) => *live = fresh,
        Err(err) => {
            eprintln!("qanary: couldn't rebuild the HTTP clients, keeping the old ones: {err}")
        }
    }
}
