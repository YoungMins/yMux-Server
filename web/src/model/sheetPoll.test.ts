import { describe, expect, it } from "vitest";
import { CLAMP_CHARS, handleGesture, needsClamp, noSheet, sheetCollapse, sheetExpand, sheetObserve, sheetToggle } from "./questionSheet";
import { POLL_IDLE_MS, POLL_WORKING_MS, chatPollMs } from "./pollRate";
import { pinDecision } from "./pinDecision";
import { SOFT_BACKOFF_MS } from "./conversation";

describe("question sheet state", () => {
  it("starts expanded for the first question", () => {
    const s = sheetObserve(noSheet, "m1", "Q A");
    expect(s).toEqual({ menuId: "m1", content: "Q A", collapsed: false, epoch: 0 });
  });
  it("stays collapsed across polls with the same menu id", () => {
    let s = sheetObserve(noSheet, "m1", "Q A");
    s = sheetCollapse(s);
    expect(sheetObserve(s, "m1", "Q A")).toBe(s);
    expect(sheetObserve(s, "m1", "Q A").collapsed).toBe(true);
  });
  it("auto-expands when a new question (new id, new content) appears", () => {
    let s = sheetCollapse(sheetObserve(noSheet, "m1", "Q A"));
    s = sheetObserve(s, "m2", "Q B");
    expect(s).toEqual({ menuId: "m2", content: "Q B", collapsed: false, epoch: 0 });
  });
  it("a re-minted id for the same question does not re-expand", () => {
    const s = sheetCollapse(sheetObserve(noSheet, "m1", "Q A"));
    const next = sheetObserve(s, "m2", "Q A");
    expect(next.collapsed).toBe(true);
    expect(next.menuId).toBe("m2");
  });
  it("an identical question that is a NEW prompt (epoch moved) expands; a re-minted id in the same epoch does not", () => {
    let s = sheetCollapse(sheetObserve(noSheet, "m1", "Q A", 0));
    expect(sheetObserve(s, "m2", "Q A", 0).collapsed).toBe(true);
    s = sheetObserve(s, "m2", "Q A", 1);
    expect(s).toEqual({ menuId: "m2", content: "Q A", collapsed: false, epoch: 1 });
    // the gap itself carries the epoch too
    const gone = sheetObserve(sheetCollapse(s), null, "", 2);
    expect(gone.menuId).toBe("");
    expect(sheetObserve(gone, "m3", "Q A", 2).collapsed).toBe(false);
  });
  it("forgets the menu when none is up, then expands the next one", () => {
    let s = sheetCollapse(sheetObserve(noSheet, "m1", "Q A"));
    s = sheetObserve(s, null, "");
    expect(s).toEqual(noSheet);
    expect(sheetObserve(s, "m3", "Q A").collapsed).toBe(false);
  });
  it("collapse, expand and toggle are idempotent where they should be", () => {
    const s = sheetObserve(noSheet, "m1", "x");
    expect(sheetExpand(s)).toBe(s);
    const c = sheetCollapse(s);
    expect(sheetCollapse(c)).toBe(c);
    expect(sheetToggle(c).collapsed).toBe(false);
    expect(sheetToggle(s).collapsed).toBe(true);
  });
  it("reads handle gestures", () => {
    expect(handleGesture(60)).toBe("collapse");
    expect(handleGesture(-60)).toBe("expand");
    expect(handleGesture(2)).toBe("toggle");
    expect(handleGesture(20)).toBe("none");
  });
  it("clamps long questions only", () => {
    expect(needsClamp(["Short?"])).toBe(false);
    expect(needsClamp(["a", "b", "c", "d"])).toBe(true);
    expect(needsClamp(["x".repeat(CLAMP_CHARS + 1)])).toBe(true);
  });
});

describe("chat poll rate", () => {
  it("polls faster while working, normally otherwise", () => {
    expect(chatPollMs({ status: "working", softFails: 0, hidden: false })).toBe(POLL_WORKING_MS);
    for (const status of ["idle", "done", "waiting", "none"]) expect(chatPollMs({ status, softFails: 0, hidden: false })).toBe(POLL_IDLE_MS);
    expect(chatPollMs({ status: "working", softFails: 0, hidden: true })).toBe(POLL_IDLE_MS);
  });
  it("stays well under 5 per second", () => {
    expect(1000 / POLL_WORKING_MS).toBeLessThanOrEqual(2);
  });
  it("backs off on busy and never speeds up", () => {
    expect(chatPollMs({ status: "working", softFails: 1, hidden: false })).toBe(SOFT_BACKOFF_MS[0]);
    expect(chatPollMs({ status: "working", softFails: 3, hidden: false })).toBe(SOFT_BACKOFF_MS[2]);
    expect(chatPollMs({ status: "idle", softFails: 9, hidden: false })).toBe(SOFT_BACKOFF_MS[3]);
  });
});

describe("scroll pin decision", () => {
  it("pins when at the bottom and something arrived or grew", () => {
    expect(pinDecision({ atBottom: true, added: 1, grew: false, unseen: 3 })).toEqual({ pin: true, pill: false, unseen: 0 });
    expect(pinDecision({ atBottom: true, added: 0, grew: true, unseen: 0 }).pin).toBe(true);
    expect(pinDecision({ atBottom: true, added: 0, grew: false, unseen: 0 }).pin).toBe(false);
  });
  it("never yanks a reader who scrolled up: it counts and shows the pill", () => {
    expect(pinDecision({ atBottom: false, added: 2, grew: false, unseen: 1 })).toEqual({ pin: false, pill: true, unseen: 3 });
    expect(pinDecision({ atBottom: false, added: 0, grew: true, unseen: 0 })).toEqual({ pin: false, pill: true, unseen: 0 });
  });
  it("shows nothing when nothing changed", () => {
    expect(pinDecision({ atBottom: false, added: 0, grew: false, unseen: 0 }).pill).toBe(false);
  });
});
