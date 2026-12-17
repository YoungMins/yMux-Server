import { describe, expect, it } from "vitest";
import type { ChatItem, ReplyResult } from "../protocol/messages";
import { COULD_NOT_CONFIRM, DELIVERED_UNKNOWN, NOT_DELIVERED } from "../protocol/router";
import { connGate, type ConnLike } from "./connGate";
import { groupRows } from "./conversation";
import { isMultiSelect, parseCheckbox } from "./menu";
import { mayFade, nextSendState, offersRetry, refillComposer, trackSend } from "./sendState";
import { groupKey, itemKey, pruneOpen, runningToolId, toggleOpen, toolKeys } from "./toolRows";

describe("parseCheckbox", () => {
  it("reads the box state and strips the brackets", () => {
    expect(parseCheckbox("[ ] 빨강")).toEqual({ checked: false, text: "빨강" });
    for (const mark of ["√", "✔", "✓", "×", "x", "X"]) {
      expect(parseCheckbox(`[${mark}] Blue`), mark).toEqual({ checked: true, text: "Blue" });
    }
  });
  it("is null for a label without a box (Submit, a single-select option)", () => {
    expect(parseCheckbox("Submit answers")).toBeNull();
    expect(parseCheckbox("Type something else")).toBeNull();
    expect(parseCheckbox("[] nope")).toBeNull();
    expect(parseCheckbox("a [ ] later")).toBeNull();
  });
  it("agrees with isMultiSelect", () => {
    const peek = { menu: [{ n: 1, label: "[ ] A", selected: false, input: false }] } as never;
    expect(isMultiSelect(peek)).toBe(true);
  });
});

const item = (id: string, role: ChatItem["role"], text: string): ChatItem => ({ id, role, text, ts: 0 });

describe("tool rows", () => {
  const rows = groupRows([item("1", "user", "go"), item("2", "tool", "Read a"), item("3", "tool", "Bash ls"), item("4", "tool", "")]);

  it("toggles open state without touching the old set", () => {
    const a = new Set<string>();
    const b = toggleOpen(a, itemKey("2"));
    expect(a.size).toBe(0);
    expect(b.has(itemKey("2"))).toBe(true);
    expect(toggleOpen(b, itemKey("2")).has(itemKey("2"))).toBe(false);
  });
  it("keeps a group's key apart from its first row's", () => {
    expect(groupKey("2")).not.toBe(itemKey("2"));
    const open = toggleOpen(new Set(), groupKey("2"));
    expect(open.has(itemKey("2"))).toBe(false);
  });
  it("lists the keys on screen and prunes the rest", () => {
    const keys = toolKeys(rows);
    expect([...keys].sort()).toEqual([groupKey("2"), itemKey("2"), itemKey("3")].sort());
    const open = new Set([groupKey("2"), itemKey("9")]);
    expect([...pruneOpen(open, keys)]).toEqual([groupKey("2")]);
  });
  it("a single named item has no group key", () => {
    expect([...toolKeys(groupRows([item("5", "tool", "Edit x")]))]).toEqual([itemKey("5")]);
  });
  it("the spinner is on the last named tool item, only while working and only at the end", () => {
    expect(runningToolId(rows, true)).toBeNull(); // the newest item has no name: nothing to spin
    expect(runningToolId(groupRows([item("2", "tool", "Read a"), item("3", "tool", "Bash ls")]), true)).toBe("3");
    expect(runningToolId(rows, false)).toBeNull();
    expect(runningToolId(groupRows([item("1", "tool", "Bash"), item("2", "assistant", "done")]), true)).toBeNull();
    expect(runningToolId([], true)).toBeNull();
  });
});

describe("connGate", () => {
  const s = (over: Partial<ConnLike> = {}): ConnLike => ({ link: "online", desktopOnline: true, session: {}, ...over });
  it("enables the composer only when a session is open on a reachable computer", () => {
    expect(connGate(s())).toEqual({ banner: null, canRetry: false, composerEnabled: true });
    expect(connGate(null).composerEnabled).toBe(false);
  });
  it("names the reason and offers Retry while recoverable", () => {
    expect(connGate(s({ link: "offline" }))).toEqual({ banner: "conn.offline", canRetry: true, composerEnabled: false });
    expect(connGate(s({ link: "connecting" })).banner).toBe("conn.connecting");
    expect(connGate(s({ desktopOnline: false })).banner).toBe("conn.desktopOffline");
    expect(connGate(s({ session: null }))).toEqual({ banner: "conn.noSession", canRetry: true, composerEnabled: false });
  });
  it("a removed device cannot retry", () => {
    expect(connGate(s({ link: "removed" }))).toEqual({ banner: "conn.removed", canRetry: false, composerEnabled: false });
  });
});

describe("send state", () => {
  const ok = (): ReplyResult => ({ ok: true, data: {} }) as ReplyResult;
  const bad = (code: string): ReplyResult => ({ ok: false, code });
  const reply = (r: ReplyResult, result: string | null) => ({ kind: "reply", r, result }) as const;

  it("starts, then settles from the result codes", () => {
    expect(nextSendState(null, { kind: "start" })).toBe("sending");
    expect(nextSendState("sending", reply(ok(), "sent"))).toBe("sent");
    expect(nextSendState("sending", reply(ok(), "queued"))).toBe("queued");
    for (const w of ["waiting", "blocked", "refused", "gone", "failed", "missing", null]) {
      expect(nextSendState("sending", reply(ok(), w)), String(w)).toBe("failed");
    }
    expect(nextSendState("sending", reply(bad(NOT_DELIVERED), null))).toBe("failed");
    expect(nextSendState("sending", reply(bad("offline"), null))).toBe("failed");
    expect(nextSendState("sending", { kind: "stopped" })).toBe("failed");
  });
  it("an unknown outcome is unsure, not failed, and has no retry", () => {
    expect(nextSendState("sending", reply(bad(DELIVERED_UNKNOWN), null))).toBe("unsure");
    expect(nextSendState("sending", reply(bad(COULD_NOT_CONFIRM), null))).toBe("unsure");
    expect(offersRetry("unsure")).toBe(false);
    expect(offersRetry("failed")).toBe(true);
  });
  it("a late reply settles an unsure send but never changes a settled one", () => {
    expect(nextSendState("unsure", reply(ok(), "sent"))).toBe("sent");
    expect(nextSendState("unsure", reply(bad(NOT_DELIVERED), null))).toBe("failed");
    expect(nextSendState("sent", reply(bad(NOT_DELIVERED), null))).toBe("sent");
    expect(nextSendState("failed", reply(ok(), "sent"))).toBe("failed");
  });
  it("a new send always starts over", () => {
    expect(nextSendState("failed", { kind: "start" })).toBe("sending");
    expect(nextSendState("sent", { kind: "start" })).toBe("sending");
  });
  it("only a failed or running send stays on screen", () => {
    expect(mayFade("sent")).toBe(true);
    expect(mayFade("queued")).toBe(true);
    expect(mayFade("failed")).toBe(false);
    expect(mayFade("sending")).toBe(false);
  });
});

describe("send tracking", () => {
  const ok = { ok: true, data: {} } as ReplyResult;
  const reply = (result: string) => ({ kind: "reply", r: ok, result }) as const;
  it("a late reply for an older send does not settle the current one", () => {
    let t = trackSend(null, 1, { kind: "start" });
    t = trackSend(t, 2, { kind: "start" });
    expect(trackSend(t, 1, reply("sent"))).toEqual({ id: 2, state: "sending" });
    expect(trackSend(t, 1, { kind: "stopped" })).toEqual({ id: 2, state: "sending" });
    expect(trackSend(t, 2, reply("sent"))).toEqual({ id: 2, state: "sent" });
  });
  it("ignores events when nothing was started", () => {
    expect(trackSend(null, 1, reply("sent"))).toBeNull();
  });
});

describe("refillComposer", () => {
  it("fills an empty composer, keeps typing, and never duplicates", () => {
    expect(refillComposer("", "hello")).toBe("hello");
    expect(refillComposer("  ", "hello")).toBe("hello");
    expect(refillComposer("hello", "hello")).toBe("hello");
    expect(refillComposer("new text", "hello")).toBe("new text\n\nhello");
  });
});