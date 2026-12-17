// Pure model of the answer buttons: each button carries the exact `answer` command built from
// the peek response that rendered it, so a tap can never borrow the `menu_id` of a later peek.
import { MAX_ANSWER_N, MAX_FILL_CHARS, capAllows, startsWithBang, type Cap, type Cmd, type MenuOption, type Peek } from "../protocol/messages";

export type ChoiceNote = "input" | "range";

export interface Choice {
  option: MenuOption;
  /** Why the desktop cannot take this answer remotely, else null. */
  note: ChoiceNote | null;
  disabled: boolean;
  /** Present for answerable options only. */
  cmd: Cmd | null;
}

export function menuChoices(paneId: string, peek: Peek | null, canRespond: boolean, busy: boolean): Choice[] {
  if (!peek) return [];
  return peek.menu.map((option) => {
    const note: ChoiceNote | null = option.input ? "input" : option.n < 1 || option.n > MAX_ANSWER_N ? "range" : null;
    const answerable = note === null && peek.menuId !== "";
    return {
      option,
      note,
      disabled: !canRespond || busy || !answerable,
      cmd: answerable
        ? { op: "answer", pane: paneId, n: option.n, label: option.label, menu_id: peek.menuId }
        : null,
    };
  });
}

/** The options to render: with the field shown, the free-text row is the field itself, not a button. */
export const visibleChoices = (choices: readonly Choice[], fillOn: boolean): Choice[] =>
  fillOn ? choices.filter((c) => c.note !== "input") : [...choices];

/** The field's placeholder: the free-text row's own text (without its number's dot or trailing stop), else null. */
export function fillPlaceholderText(choices: readonly Choice[]): string | null {
  const label = choices.find((c) => c.note === "input")?.option.label.replace(/[\s.…。]+$/u, "").trim();
  return label ? label : null;
}

export type FillProblem = "blank" | "long" | "digit" | "bang";

/** Why the desktop would refuse this text for `fill` (mirrors its rules), else null. */
export function fillProblem(text: string): FillProblem | null {
  const t = text.trim();
  if (t === "") return "blank";
  if (text.length > MAX_FILL_CHARS) return "long";
  if (/^[0-9]/.test(t)) return "digit";
  if (startsWithBang(text)) return "bang";
  return null;
}

/** A typed draft belongs to one pane AND one question: another question never inherits it. */
export const fillDraftKey = (paneKey: string, question: readonly string[]): string => `${paneKey}\u0000${question.join("\n")}`;

export interface FillField {
  /** The `fill` command for this text; null while the text has a problem or there is no menu id. */
  cmd: Cmd | null;
  problem: FillProblem | null;
  disabled: boolean;
}

/**
 * The type-your-own-answer field under the options. It exists only when `peek` reports `fill`, the
 * peek has a menu id and the device may prompt; the command carries the id of the peek that showed it.
 */
export function fillField(paneId: string, peek: Peek | null, cap: Cap | null | undefined, busy: boolean, text: string): FillField | null {
  if (!peek || peek.fill !== true || peek.menuId === "" || !capAllows(cap, "prompt")) return null;
  const problem = fillProblem(text);
  return {
    cmd: problem === null ? { op: "fill", pane: paneId, menu_id: peek.menuId, text: text.trim() } : null,
    problem,
    disabled: busy || problem !== null,
  };
}

const CHECK_BOX = /^\[[ ✔✓√×xX]\]/;

/** Whether the menu's options carry check boxes (a multi-select question). */
export const isMultiSelect = (peek: Peek | null): boolean => !!peek && peek.menu.some((o) => CHECK_BOX.test(o.label));

export interface BoxLabel {
  checked: boolean;
  /** The label without its `[ ]` / `[√]` prefix. */
  text: string;
}

/** The check box a multi-select option label starts with, else null. Any mark inside the brackets means ticked. */
export function parseCheckbox(label: string): BoxLabel | null {
  const m = CHECK_BOX.exec(label);
  if (!m) return null;
  return { checked: m[0][1] !== " ", text: label.slice(m[0].length).trim() };
}

export interface FormSteps {
  /** The `form` command for each step the desktop offers now; null when it does not (or there is no menu id). */
  back: Cmd | null;
  next: Cmd | null;
  disabled: boolean;
  /** `none`: a form is up but neither step is offered (a text row, the last question, or an unsettled screen: the cause is not known); `multi`: options carry check boxes. */
  hint: "multi" | "none" | null;
}

/**
 * The next/back buttons under a question form. They exist only when `peek` reports `form`; each
 * carries the `menu_id` of the peek that showed it, exactly like an answer button.
 */
export function formSteps(paneId: string, peek: Peek | null, canRespond: boolean, busy: boolean): FormSteps | null {
  const form = peek?.form;
  if (!peek || !form) return null;
  const cmd = (action: "next" | "back"): Cmd | null =>
    peek.menuId !== "" && form[action] ? { op: "form", pane: paneId, menu_id: peek.menuId, action } : null;
  const next = cmd("next");
  const back = cmd("back");
  const hint = !form.next && !form.back ? "none" : isMultiSelect(peek) ? "multi" : null;
  return { back, next, disabled: !canRespond || busy, hint };
}
