import type { BannerPermission } from "../api";
import type { Config } from "../types";

/** The part of the config that decides whether an outage reaches the user. */
export type AlertSwitches = Pick<
  Config,
  "down_notify" | "down_sound" | "blocked_notify" | "blocked_sound" | "notify_volume"
>;

/** What stops an outage alert, and where it is fixed. */
export type AlertGap = { fix: "macos" | "switches" | "volume" | "list"; text: string };

/**
 * Why an outage could pass unnoticed, or null. First match wins. Settings asks it about the switches
 * on screen, the main window about the saved ones.
 */
export function alertGap(
  c: AlertSwitches,
  anyCritical: boolean,
  banners: BannerPermission,
): AlertGap | null {
  const audible = (on: boolean) => on && c.notify_volume > 0;
  const banner = (on: boolean) => on && banners !== "blocked" && banners !== "not_asked";
  if (!banner(c.down_notify) && !audible(c.down_sound)) {
    if (c.down_notify)
      return {
        fix: "macos",
        text:
          banners === "not_asked"
            ? "macOS is asking if Qanary may send notifications. Choose Allow, or you won't see outage alerts."
            : "macOS is hiding Qanary's notifications, so you won't see outage alerts. Allow them in System Settings.",
      };
    if (c.down_sound)
      return {
        fix: "volume",
        text: "You won't hear about an outage. The sound is muted. Raise the volume or turn on Notify.",
      };
    return {
      fix: "switches",
      text:
        anyCritical && (banner(c.blocked_notify) || audible(c.blocked_sound))
          ? "Outage alerts are off. You'll only hear when a critical list is fully blocked. Turn on Notify or Sound for Down or offline."
          : "Nothing will tell you when a critical list goes down or you're offline. Turn on Notify or Sound for Down or offline.",
    };
  }
  if (!anyCritical)
    return {
      fix: "list",
      text: "No list is critical, so you won't hear when a list goes down. Open a list's ⋯ menu, choose Edit list and turn on Critical.",
    };
  return null;
}
