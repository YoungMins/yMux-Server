import { describe, expect, it } from "vitest";
import { LANGS, TABLE } from "../i18n";
import { ARM_MS, MSG_MS, ManagerNotes, STALL_MS, failureKey, isErrorMsg, managerCard, managerMessage, managerSig, startedOk, type CardInput } from "./manager";
import { parseBody, parseListManager, parseManager, validateCmd, type Cmd, type ManagerInfo } from "../protocol/messages";

const PANE = "11111111-1111-4111-8111-111111111111";
const info = (o: Partial<ManagerInfo> = {}): ManagerInfo => ({ state: "off", pane: "", agent: "claude", allowed: true, error: "", ...o });
const base: CardInput = { info: info(), since: 1000, now: 2000, cap: "prompt", ready: true, busy: false, localStart: null };
const card = (o: Partial<CardInput>) => managerCard({ ...base, ...o });

describe("parseManager", () => {
  const raw = { state: "on", pane: PANE, agent: "codex", allowed: true, error: "" };
  it("accepts every valid state", () => {
    expect(parseManager(raw)).toEqual(info({ state: "on", pane: PANE, agent: "codex" }));
    expect(parseManager({ ...raw, state: "off", pane: "" })?.state).toBe("off");
    expect(parseManager({ ...raw, state: "starting", pane: "" })?.state).toBe("starting");
    expect(parseManager({ ...raw, state: "starting" })?.pane).toBe(PANE);
    expect(parseManager({ state: "failed", pane: "", agent: "claude", allowed: false, error: "agent_missing" })?.error).toBe("agent_missing");
  });
  it("ignores the whole object for anything unknown or malformed", () => {
    for (const bad of [
      null,
      "x",
      [],
      { ...raw, state: "paused" },
      { ...raw, agent: "gemini" },
      { ...raw, allowed: "yes" },
      { ...raw, allowed: undefined },
      { ...raw, pane: "not-a-uuid" },
      { ...raw, state: "off" }, // a pane while off
      { ...raw, state: "failed", error: "other" }, // a pane while failed
      { ...raw, error: "other" }, // an error outside failed
      { ...raw, state: "failed", pane: "", error: "path C:\\secret" }, // not a fixed word
    ]) {
      expect(parseManager(bad), JSON.stringify(bad)).toBeNull();
    }
  });
  it("failed with no error word reads as other", () => {
    expect(parseManager({ state: "failed", pane: "", agent: "claude", allowed: true })?.error).toBe("other");
  });
  it("reads the object off a list reply and a panes body; absent means an older desktop", () => {
    expect(parseListManager({ panes: [], manager: raw })?.state).toBe("on");
    expect(parseListManager({ panes: [] })).toBeNull();
    expect(parseListManager(null)).toBeNull();
    const body = parseBody(JSON.stringify({ k: "panes", panes: [], manager: raw }));
    expect(body?.k === "panes" && body.manager?.pane).toBe(PANE);
    const old = parseBody(JSON.stringify({ k: "panes", panes: [] }));
    expect(old?.k === "panes" && old.manager).toBeNull();
    const bad = parseBody(JSON.stringify({ k: "panes", panes: [], manager: { ...raw, state: "??" } }));
    expect(bad?.k === "panes" && bad.manager).toBeNull();
  });
});

describe("manager commands", () => {
  const v = (c: unknown) => validateCmd(c as Cmd);
  it("accept exactly the three shapes", () => {
    expect(v({ op: "manager", action: "start", resume: true })).toBeNull();
    expect(v({ op: "manager", action: "start", resume: false })).toBeNull();
    expect(v({ op: "manager", action: "stop" })).toBeNull();
    expect(v({ op: "manager", action: "stop_all" })).toBeNull();
  });
  it("refuse a missing or non-boolean resume, resume on another action, a pane, and unknown actions", () => {
    for (const bad of [
      { op: "manager", action: "start" },
      { op: "manager", action: "start", resume: "yes" },
      { op: "manager", action: "stop", resume: true },
      { op: "manager", action: "stop_all", resume: false },
      { op: "manager", action: "start", resume: true, pane: PANE },
      { op: "manager", action: "restart" },
      { op: "manager" },
    ]) {
      expect(v(bad), JSON.stringify(bad)).toBe("bad_request");
    }
  });
});

describe("managerCard", () => {
  it("is hidden for an older desktop", () => {
    expect(card({ info: null }).show).toBe(false);
  });
  it("off: Continue (main) and New for a prompt device, nothing else", () => {
    const c = card({});
    expect(c).toMatchObject({ show: true, phase: "off", resume: "enabled", fresh: "enabled", open: "hidden", stop: "hidden", stopAll: "hidden", needsSwitch: false });
  });
  it("off and not allowed: no Start, one line about the switch", () => {
    const c = card({ info: info({ allowed: false }) });
    expect(c).toMatchObject({ resume: "hidden", fresh: "hidden", needsSwitch: true });
  });
  it("a device below prompt sees no Start and no switch hint; below respond no Stop", () => {
    expect(card({ cap: "respond" })).toMatchObject({ resume: "hidden", fresh: "hidden", needsSwitch: false });
    expect(card({ cap: "view", info: info({ allowed: false }) }).needsSwitch).toBe(false);
    const on = info({ state: "on", pane: PANE });
    expect(card({ info: on, cap: "prompt" })).toMatchObject({ open: "enabled", stop: "enabled", stopAll: "enabled" });
    expect(card({ info: on, cap: "respond" })).toMatchObject({ open: "enabled", stop: "enabled", stopAll: "enabled" });
    expect(card({ info: on, cap: "view" })).toMatchObject({ open: "enabled", stop: "hidden", stopAll: "hidden" });
    expect(card({ info: on, cap: null }).stop).toBe("hidden");
  });
  it("on and not allowed: stopping still works", () => {
    expect(card({ info: info({ state: "on", pane: PANE, allowed: false }) })).toMatchObject({ stop: "enabled", stopAll: "enabled", needsSwitch: false });
  });
  it("on with no known pane has no Open", () => {
    expect(card({ info: info({ state: "on" }) }).open).toBe("hidden");
  });
  it("offline or busy: buttons stay but are disabled", () => {
    for (const o of [{ ready: false }, { busy: true }]) {
      expect(card(o)).toMatchObject({ resume: "disabled", fresh: "disabled" });
      expect(card({ ...o, info: info({ state: "on", pane: PANE }) })).toMatchObject({ open: "enabled", stop: "disabled", stopAll: "disabled" });
    }
  });
  it("starting: progress, Start disabled, a pending start can be cancelled (Stop, Stop everything)", () => {
    const c = card({ info: info({ state: "starting" }) });
    expect(c).toMatchObject({ phase: "starting", resume: "disabled", fresh: "disabled", stop: "enabled", stopAll: "enabled", open: "hidden" });
    expect(card({ info: info({ state: "starting" }), cap: "prompt" })).toMatchObject({ stop: "enabled" });
    expect(card({ info: info({ state: "starting" }), cap: "view" })).toMatchObject({ stop: "hidden", stopAll: "hidden" });
    expect(card({ info: info({ state: "starting" }), ready: false })).toMatchObject({ stop: "disabled", stopAll: "disabled" });
  });
  it("failed: the reason and Start again", () => {
    const c = card({ info: info({ state: "failed", error: "tracking" }) });
    expect(c).toMatchObject({ phase: "failed", error: "tracking", resume: "enabled", fresh: "enabled" });
    expect(failureKey(c.error)).toBe("mgr.err.tracking");
    expect(failureKey("agent_missing")).toBe("mgr.err.agent_missing");
    expect(failureKey("workspace_limit")).toBe("mgr.err.workspace_limit");
    expect(failureKey("other")).toBe("mgr.err.other");
    expect(failureKey("")).toBe("mgr.err.other");
  });
  it("starting for 60 s without a change stops claiming progress and allows Stop", () => {
    const starting = info({ state: "starting" });
    expect(card({ info: starting, since: 1000, now: 1000 + STALL_MS - 1 }).phase).toBe("starting");
    const c = card({ info: starting, since: 1000, now: 1000 + STALL_MS });
    expect(c).toMatchObject({ phase: "stalled", resume: "hidden", fresh: "hidden", stop: "enabled", stopAll: "enabled" });
  });
  it("a start answered `starting` while the state still says off reads as starting, and stalls the same way", () => {
    expect(card({ localStart: 1500 }).phase).toBe("starting");
    expect(card({ localStart: 1500, now: 1500 + STALL_MS }).phase).toBe("stalled");
    // a failed card with a start pending drops its old error and disables the buttons
    const f = card({ info: info({ state: "failed", error: "other" }), localStart: 1500 });
    expect(f).toMatchObject({ phase: "starting", error: "", resume: "disabled", fresh: "disabled" });
    // a state that moved on is not overridden
    expect(card({ info: info({ state: "on", pane: PANE }), localStart: 1500 }).phase).toBe("on");
  });
});

const EXPECT: Record<string, Record<string, string>> = {
  start: { starting: "mgr.res.starting", already: "mgr.res.already", off: "mgr.res.off", tracking: "mgr.res.tracking", no_root: "mgr.res.no_root" },
  stop: { stopped: "mgr.res.stopped", none: "mgr.res.none", failed: "mgr.res.stopFailed" },
  stop_all: { stopped: "mgr.res.stopAllStopped", none: "mgr.res.none" },
};

describe("managerMessage", () => {
  const ok = (result: string) => ({ ok: true as const, data: { result } });
  it("has words for every result of every action", () => {
    for (const [action, results] of [
      ["start", ["starting", "already", "off", "tracking", "no_root"]],
      ["stop", ["stopped", "none", "failed"]],
      ["stop_all", ["stopped", "none"]],
    ] as const) {
      for (const r of results) expect(managerMessage(action, ok(r)), `${action}:${r}`).toEqual({ kind: "key", key: EXPECT[action][r] });
    }
  });
  it("a result of another action, an unknown word or a bad shape is a plain failure", () => {
    expect(managerMessage("start", ok("stopped"))).toEqual({ kind: "key", key: "res.failed" });
    expect(managerMessage("stop", ok("starting"))).toEqual({ kind: "key", key: "res.failed" });
    expect(managerMessage("stop", ok("no_root"))).toEqual({ kind: "key", key: "res.failed" }); // start only
    expect(managerMessage("stop_all", ok("no_root"))).toEqual({ kind: "key", key: "res.failed" });
    expect(managerMessage("stop_all", ok("failed"))).toEqual({ kind: "key", key: "res.failed" }); // stop only
    expect(managerMessage("start", ok("failed"))).toEqual({ kind: "key", key: "res.failed" });
    expect(managerMessage("start", ok("whatever"))).toEqual({ kind: "key", key: "res.failed" });
    expect(managerMessage("start", { ok: true, data: null })).toEqual({ kind: "key", key: "res.failed" });
  });
  it("errors pass through as codes (forbidden, timeout, offline); unknown_op means an old desktop", () => {
    for (const code of ["forbidden", "timeout", "offline", "no_session"]) expect(managerMessage("start", { ok: false, code })).toEqual({ kind: "error", code });
    expect(managerMessage("stop", { ok: false, code: "unknown_op" })).toEqual({ kind: "key", key: "mgr.tooOld" });
  });
  it("stop_all stopped never reads as the manager having stopped, in any language", () => {
    const all = managerMessage("stop_all", ok("stopped"));
    const one = managerMessage("stop", ok("stopped"));
    expect(all).not.toEqual(one);
    for (const lang of LANGS) {
      const d = TABLE[lang] as Record<string, string>;
      expect(d["mgr.res.stopAllStopped"], lang).not.toBe(d["mgr.res.stopped"]);
      expect(d["mgr.stopAllConfirm"], lang).not.toBe(d["mgr.stopConfirm"]);
    }
  });
  it("a failed stop and plain failures read as errors; results do not", () => {
    expect(isErrorMsg(managerMessage("stop", ok("failed")))).toBe(true);
    expect(isErrorMsg(managerMessage("stop", ok("nope")))).toBe(true);
    expect(isErrorMsg(managerMessage("stop", { ok: false, code: "timeout" }))).toBe(true);
    expect(isErrorMsg(managerMessage("stop", ok("stopped")))).toBe(false);
    expect(isErrorMsg(managerMessage("start", ok("no_root")))).toBe(false);
  });
  it("startedOk is true only for `starting`", () => {
    expect(startedOk(ok("starting"))).toBe(true);
    expect(startedOk(ok("already"))).toBe(false);
    expect(startedOk(ok("no_root"))).toBe(false); // no optimistic starting after it
    expect(startedOk({ ok: false, code: "timeout" })).toBe(false);
  });
});

describe("ManagerNotes", () => {
  const A = "desk-a";
  const B = "desk-b";
  const sigOff = managerSig(info());
  const msg = { kind: "key", key: "mgr.res.starting" } as const;

  it("a reply writes only into the computer that was asked", () => {
    const n = new ManagerNotes();
    const sa = n.begin(A, "start");
    expect(n.busy(A)).toBe(true);
    expect(n.busy(B)).toBe(false);
    expect(n.settle(A, sa, msg, sigOff, 5000)).toBe(true);
    expect(n.message(A, 5000)).toEqual(msg);
    expect(n.message(B, 5000)).toBeNull();
    expect(n.busy(A)).toBe(false);
  });
  it("a late reply of an older command never overwrites a newer one", () => {
    const n = new ManagerNotes();
    const s1 = n.begin(A, "stop");
    n.settle(A, s1, { kind: "error", code: "delivered_unknown" }, sigOff, 1);
    const s2 = n.begin(A, "start");
    expect(n.settle(A, s1, { kind: "key", key: "mgr.res.stopped" }, sigOff, 2)).toBe(false);
    expect(n.message(A, 3)).toBeNull();
    expect(n.busy(A)).toBe(true);
    expect(n.settle(A, s2, msg, sigOff, 3)).toBe(true);
  });
  it("a late reply of the newest command does replace its provisional message", () => {
    const n = new ManagerNotes();
    const s = n.begin(A, "stop");
    n.settle(A, s, { kind: "error", code: "delivered_unknown" }, sigOff, 1);
    expect(n.settle(A, s, { kind: "key", key: "mgr.res.stopped" }, sigOff, 2)).toBe(true);
    expect(n.message(A, 3)).toEqual({ kind: "key", key: "mgr.res.stopped" });
  });
  it("a reply for a computer that was forgotten is dropped", () => {
    const n = new ManagerNotes();
    const s = n.begin(A, "start");
    n.prune([B]);
    expect(n.settle(A, s, msg, sigOff, 1)).toBe(false);
    expect(n.message(A, 2)).toBeNull();
  });
  it("a message fades after a while", () => {
    const n = new ManagerNotes();
    n.settle(A, n.begin(A, "stop"), msg, sigOff, 1000);
    expect(n.message(A, 1000 + MSG_MS - 1)).toEqual(msg);
    expect(n.message(A, 1000 + MSG_MS)).toBeNull();
  });
  it("a local start belongs to the card state it was recorded for", () => {
    const n = new ManagerNotes();
    const s = n.begin(A, "start");
    n.settle(A, s, msg, sigOff, 4000, true);
    expect(n.localStart(A, sigOff)).toBe(4000);
    const sigOn = managerSig(info({ state: "on", pane: PANE }));
    expect(n.localStart(A, sigOn)).toBeNull();
  });
  it("Stop needs a second tap on the same button within the window", () => {
    const n = new ManagerNotes();
    expect(n.tap(A, "stop", 0)).toBe(false);
    expect(n.armed(A, 10)).toBe("stop");
    expect(n.tap(A, "stop_all", 20)).toBe(false); // another button re-arms
    expect(n.tap(A, "stop_all", 30)).toBe(true);
    expect(n.armed(A, 40)).toBeNull();
    expect(n.tap(A, "stop", 100)).toBe(false);
    expect(n.armed(A, 100 + ARM_MS)).toBeNull();
    expect(n.tap(A, "stop", 100 + ARM_MS)).toBe(false); // too late: arms again
    expect(n.armed(B, 0)).toBeNull(); // computers are independent
  });
  it("outlives a list view: the same notes keep a pending start and take its reply", () => {
    const n = new ManagerNotes(); // the app context holds one; a view that is rebuilt reads the same one
    const s = n.begin(A, "start");
    expect(n.busy(A)).toBe(true); // a rebuilt view still sees the start in flight
    expect(n.settle(A, s, msg, sigOff, 10, true)).toBe(true);
    expect(n.localStart(A, sigOff)).toBe(10);
  });
  it("settling the same answer twice announces once", () => {
    const n = new ManagerNotes();
    const s = n.begin(A, "start");
    expect(n.settle(A, s, msg, sigOff, 1, true)).toBe(true);
    expect(n.settle(A, s, msg, sigOff, 2, true)).toBe(false);
    expect(n.localStart(A, sigOff)).toBe(1);
    // a different late answer still replaces the provisional one
    expect(n.settle(A, s, { kind: "key", key: "mgr.res.already" }, sigOff, 3)).toBe(true);
  });
  it("no_root ends the optimistic starting state", () => {
    const n = new ManagerNotes();
    const s = n.begin(A, "start");
    n.settle(A, s, managerMessage("start", { ok: true, data: { result: "starting" } }), sigOff, 10, true);
    expect(n.localStart(A, sigOff)).toBe(10);
    const s2 = n.begin(A, "start");
    n.settle(A, s2, managerMessage("start", { ok: true, data: { result: "no_root" } }), sigOff, 20, startedOk({ ok: true, data: { result: "no_root" } }));
    expect(n.localStart(A, sigOff)).toBeNull();
    expect(n.message(A, 21)).toEqual({ kind: "key", key: "mgr.res.no_root" });
  });
  it("announces starting -> on and starting -> failed once each, nothing else", () => {
    const n = new ManagerNotes();
    expect(n.finished(A, "off")).toBeNull();
    expect(n.finished(A, "starting")).toBeNull();
    expect(n.finished(A, "starting")).toBeNull();
    expect(n.finished(A, "on")).toBe("on");
    expect(n.finished(A, "on")).toBeNull();
    n.finished(A, "off");
    n.finished(A, "starting");
    expect(n.finished(A, "stalled")).toBeNull();
    expect(n.finished(A, "failed")).toBe("failed");
    expect(n.finished(A, "failed")).toBeNull();
    expect(n.finished(B, "on")).toBeNull(); // a card first seen already running says nothing
    n.finished(A, "off");
    expect(n.finished(A, "on")).toBeNull(); // not preceded by starting
  });
  it("any of the four buttons can be armed", () => {
    const n = new ManagerNotes();
    expect(n.tap(A, "resume", 0)).toBe(false);
    expect(n.armed(A, 1)).toBe("resume");
    expect(n.tap(A, "fresh", 2)).toBe(false);
    expect(n.tap(A, "fresh", 3)).toBe(true);
  });
});