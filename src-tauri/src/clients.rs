//! The HTTP clients behind the probes and the WAN lookup, kept as one set.
//!
//! The set is rebuilt (`rebuild`) when the network or the system proxy changes and when
//! `use_system_proxy` changes: reqwest reads the system proxy only when a client is built.

use crate::state::AppState;
use hyper_util::client::proxy::matcher::Matcher;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::redirect::Policy;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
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
    /// The WAN lookup; follows redirects (IP providers may redirect).
    pub wan: reqwest::Client,
    pinned: Pinned,
}

impl Clients {
    pub fn build(use_system_proxy: bool) -> reqwest::Result<Self> {
        let matcher = Matcher::from_system();
        let any_https = "https://example.com/".parse().expect("a valid URL");
        let use_proxy = use_system_proxy && matcher.intercept(&any_https).is_some();

        let pinned = Pinned::default();
        let probe = || http().redirect(Policy::none());
        // Side by side: each build reads the keychain's roots, over 100 ms on macOS.
        let (direct, proxied, wan) = std::thread::scope(|s| {
            let direct =
                s.spawn(|| build(|| probe().no_proxy().dns_resolver(Arc::new(pinned.clone()))));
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
            wan: wan?,
            pinned,
        })
    }

    /// True when a system proxy is on and used for the checks.
    pub fn via_proxy(&self) -> bool {
        self.proxied.is_some()
    }

    /// The proxy client when the system proxy takes this URL.
    pub fn proxied(&self, url: &str) -> Option<&reqwest::Client> {
        let (client, matcher) = self.proxied.as_ref()?;
        matcher.intercept(&url.parse().ok()?).map(|_| client)
    }

    /// Send the next direct request for `host` to the address whose TCP connect just worked.
    /// Without this, reqwest resolves again and can spend its whole timeout on a dead address.
    pub fn pin(&self, host: &str, mut addr: SocketAddr) {
        // Port 0 = "use the URL's port". A real one would override it, and send the check of
        // `host:443` to `host:8443` when a service watches both.
        addr.set_port(0);
        self.pinned
            .0
            .lock()
            .unwrap()
            .insert(host.to_ascii_lowercase(), addr);
    }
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

/// Resolver for the direct client: the pinned address when there is one, else the system's DNS.
#[derive(Clone, Default)]
struct Pinned(Arc<Mutex<HashMap<String, SocketAddr>>>);

impl Resolve for Pinned {
    fn resolve(&self, name: Name) -> Resolving {
        let pinned = self.0.lock().unwrap().get(name.as_str()).copied();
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
