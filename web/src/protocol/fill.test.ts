import { describe, expect, it } from "vitest";
import type { Peek } from "./messages";
import { MAX_FILL_CHARS, parseFillReply, parsePeekData, validateCmd } from "./messages";
import { fillDraftKey, fillField, fillProblem } from "../model/menu";

describe("fillDraftKey", () => {
  it("separates panes and questions, and is stable for the same question", () => {
    expect(fillDraftKey("p1", ["How long?"])).toBe(fillDraftKey("p1", ["How long?"]));
    expect(fillDraftKey("p1", ["How long?"])).not.toBe(fillDraftKey("p1", ["Which colour?"]));
    expect(fillDraftKey("p1", ["How long?"])).not.toBe(fillDraftKey("p2", ["How long?"]));
    expect(fillDraftKey("p1", ["a", "b"])).not.toBe(fillDraftKey("p1", ["a b"]));
  });
});

const PANE = "01234567-89ab-4cde-8f01-23456789abcd";
const base = { lines: [], menu: [], menu_id: "m1", question: [], blocked: null, status: "waiting" };
const peek = (over: Partial<Peek> = {}): Peek => ({
  lines: [],
  menu: [
    { n: 1, label: "Red", selected: true, input: false },
    { n: 2, label: "Type something", selected: false, input: true },
  ],
  menuId: "m1",
  question: ["Pick"],
  blocked: null,
  status: "waiting",
  fill: true,
  ...over,
});

describe("fill command", () => {
  it("validates pane, menu id and text", () => {
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "m1", text: "three days" })).toBeNull();
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "m1", text: "x".repeat(MAX_FILL_CHARS) })).toBeNull();
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "m1", text: "x".repeat(MAX_FILL_CHARS + 1) })).toBe("bad_request");
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "m1", text: "" })).toBe("bad_request");
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "m1", text: "   " })).toBe("bad_request");
    expect(validateCmd({ op: "fill", pane: PANE, menu_id: "", text: "a" })).toBe("bad_request");
    expect(validateCmd({ op: "fill", pane: "x", menu_id: "m1", text: "a" })).toBe("bad_request");
  });
  it("peek keeps `fill` only when it is exactly true", () => {
    expect(parsePeekData({ ...base, fill: true })?.fill).toBe(true);
    expect(parsePeekData({ ...base, fill: "yes" })).not.toHaveProperty("fill");
    expect(parsePeekData({ ...base, fill: 1 })).not.toHaveProperty("fill");
    expect(parsePeekData({ ...base, fill: false })).not.toHaveProperty("fill");
    expect(parsePeekData(base)).not.toHaveProperty("fill");
  });
  it("the reply carries one of six result words", () => {
    for (const w of ["sent", "typed", "stale", "gone", "failed", "refused"]) expect(parseFillReply({ result: w })).toBe(w);
    expect(parseFillReply({ result: "queued" })).toBeNull();
    expect(parseFillReply({ result: 1 })).toBeNull();
    expect(parseFillReply(null)).toBeNull();
    expect(parseFillReply({})).toBeNull();
  });
});

describe("fillProblem", () => {
  it("mirrors the desktop rules", () => {
    expect(fillProblem("")).toBe("blank");
    expect(fillProblem("  \t")).toBe("blank");
    expect(fillProblem("x".repeat(MAX_FILL_CHARS + 1))).toBe("long");
    expect(fillProblem("3 days")).toBe("digit");
    expect(fillProblem("  3 days")).toBe("digit");
    expect(fillProblem("!ls")).toBe("bang");
    expect(fillProblem("  ! ls")).toBe("bang");
    expect(fillProblem("three days")).toBeNull();
    expect(fillProblem("a!")).toBeNull();
  });
});

describe("fillField", () => {
  it("exists only with peek.fill, a menu id and the prompt capability", () => {
    expect(fillField(PANE, peek(), "prompt", false, "hi")).not.toBeNull();
    expect(fillField(PANE, peek({ fill: undefined }), "prompt", false, "hi")).toBeNull();
    expect(fillField(PANE, peek({ menuId: "" }), "prompt", false, "hi")).toBeNull();
    expect(fillField(PANE, peek(), "respond", false, "hi")).toBeNull();
    expect(fillField(PANE, peek(), "view", false, "hi")).toBeNull();
    expect(fillField(PANE, null, "prompt", false, "hi")).toBeNull();
  });
  it("carries the peek's menu id and the trimmed text", () => {
    expect(fillField(PANE, peek(), "prompt", false, " three days ")!.cmd).toEqual({ op: "fill", pane: PANE, menu_id: "m1", text: "three days" });
  });
  it("has no command and is disabled for a bad text or while a write runs", () => {
    const bad = fillField(PANE, peek(), "prompt", false, "7 days")!;
    expect(bad.cmd).toBeNull();
    expect(bad.problem).toBe("digit");
    expect(bad.disabled).toBe(true);
    expect(fillField(PANE, peek(), "prompt", false, "!x")!.problem).toBe("bang");
    expect(fillField(PANE, peek(), "prompt", true, "ok")!.disabled).toBe(true);
    expect(fillField(PANE, peek(), "prompt", false, "ok")!.disabled).toBe(false);
  });
});
