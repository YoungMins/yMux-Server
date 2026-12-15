import { describe, expect, it } from "vitest";
import type { Peek } from "../protocol/messages";
import { formSteps, menuChoices } from "./menu";

const PANE = "01234567-89ab-4cde-8f01-23456789abcd";
const peek = (over: Partial<Peek> = {}): Peek => ({
  lines: [],
  menu: [
    { n: 1, label: "[ ] Red", selected: true, input: false },
    { n: 2, label: "[✔] Blue", selected: false, input: false },
  ],
  menuId: "m1",
  question: ["Pick colours"],
  blocked: null,
  status: "waiting",
  ...over,
});

describe("formSteps", () => {
  it("is absent when peek does not report a form (an older desktop)", () => {
    expect(formSteps(PANE, peek(), true, false)).toBeNull();
    expect(formSteps(PANE, null, true, false)).toBeNull();
  });
  it("buttons appear only with their flag and carry the peek's menu_id", () => {
    const s = formSteps(PANE, peek({ form: { next: true, back: false } }), true, false)!;
    expect(s.next).toEqual({ op: "form", pane: PANE, menu_id: "m1", action: "next" });
    expect(s.back).toBeNull();
    expect(s.hint).toBe("multi");
    const both = formSteps(PANE, peek({ form: { next: true, back: true } }), true, false)!;
    expect(both.back).toEqual({ op: "form", pane: PANE, menu_id: "m1", action: "back" });
  });
  it("both flags off shows a neutral hint (the cause is not known) and no buttons", () => {
    const s = formSteps(PANE, peek({ form: { next: false, back: false } }), true, false)!;
    expect(s.next).toBeNull();
    expect(s.back).toBeNull();
    expect(s.hint).toBe("none");
  });
  it("no menu id means no command", () => {
    const s = formSteps(PANE, peek({ menuId: "", form: { next: true, back: true } }), true, false)!;
    expect(s.next).toBeNull();
    expect(s.back).toBeNull();
  });
  it("is disabled without the respond capability and while a write runs", () => {
    expect(formSteps(PANE, peek({ form: { next: true, back: true } }), false, false)!.disabled).toBe(true);
    expect(formSteps(PANE, peek({ form: { next: true, back: true } }), true, true)!.disabled).toBe(true);
    expect(formSteps(PANE, peek({ form: { next: true, back: true } }), true, false)!.disabled).toBe(false);
  });
  it("the answer buttons are unchanged by the form flags", () => {
    const c = menuChoices(PANE, peek({ form: { next: true, back: true } }), true, false);
    expect(c.map((x) => x.cmd?.op)).toEqual(["answer", "answer"]);
  });
});