// A computer's panes grouped by workspace for the list screen. Pure: no DOM, no storage.
import type { Pane, PaneStatus } from "../protocol/messages";

export interface StatusCounts {
  waiting: number;
  working: number;
  done: number;
  idle: number;
}

export interface PaneGroup {
  /** The workspace label, trimmed; "" for panes without one. Two panes with the same key are one group. */
  key: string;
  label: string;
  panes: Pane[];
  counts: StatusCounts;
  /** Number of panes (all statuses). */
  total: number;
  /** The newest `since_ms` in the group; 0 when none is known. */
  newestSince: number;
}

const COUNTED: readonly (keyof StatusCounts)[] = ["waiting", "working", "done", "idle"];

/**
 * Groups by workspace label in order of first appearance (the order the user keeps their
 * workspaces in); panes with no label form one group placed last. Inside a group the panes stay in
 * the order given, or in `within` order when one is passed (the list's attention-first order).
 * A group with a waiting pane does not move.
 */
export function groupPanes(panes: readonly Pane[], within?: (a: Pane, b: Pane) => number): PaneGroup[] {
  const groups = new Map<string, PaneGroup>();
  for (const p of panes) {
    const key = p.ws.trim();
    let g = groups.get(key);
    if (!g) {
      g = { key, label: key, panes: [], counts: { waiting: 0, working: 0, done: 0, idle: 0 }, total: 0, newestSince: 0 };
      groups.set(key, g);
    }
    g.panes.push(p);
    g.total++;
    if ((COUNTED as readonly string[]).includes(p.status)) g.counts[p.status as keyof StatusCounts]++;
    if (p.since_ms > g.newestSince) g.newestSince = p.since_ms;
  }
  const list = [...groups.values()];
  if (within) for (const g of list) g.panes.sort(within);
  const none = list.findIndex((g) => g.key === "");
  if (none >= 0 && none !== list.length - 1) list.push(...list.splice(none, 1));
  return list;
}

/** The non-zero counts in display order, for "1 waiting · 2 working". */
export function summaryParts(c: StatusCounts): { status: PaneStatus; n: number }[] {
  return COUNTED.filter((s) => c[s] > 0).map((s) => ({ status: s, n: c[s] }));
}

// ---- remembering which groups are collapsed -------------------------------------------------

/** One string per (computer, workspace label); the id is a UUID, so it cannot contain the separator. */
export const collapseKey = (desktopId: string, label: string): string => `${desktopId}\u0000${label.trim()}`;

export function toggleCollapsed(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

const MAX_REMEMBERED = 500;

/** What was stored (a JSON array of keys); anything else is an empty set. */
export function parseCollapsed(text: string | null | undefined): Set<string> {
  try {
    const v: unknown = JSON.parse(text ?? "");
    if (!Array.isArray(v)) return new Set();
    return new Set(v.filter((x): x is string => typeof x === "string").slice(0, MAX_REMEMBERED));
  } catch {
    return new Set();
  }
}

export const serializeCollapsed = (set: ReadonlySet<string>): string => JSON.stringify([...set].slice(-MAX_REMEMBERED));
