// Pure state of the collapsible tool rows: which are open, which one is still running.
import type { Row } from "./conversation";

/** Open state is keyed apart for a group header and for a single row, so one id never opens both. */
export const itemKey = (id: string): string => `i:${id}`;
export const groupKey = (firstId: string): string => `g:${firstId}`;

/** A new set with `key` flipped; the old one is left alone. */
export function toggleOpen(open: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(open);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** The tool rows a render holds: a key per named item, and one per group of two or more. */
export function toolKeys(rows: readonly Row[]): Set<string> {
  const keys = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "tools") continue;
    const named = r.items.filter((it) => it.text !== "");
    if (named.length > 1) keys.add(groupKey(r.items[0]!.id));
    for (const it of named) keys.add(itemKey(it.id));
  }
  return keys;
}

/** Only keys still on screen stay open. */
export function pruneOpen(open: ReadonlySet<string>, live: ReadonlySet<string>): Set<string> {
  return new Set([...open].filter((k) => live.has(k)));
}

/**
 * The one tool item that shows a spinner: the newest item of the conversation, only while the agent works and the
 * conversation ends with tool items (anything after them means they are done).
 */
export function runningToolId(rows: readonly Row[], working: boolean): string | null {
  if (!working) return null;
  const last = rows[rows.length - 1];
  if (!last || last.kind !== "tools") return null;
  const newest = last.items[last.items.length - 1];
  return newest && newest.text !== "" ? newest.id : null;
}
