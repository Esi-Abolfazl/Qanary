// "Global is unreachable. Iran still works." One wording for the hero and the notifications, built
// from list names only: users rename and add lists, so no rule here knows a particular one.

import type { ListStatus } from "../types";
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

/** " Iran still works." for the lists that do, with its leading space. Empty when none does. */
export function stillWorks(lists: ListStatus[]): Text {
  const working = lists.filter(
    (l) => !l.all_down && l.services.some((s) => s.endpoints.some((e) => e.state === "up")),
  );
  if (working.length === 0) return [];
  const partly = working.some(
    (l) => l.services.filter((s) => !isUnreachable(s)).length * 2 < l.services.length,
  );
  const verb = working.length > 1 ? "work" : "works";
  return [" ", ...joinNames(working.map((l) => l.name)), ` ${partly ? "partly" : "still"} ${verb}.`];
}

/** "Global and Work are unreachable. Iran still works." */
export function unreachableText(names: string[], lists: ListStatus[]): Text {
  return [
    ...joinNames(names),
    ` ${names.length > 1 ? "are" : "is"} unreachable.`,
    ...stillWorks(lists),
  ];
}
