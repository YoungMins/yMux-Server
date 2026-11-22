import { describe, expect, it } from "vitest";
import type { Pane, PaneStatus } from "../protocol/messages";
import { collapseKey, groupPanes, parseCollapsed, serializeCollapsed, summaryParts, toggleCollapsed } from "./groups";
import { comparePanes } from "./panes";

let n = 0;
const pane = (ws: string, status: PaneStatus = "idle", since_ms = 0, title = `p${++n}`): Pane => ({
  pane: `aaaaaaaa-aaaa-4aaa-8aaa-${String(++n).padStart(12, "0")}`,
  ws,
  title,
  kind: "claude",
  status,
  since_ms,
  queued: 0,
});

describe("groupPanes", () => {
  it("groups by workspace in order of first appearance, keeping the desktop's order inside a group", () => {
    const a1 = pane("alpha", "idle", 0, "a1");
    const b1 = pane("beta", "idle", 0, "b1");
    const a2 = pane("alpha", "idle", 0, "a2");
    const c1 = pane("gamma", "idle", 0, "c1");
    const b2 = pane("beta", "idle", 0, "b2");
    const g = groupPanes([a1, b1, a2, c1, b2]);
    expect(g.map((x) => x.label)).toEqual(["alpha", "beta", "gamma"]);
    expect(g.map((x) => x.panes.map((p) => p.title))).toEqual([["a1", "a2"], ["b1", "b2"], ["c1"]]);
  });
  it("an empty (or blank) label is one group, placed last, with an empty key", () => {
    const g = groupPanes([pane("", "idle", 0, "x"), pane("alpha", "idle", 0, "a"), pane("  ", "idle", 0, "y")]);
    expect(g.map((x) => x.key)).toEqual(["alpha", ""]);
    expect(g[1]!.label).toBe("");
    expect(g[1]!.panes.map((p) => p.title)).toEqual(["x", "y"]);
  });
  it("one workspace is one group", () => {
    expect(groupPanes([pane("w"), pane("w")])).toHaveLength(1);
    expect(groupPanes([pane(""), pane("")])).toHaveLength(1);
    expect(groupPanes([])).toEqual([]);
  });
  it("duplicate labels merge, wherever they appear; case differences stay apart", () => {
    const g = groupPanes([pane("w"), pane("x"), pane("w"), pane("W")]);
    expect(g.map((x) => [x.label, x.panes.length])).toEqual([
      ["w", 2],
      ["x", 1],
      ["W", 1],
    ]);
  });
  it("counts the statuses and takes the newest since", () => {
    const g = groupPanes([pane("w", "waiting", 5000), pane("w", "waiting", 9000), pane("w", "working", 7000), pane("w", "done", 0), pane("w", "idle", 100), pane("w", "none", 0)])[0]!;
    expect(g.counts).toEqual({ waiting: 2, working: 1, done: 1, idle: 1 });
    expect(g.total).toBe(6);
    expect(g.newestSince).toBe(9000);
    expect(groupPanes([pane("w", "idle", 0)])[0]!.newestSince).toBe(0);
  });
  it("a group with a waiting pane does not move: the order is the desktop's", () => {
    const g = groupPanes([pane("a", "idle"), pane("b", "waiting"), pane("c", "working")]);
    expect(g.map((x) => x.label)).toEqual(["a", "b", "c"]);
    expect(g[1]!.counts.waiting).toBe(1);
  });
  it("an optional comparator orders the panes inside each group (attention first), not the groups", () => {
    const done = pane("a", "done", 10, "done");
    const waiting = pane("a", "waiting", 20, "waiting");
    const g = groupPanes([done, pane("b", "idle"), waiting], comparePanes);
    expect(g.map((x) => x.label)).toEqual(["a", "b"]);
    expect(g[0]!.panes.map((p) => p.title)).toEqual(["waiting", "done"]);
  });
});

describe("summaryParts", () => {
  it("lists the non-zero counts: waiting, working, done, idle", () => {
    expect(summaryParts({ waiting: 1, working: 2, done: 0, idle: 3 })).toEqual([
      { status: "waiting", n: 1 },
      { status: "working", n: 2 },
      { status: "idle", n: 3 },
    ]);
    expect(summaryParts({ waiting: 0, working: 0, done: 0, idle: 0 })).toEqual([]);
  });
});

describe("collapsed state", () => {
  it("the key is per computer and workspace label", () => {
    expect(collapseKey("d1", "alpha")).not.toBe(collapseKey("d2", "alpha"));
    expect(collapseKey("d1", "alpha")).not.toBe(collapseKey("d1", "beta"));
    expect(collapseKey("d1", "")).not.toBe(collapseKey("d1", "alpha"));
    expect(collapseKey("d1", "a")).toBe(collapseKey("d1", "a"));
    // no two different (computer, label) pairs collide
    expect(collapseKey("d1", "x:y")).not.toBe(collapseKey("d1:x", "y"));
  });
  it("toggle adds and removes a key without touching the set it was given", () => {
    const s = new Set<string>();
    const on = toggleCollapsed(s, "k");
    expect(on.has("k")).toBe(true);
    expect(s.size).toBe(0);
    expect(toggleCollapsed(on, "k").has("k")).toBe(false);
  });
  it("round-trips through JSON and survives garbage", () => {
    const s = new Set([collapseKey("d1", "a"), collapseKey("d1", "")]);
    expect(parseCollapsed(serializeCollapsed(s))).toEqual(s);
    for (const bad of [null, undefined, "", "nope", "{}", "5", '"x"', "[1,2]"]) {
      const r = parseCollapsed(bad);
      expect(r instanceof Set, String(bad)).toBe(true);
      expect(r.size, String(bad)).toBe(0);
    }
    expect(parseCollapsed('["ok",3,null]')).toEqual(new Set(["ok"]));
    expect(parseCollapsed(JSON.stringify(Array.from({ length: 2000 }, (_, i) => `k${i}`))).size).toBeLessThanOrEqual(500);
  });
});
