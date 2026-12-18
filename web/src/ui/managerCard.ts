// The manager card at the top of a computer's agent list (PROTOCOL.md 5.2, `manager`).
// State and words come from model/manager.ts; this only draws them and sends the commands.
import { t, type Key } from "../i18n";
import { failureKey, managerCard, managerMessage, managerSig, startedOk, type BtnState, type Card, type ManagerAction, type ManagerNotes, type Msg } from "../model/manager";
import { isOnline, type Remote } from "../net/remote";
import type { Cmd } from "../protocol/messages";
import { errorText } from "./common";
import { h } from "./dom";

export interface CardEnv {
  desktopId: string;
  remote: Remote;
  notes: ManagerNotes;
  /** Draw the list again (a command went out, was answered, or a button was armed). */
  refresh: () => void;
  /** Say something to screen readers (one live region for the whole list). */
  announce: (text: string) => void;
  /** Go to the manager's conversation. */
  open: (pane: string) => void;
}

const STATE_KEY: Record<string, Key> = { off: "mgr.state.off", starting: "mgr.state.starting", stalled: "mgr.state.stalled", on: "mgr.state.on", failed: "mgr.state.off" };

const msgText = (m: Msg): string => (m.kind === "key" ? t(m.key) : errorText(m.code));

/** Send one command; the answer (also a late one) goes only into this computer's card. */
function run(env: CardEnv, action: ManagerAction, resume: boolean): void {
  const { desktopId, remote, notes } = env;
  const cmd: Cmd = action === "start" ? { op: "manager", action, resume } : { op: "manager", action };
  const seq = notes.begin(desktopId, action);
  env.refresh();
  const apply = (r: Parameters<typeof managerMessage>[1]): void => {
    const msg = managerMessage(action, r);
    if (!notes.settle(desktopId, seq, msg, managerSig(remote.state.manager), Date.now(), startedOk(r))) return;
    env.announce(msgText(msg));
    env.refresh();
  };
  void remote.request(cmd, { onLate: apply }).then(apply);
}

/** What this computer's card looks like right now. */
export function cardOf(desktopId: string, remote: Remote, notes: ManagerNotes, now: number): Card {
  const s = remote.state;
  return managerCard({
    info: s.manager,
    since: s.managerSince,
    now,
    cap: s.session?.cap ?? null,
    ready: isOnline(s),
    busy: notes.busy(desktopId),
    localStart: notes.localStart(desktopId, managerSig(s.manager)),
  });
}

/** Changes exactly when the clock alone would change what the card shows. */
export function cardStamp(desktopId: string, remote: Remote, notes: ManagerNotes, now: number): string {
  return `${cardOf(desktopId, remote, notes, now).phase}|${notes.armed(desktopId, now) ?? ""}|${notes.message(desktopId, now) ? "m" : ""}`;
}

export function managerCardEl(env: CardEnv): HTMLElement | null {
  const { desktopId, remote, notes } = env;
  const s = remote.state;
  const now = Date.now();
  const card = cardOf(desktopId, remote, notes, now);
  if (!card.show) return null;

  const armed = notes.armed(desktopId, now);
  const btn = (name: string, state: BtnState, cls: string, label: string, onclick: () => void): HTMLElement | null =>
    state === "hidden"
      ? null
      : h("button", { class: `btn ${cls}`, type: "button", disabled: state === "disabled", "data-mgr": `${desktopId}:${name}`, onclick }, label);
  const confirmBtn = (name: "stop" | "stop_all", state: BtnState, label: Key, confirm: Key): HTMLElement | null => {
    const on = armed === name;
    const el = btn(name, state, `btn--danger${on ? " is-armed" : ""}`, t(on ? confirm : label), () => {
      if (notes.tap(desktopId, name, Date.now())) run(env, name, false);
      else {
        env.announce(t(confirm));
        env.refresh();
      }
    });
    return el;
  };

  const stateText = t(STATE_KEY[card.phase]!);
  const note = notes.message(desktopId, now);
  const line =
    card.phase === "failed" ? t(failureKey(card.error)) : card.needsSwitch ? t("mgr.needSwitch") : "";
  const buttons = [
    btn("resume", card.resume, "btn--primary", t("mgr.continue"), () => run(env, "start", true)),
    btn("fresh", card.fresh, "btn--quiet", t("mgr.new"), () => run(env, "start", false)),
    btn("open", card.open, "btn--primary", t("mgr.open"), () => env.open(s.manager!.pane)),
    confirmBtn("stop", card.stop, "mgr.stop", "mgr.stopConfirm"),
    confirmBtn("stop_all", card.stopAll, "mgr.stopAll", "mgr.stopAllConfirm"),
  ].filter((b): b is HTMLElement => b !== null);

  return h(
    "section",
    { class: `mgr mgr--${card.phase}`, "data-desk": desktopId, "data-stamp": cardStamp(desktopId, remote, notes, now), "aria-label": t("mgr.region", { state: stateText }) },
    h("div", { class: "mgr__head" }, h("h2", { class: "mgr__title" }, t("mgr.title")), h("span", { class: "mgr__state" }, stateText)),
    line ? h("p", { class: "mgr__line" }, line) : null,
    note ? h("p", { class: "mgr__line mgr__note" }, msgText(note)) : null,
    buttons.length > 0 ? h("div", { class: "mgr__btns" }, ...buttons) : null,
  );
}
