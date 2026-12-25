//! WAN IP + geolocation lookup for the header.
//!
//! Strategy: try each provider URL in order, GET as plain text, validate with
//! `IpAddr::from_str`. First valid IP wins. Then geolocate that IP via ipwho.is
//! for country/flag (egress-independent — the IP is explicit in the URL).

use crate::models::{now_ms, WanInfo};
use serde::Deserialize;
use std::net::IpAddr;
use std::time::Duration;

/// Per-provider request timeout. Keeps total WAN resolution fast even when
/// providers hang: 4 default providers × 4 s = 16 s worst case instead of 20 s.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(4);

/// Convert a 2-letter ISO country code into its flag emoji (e.g. "IR" → 🇮🇷).
/// Returns an empty string for anything that isn't two ASCII letters.
pub fn flag_emoji(country_code: &str) -> String {
    let cc = country_code.trim().to_uppercase();
    if cc.len() != 2 || !cc.chars().all(|c| c.is_ascii_alphabetic()) {
        return String::new();
    }
    // 'A' maps to the regional indicator symbol U+1F1E6, 'B' to the next, and so on.
    const BASE: u32 = 0x1F1E6 - ('A' as u32);
    cc.chars()
        .filter_map(|c| char::from_u32(BASE + c as u32))
        .collect()
}

#[derive(Default, Deserialize)]
struct IpWhoResponse {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    country: String,
    #[serde(default)]
    country_code: String,
}

/// Look up WAN IP by trying providers in order, then geolocate the resolved IP.
/// Returns `None` only if every provider fails (e.g. fully offline).
pub async fn fetch_wan(client: &reqwest::Client, providers: &[String]) -> Option<WanInfo> {
    let (ip, provider) = resolve_ip(client, providers).await?;
    // Without an answer the country stays empty.
    let place = geolocate(client, &ip).await.unwrap_or_default();
    Some(WanInfo {
        ip,
        flag_emoji: flag_emoji(&place.country_code),
        country_name: place.country,
        country_code: place.country_code,
        checked_at: now_ms(),
        provider,
    })
}

/// Keep the known country when a fresh lookup found the same IP but couldn't geolocate it.
pub fn keep_country(fresh: WanInfo, prev: Option<&WanInfo>) -> WanInfo {
    match prev {
        Some(p) if fresh.country_code.is_empty() && p.ip == fresh.ip => WanInfo {
            checked_at: fresh.checked_at,
            provider: fresh.provider,
            ..p.clone()
        },
        _ => fresh,
    }
}

/// Try each provider in order: the IP, and the provider that answered. Providers are stored without
/// scheme; prepend https://.
async fn resolve_ip(client: &reqwest::Client, providers: &[String]) -> Option<(String, String)> {
    for host_path in providers {
        let url = format!("https://{host_path}");
        if let Some(ip) = try_provider(client, &url).await {
            return Some((ip, host_path.clone()));
        }
    }
    None
}

async fn try_provider(client: &reqwest::Client, url: &str) -> Option<String> {
    let text = client
        .get(url)
        .timeout(PROVIDER_TIMEOUT)
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let trimmed = text.trim();
    // Validate: only accept if it parses as an IP address.
    trimmed.parse::<IpAddr>().ok()?;
    Some(trimmed.to_string())
}

async fn geolocate(client: &reqwest::Client, ip: &str) -> Option<IpWhoResponse> {
    let url = format!("https://ipwho.is/{ip}");
    let resp: IpWhoResponse = client.get(&url).send().await.ok()?.json().await.ok()?;
    resp.success.then_some(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flag_for_valid_code() {
        assert_eq!(flag_emoji("IR"), "🇮🇷");
        assert_eq!(flag_emoji("us"), "🇺🇸"); // case-insensitive
    }

    #[test]
    fn flag_for_invalid_code_is_empty() {
        assert_eq!(flag_emoji(""), "");
        assert_eq!(flag_emoji("USA"), "");
        assert_eq!(flag_emoji("1!"), "");
    }

    #[test]
    fn ip_parse_guard_accepts_valid_rejects_garbage() {
        assert!("1.2.3.4".parse::<IpAddr>().is_ok());
        assert!("2001:db8::1".parse::<IpAddr>().is_ok());
        assert!("<html>".parse::<IpAddr>().is_err());
        assert!("not-an-ip".parse::<IpAddr>().is_err());
        assert!("{\"ip\":\"1.2.3.4\"}".parse::<IpAddr>().is_err());
    }
}
