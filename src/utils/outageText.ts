// "Global is unreachable. Iran still works." One wording for the hero and the notifications, built
// from list names only: users rename and add lists, so no rule here knows a particular one.

import type { ListStatus, Snapshot } from "../types";
import { isUnreachable } from "./status";

/** A sentence whose user-given names stay marked, so each surface can isolate their direction:
 *  the hero with <bdi>, a notification with Unicode isolates (`plain`). */
export type Text = (string | { name: string })[];

export const plain = (text: Text): string =>
  text.map((p) => (typeof p === "string" ? p : `\u2068${p.name}\u2069`)).join("");

/** "A", "A and B", "A, B and 2 more". */
export function joinNames(names: string[]): Text {
  const [a, b] = names.map((name) => ({ name }));
  if (names.length <= 1) return a ? [a] : [];
  if (names.length === 2) return [a, " and ", b];
  return [a, ", ", b, ` and ${names.length - 2} more`];
}

const checkedAt = (lists: ListStatus[]): number[] =>
  lists.flatMap((l) => l.services.flatMap((s) => s.endpoints.map((e) => e.checked_at ?? 0)));

/**
 * When the outage of `down` was seen, on the backend's clock (`checked_at`). An "up" from before that
 * moment says nothing about now. After a round every reading is newer than what started the round, so
 * all of them count.
 */
export const outageSeenAt = (down: ListStatus[], s: Snapshot, afterRound: boolean): number =>
  afterRound ? Math.min(...checkedAt(s.lists)) : Math.max(...checkedAt(down));

/** The list has an "up" host that was checked at or after `since`. */
const worksSince = (l: ListStatus, since: number): boolean =>
  !l.all_down &&
  l.services.some((s) => s.endpoints.some((e) => e.state === "up" && (e.checked_at ?? 0) >= since));

/** A list reads as working, but only from before the outage. */
export const awaitsReading = (lists: ListStatus[], outageAt: number): boolean =>
  lists.some((l) => worksSince(l, 0) && !worksSince(l, outageAt));

/** " Iran still works. Global partly works." for the lists proven to work since `outageAt`, with its
 *  leading space. Empty when there is none. */
export function stillWorks(lists: ListStatus[], outageAt: number): Text {
  const working = lists.filter((l) => worksSince(l, outageAt));
  const partly = (l: ListStatus) =>
    l.services.filter((s) => !isUnreachable(s)).length * 2 < l.services.length;
  const sentence = (group: ListStatus[], how: string): Text =>
    group.length === 0
      ? []
      : [" ", ...joinNames(group.map((l) => l.name)), ` ${how} ${group.length > 1 ? "work" : "works"}.`];
  return [
    ...sentence(working.filter((l) => !partly(l)), "still"),
    ...sentence(working.filter(partly), "partly"),
  ];
}

/** "Global and Work are unreachable. Iran still works." */
export function unreachableText(names: string[], lists: ListStatus[], outageAt: number): Text {
  return [
    ...joinNames(names),
    ` ${names.length > 1 ? "are" : "is"} unreachable.`,
    ...stillWorks(lists, outageAt),
  ];
}
