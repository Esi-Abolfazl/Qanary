// One endpoint's reading in words: the short reason a row shows, and the tooltip behind it.

import type { BlockCause, EndpointStatus, FailReason } from "../types";
import type { FailingSince } from "./history";
import { isFailing } from "./status";
import { checkedText, formatDuration } from "./time";

const CDN_NAME: Record<BlockCause, string> = { cloudflare: "Cloudflare", akamai: "Akamai" };

const REASON: Record<FailReason, string> = {
  dns: "no DNS answer",
  refused: "connection refused",
  timeout: "timed out",
  unreachable: "no route",
  tls: "HTTPS failed",
  proxy: "proxy failed",
};

export const hostPort = (ep: EndpointStatus): string =>
  `${ep.host.includes(":") ? `[${ep.host}]` : ep.host}:${ep.port}`;

/** What follows "Down" or "Blocked": ", timed out", " by Cloudflare", or "" without a known reason. */
export function reasonSuffix(ep: EndpointStatus | undefined): string {
  if (!ep || !isFailing(ep.state)) return "";
  if (ep.state === "blocked" && ep.cause) return ` by ${CDN_NAME[ep.cause]}`;
  return ep.reason ? `, ${REASON[ep.reason]}` : "";
}

/** "Down, timed out", "Blocked by Cloudflare", "Down". Only for a failing endpoint. */
export const failureText = (ep: EndpointStatus): string =>
  (ep.state === "blocked" ? "Blocked" : "Down") + reasonSuffix(ep);

/** "Down", "Down for 12 min", or "Down for 12+ min" when it failed since launch. */
export function failingFor(since: FailingSince, now: number): string {
  const word = since.state === "blocked" ? "Blocked" : "Down";
  if (now - since.at < 60_000) return word;
  const duration = formatDuration(now - since.at);
  return `${word} for ${since.sinceLaunch ? duration.replace(/(\d+) (\D+)$/, "$1+ $2") : duration}`;
}

function explain(ep: EndpointStatus): string {
  switch (ep.state) {
    case "checking":
      return "Checking now.";
    case "up":
      return "Up. The server answered over HTTPS.";
    case "reachable":
      return "Reachable. The port answered, but HTTPS isn't confirmed.";
  }
  if (ep.state === "blocked" && ep.cause)
    return `Blocked by ${CDN_NAME[ep.cause]}. The site answered but refused your IP. This is common on a VPN.`;
  switch (ep.reason) {
    case "dns":
      return "Down. The name has no DNS answer. Try another DNS server.";
    case "refused":
      return `Down. The server refused the connection on port ${ep.port}.`;
    case "timeout":
      return "Down. No answer in time.";
    case "unreachable":
      return "Down. There's no route to this address.";
    case "tls":
      return "Blocked. The server connected, but HTTPS failed. This can mean filtering.";
    case "proxy":
      return "Down. The system proxy couldn't reach it.";
    default:
      return ep.state === "blocked"
        ? "Blocked. Connected, but HTTPS failed."
        : "Down. The connection failed.";
  }
}

/** The tooltip, one fact per line. It names the host in full because a row may cut it. */
export const readingTitle = (ep: EndpointStatus, now: number): string =>
  [hostPort(ep), explain(ep), checkedText(ep.checked_at, now)].join("\n");
