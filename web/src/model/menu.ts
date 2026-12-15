// Pure model of the answer buttons: each button carries the exact `answer` command built from
// the peek response that rendered it, so a tap can never borrow the `menu_id` of a later peek.
import { MAX_ANSWER_N, type Cmd, type MenuOption, type Peek } from "../protocol/messages";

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

export interface FormSteps {
  /** The `form` command for each step the desktop offers now; null when it does not (or there is no menu id). */
  back: Cmd | null;
  next: Cmd | null;
  disabled: boolean;
  /** `none`: a form is up but neither step is offered (a text row, the last question, or an unsettled screen: the cause is not known); `multi`: options carry check boxes. */
  hint: "multi" | "none" | null;
}

const CHECK_BOX = /^\[[ ✔✓√×xX]\]/;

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
  const hint = !form.next && !form.back ? "none" : peek.menu.some((o) => CHECK_BOX.test(o.label)) ? "multi" : null;
  return { back, next, disabled: !canRespond || busy, hint };
}
