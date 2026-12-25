// Durations and ages, as the rows, the hero and Recent changes write them.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "less than a minute", "12 min", "2 h 5 min", "3 days 4 h". */
export function formatDuration(ms: number): string {
  if (ms < MIN) return "less than a minute";
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min`;
  const pair = (big: string, rest: number, unit: string) => (rest > 0 ? `${big} ${rest} ${unit}` : big);
  if (ms < DAY) return pair(`${Math.floor(ms / HOUR)} h`, Math.floor((ms % HOUR) / MIN), "min");
  const days = Math.floor(ms / DAY);
  return pair(`${days} ${days === 1 ? "day" : "days"}`, Math.floor((ms % DAY) / HOUR), "h");
}

/** "just now", "20 sec ago", "3 min ago", "2 h ago", "3 days ago". */
export function formatAge(ms: number): string {
  if (ms < 10_000) return "just now";
  if (ms < MIN) return `${Math.floor(ms / 1000)} sec ago`;
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  const days = Math.floor(ms / DAY);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** "Checked 20 sec ago". null = never measured. */
export const checkedText = (checkedAt: number | null, now: number): string =>
  checkedAt == null ? "Not checked yet" : `Checked ${formatAge(now - checkedAt)}`;

/** "14:32", local time. */
export const formatClock = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** "Today", "Yesterday", "Dec 23". */
export function formatDay(at: number, now: number): string {
  const day = new Date(at);
  const today = new Date(now);
  if (day.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "Yesterday";
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
