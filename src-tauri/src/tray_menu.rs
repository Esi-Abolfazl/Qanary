//! What the tray menu says: a status line, a row per list and the WAN IP. Pure, so it can be tested
//! without a window; `tray.rs` turns it into menu items.
//!
//! The wording mirrors the window: the status line is the hero's headline (`heroCopy` in
//! `StatusHero.tsx`), a row's count is the list header's (`ServiceList.tsx`). The dot follows the
//! tray icon's severity rules, except that a list with a failing host gets the orange dot.

use crate::models::{ListStatus, ServiceState, ServiceStatus, Severity, Snapshot, WanInfo};
use crate::probe::is_settled;
use std::net::IpAddr;

/// The coloured dot beside a list's row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dot {
    /// Reachable.
    Ok,
    /// Something in the list fails, or a non-critical list is fully down.
    Warn,
    /// A critical list is fully down.
    Alarm,
    /// The whole machine is cut off from the network.
    Offline,
    /// Every service in the list is still being probed.
    Checking,
}

/// One list's row in the menu. `id` is the list id, used to build the menu item id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListLine {
    pub id: String,
    pub label: String,
    pub dot: Dot,
}

/// Everything in the menu that changes with a Snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuText {
    pub status: &'static str,
    pub lists: Vec<ListLine>,
    pub ip: String,
}

/// `shown` is what the menu says now, if anything. While one service or list is re-checked by hand
/// its hosts are placeholders, so, like the window, the menu keeps the last real result meanwhile.
pub fn menu_text(snap: &Snapshot, shown: Option<&MenuText>) -> MenuText {
    let held = shown.filter(|_| snap.settled && !is_settled(&snap.lists));
    let mut lists = list_lines(&snap.lists, snap.cut_off);
    for (line, list) in lists.iter_mut().zip(&snap.lists) {
        let before = held.and_then(|h| h.lists.iter().find(|b| b.id == list.id));
        if let Some(before) = before.filter(|b| b.dot != Dot::Checking) {
            if !is_settled(std::slice::from_ref(list)) {
                *line = before.clone();
            }
        }
    }
    MenuText {
        status: held
            .map(|h| h.status)
            .filter(|s| *s != CHECKING)
            .unwrap_or_else(|| headline(snap)),
        lists,
        ip: ip_line(snap.wan.as_ref(), snap.cut_off),
    }
}

const CHECKING: &str = "Checking…";

/// The hero's headline, with the same order of rules.
fn headline(snap: &Snapshot) -> &'static str {
    let mut services = snap.lists.iter().flat_map(|l| &l.services).peekable();
    if services.peek().is_none() {
        "Nothing to watch"
    } else if !snap.settled {
        CHECKING
    } else if snap.cut_off {
        "You’re offline"
    } else if snap.overall == Severity::Red {
        "Something’s wrong"
    } else if snap.overall == Severity::Yellow {
        "Heads up"
    } else if services.any(has_failing_host) {
        "Some problems"
    } else {
        "All clear"
    }
}

fn has_failing_host(s: &ServiceStatus) -> bool {
    s.endpoints.iter().any(|e| e.state.is_failing())
}

fn ip_line(wan: Option<&WanInfo>, cut_off: bool) -> String {
    let Some(w) = wan else {
        return "IP not known yet".to_string();
    };
    // Parsed for the short form of an IPv6 address, as in the window.
    let ip =
        w.ip.parse::<IpAddr>()
            .map_or_else(|_| w.ip.clone(), |ip| ip.to_string());
    let or = |s: &str, unknown: &str| if s.is_empty() { unknown } else { s }.to_string();
    let flag = or(&w.flag_emoji, "🏳️");
    if cut_off {
        format!("Last IP · {flag} {ip}")
    } else {
        format!("{flag} {} · {ip}", or(&w.country_code, "??"))
    }
}

/// The most characters of a user's name in a row, so the status after it stays readable.
/// shortcut: counts code points, so a joined emoji right at the limit can be cut in half; cut by
/// grapheme (`unicode-segmentation`) if that ever shows.
const NAME_MAX: usize = 28;

/// A user's name as menu text: cut, `&` doubled (a single one marks a shortcut letter and is
/// dropped), and isolated so a right-to-left name can't reorder the row.
fn menu_name(name: &str) -> String {
    let mut short: String = name.chars().take(NAME_MAX).collect();
    if name.chars().count() > NAME_MAX {
        short = format!("{}…", short.trim_end());
    }
    format!("\u{2068}{}\u{2069}", short.replace('&', "&&"))
}

/// One row per list, in the app's order. `cut_off` (nothing reachable anywhere) turns every dot
/// to Offline, like the in-app all-red lists.
fn list_lines(lists: &[ListStatus], cut_off: bool) -> Vec<ListLine> {
    lists
        .iter()
        .map(|l| {
            let total = l.services.len();
            let mut hosts = l.services.iter().flat_map(|s| &s.endpoints).peekable();
            let checking =
                hosts.peek().is_some() && hosts.all(|e| e.state == ServiceState::Checking);
            let out: Vec<_> = l.services.iter().filter(|s| s.is_unreachable()).collect();
            let has_host = |state| {
                l.services
                    .iter()
                    .any(|s| s.endpoints.iter().any(|e| e.state == state))
            };
            let status = if total == 0 {
                "No services".to_string()
            } else if l.all_down {
                if has_host(ServiceState::Blocked) && !has_host(ServiceState::Down) {
                    "All blocked".to_string()
                } else {
                    "All unreachable".to_string()
                }
            } else if checking {
                CHECKING.to_string()
            } else if (1..=2).contains(&out.len()) {
                let named: Vec<_> = out
                    .iter()
                    .map(|s| {
                        let word = if s.state == ServiceState::Down {
                            "down"
                        } else {
                            "blocked"
                        };
                        format!("{} {word}", menu_name(&s.label))
                    })
                    .collect();
                named.join(", ")
            } else {
                format!("{}/{total}", total - out.len())
            };
            let icon = if l.icon.is_empty() {
                String::new()
            } else {
                // One character in the dialog, but an imported config can hold anything.
                let icon: String = l.icon.chars().take(8).collect();
                format!("{} ", icon.replace('&', "&&"))
            };

            let dot = if cut_off {
                Dot::Offline
            } else if checking && !l.all_down {
                Dot::Checking
            } else if l.all_down && l.critical {
                Dot::Alarm
            } else if l.all_down || l.services.iter().any(has_failing_host) {
                Dot::Warn
            } else {
                Dot::Ok
            };
            ListLine {
                id: l.id.clone(),
                label: format!("{icon}{} · {status}", menu_name(&l.name)),
                dot,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::EndpointStatus;

    /// A list of services with one host each, named s0, s1, ...
    fn list(
        id: &str,
        name: &str,
        icon: &str,
        critical: bool,
        states: &[ServiceState],
    ) -> ListStatus {
        let services: Vec<ServiceStatus> = states
            .iter()
            .enumerate()
            .map(|(i, s)| ServiceStatus {
                id: format!("s{i}"),
                label: format!("s{i}"),
                state: *s,
                endpoints: vec![EndpointStatus {
                    id: format!("e{i}"),
                    host: "a.example".into(),
                    port: 443,
                    state: *s,
                    latency_ms: None,
                    cause: None,
                    reason: None,
                    checked_at: None,
                }],
            })
            .collect();
        ListStatus {
            id: id.into(),
            name: name.into(),
            icon: icon.into(),
            all_down: crate::models::list_all_down(&services),
            services,
            collapsed: false,
            critical,
        }
    }

    /// The label without the invisible isolates around names.
    fn plain(line: &ListLine) -> String {
        line.label.replace(['\u{2068}', '\u{2069}'], "")
    }

    use ServiceState::{Blocked, Checking, Down, Reachable, Up};

    #[test]
    fn shows_the_count_like_the_app_header() {
        let states = [Up, Down, Down, Reachable, Blocked];
        let lines = list_lines(&[list("a", "Internet", "🌐", false, &states)], false);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].label, "🌐 \u{2068}Internet\u{2069} · 2/5");
        assert_eq!(lines[0].dot, Dot::Warn);
        assert_eq!(lines[0].id, "a");
        // `&` survives the menu's shortcut marks, and a long name is cut before it is escaped.
        let odd = [
            list("a", "R&D", "", false, &[Up]),
            list("b", &"&".repeat(40), "", false, &[Up]),
        ];
        let lines = list_lines(&odd, false);
        assert_eq!(plain(&lines[0]), "R&&D · 1/1");
        assert_eq!(
            plain(&lines[1]),
            format!("{}… · 1/1", "&&".repeat(NAME_MAX))
        );
    }

    #[test]
    fn a_fully_down_list_says_all_unreachable() {
        let lines = list_lines(&[list("a", "Iran", "", true, &[Down, Blocked])], false);
        assert_eq!(plain(&lines[0]), "Iran · All unreachable");
        assert_eq!(lines[0].dot, Dot::Alarm, "critical + all down");
        let lines = list_lines(
            &[list("a", "Global", "", false, &[Blocked, Reachable])],
            false,
        );
        assert_eq!(plain(&lines[0]), "Global · All blocked");
        assert_eq!(
            lines[0].dot,
            Dot::Warn,
            "non-critical + all down only warns"
        );
    }

    #[test]
    fn partly_down_is_not_an_alarm() {
        let lines = list_lines(&[list("a", "Iran", "", true, &[Blocked, Up, Down])], false);
        assert_eq!(plain(&lines[0]), "Iran · s0 blocked, s2 down");
        assert_eq!(lines[0].dot, Dot::Warn);
    }

    #[test]
    fn checking_and_empty_lists() {
        let lines = list_lines(
            &[
                list("a", "A", "", false, &[Checking, Checking]),
                list("b", "B", "", false, &[]),
            ],
            false,
        );
        assert_eq!(plain(&lines[0]), "A · Checking…");
        assert_eq!(lines[0].dot, Dot::Checking);
        assert_eq!(plain(&lines[1]), "B · No services");
        assert_eq!(lines[1].dot, Dot::Ok, "an empty list is not a problem");
        // One service answered: no longer "all checking".
        let mixed = list_lines(&[list("a", "A", "", false, &[Checking, Up])], false);
        assert_eq!(mixed[0].dot, Dot::Ok);
    }

    #[test]
    fn cut_off_turns_every_dot_offline_and_keeps_the_order() {
        let mut snap = Snapshot {
            lists: vec![
                list("1", "First", "", false, &[Up]),
                list("2", "Second", "", true, &[Down]),
            ],
            overall: Severity::Red,
            wan: Some(WanInfo {
                ip: "2001:0db8:0000:0000:0000:0000:0000:0001".into(),
                country_code: "BG".into(),
                country_name: "Bulgaria".into(),
                flag_emoji: "🇧🇬".into(),
                checked_at: 0,
                provider: String::new(),
            }),
            cut_off: true,
            settled: true,
            via_proxy: false,
        };
        let text = menu_text(&snap, None);
        assert_eq!(
            text.lists.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(),
            ["1", "2"]
        );
        assert!(text.lists.iter().all(|l| l.dot == Dot::Offline));
        assert_eq!(text.ip, "Last IP · 🇧🇬 2001:db8::1");

        // The status line is the hero's headline: the same rules in the same order, the same words.
        let mut seen = vec![text.status];
        snap.cut_off = false;
        assert_eq!(menu_text(&snap, None).ip, "🇧🇬 BG · 2001:db8::1");
        for overall in [Severity::Red, Severity::Yellow, Severity::Green] {
            snap.overall = overall;
            seen.push(headline(&snap));
        }
        snap.lists.pop();
        seen.push(headline(&snap));
        snap.settled = false;
        seen.push(headline(&snap));
        snap.lists.clear();
        seen.push(headline(&snap));

        // A service re-checked by hand: the menu keeps its last real result, as the window does.
        let states = [Up, Blocked];
        (snap.lists, snap.settled) = (vec![list("1", "First", "", true, &states)], true);
        let before = menu_text(&snap, None);
        assert_eq!(plain(&before.lists[0]), "First · s1 blocked");
        snap.lists = vec![list("1", "First", "", true, &[Up, Checking])];
        assert_eq!(menu_text(&snap, Some(&before)), before);
        // With nothing shown yet, a down list that is re-checked still reads red.
        snap.lists[0].services.remove(0);
        snap.lists[0].all_down = true;
        assert_eq!(menu_text(&snap, None).lists[0].dot, Dot::Alarm);
        assert_eq!(
            seen,
            [
                "You’re offline",
                "Something’s wrong",
                "Heads up",
                "Some problems",
                "All clear",
                "Checking…",
                "Nothing to watch"
            ]
        );
        let hero = include_str!("../../src/components/StatusHero.tsx");
        for words in seen {
            assert!(
                hero.contains(&format!("\"{words}\"")),
                "the hero says {words}"
            );
        }
    }
}
