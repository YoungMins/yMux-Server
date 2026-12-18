// The manager card of one computer (PROTOCOL.md 5.2, `manager`): which buttons and words to show,
// what each result says, and the per-computer notes that late replies write into. Pure.
import type { Key } from "../i18n";
import {
  MANAGER_START_RESULTS,
  MANAGER_STOP_ALL_RESULTS,
  MANAGER_STOP_RESULTS,
  capAllows,
  type Cap,
  type ManagerInfo,
  type ReplyResult,
} from "../protocol/messages";

/** A `starting` that has not changed for this long no longer claims progress. */
export const STALL_MS = 60_000;
/** A result message stays this long (or until the next command). */
export const MSG_MS = 8000;
/** Stop and Stop everything ask a second tap within this long. */
export const ARM_MS = 3000;

export type BtnState = "hidden" | "disabled" | "enabled";
export type Phase = "off" | "starting" | "stalled" | "on" | "failed";
export type ManagerAction = "start" | "stop" | "stop_all";
/** The buttons that ask for a second tap. */
export type ArmKey = "resume" | "fresh" | "stop" | "stop_all";

/** Changes whenever anything the card shows changes; a note or a local start belongs to one value of it. */
export const managerSig = (m: ManagerInfo | null): string =>
  m ? `${m.state}|${m.pane}|${m.agent}|${m.allowed}|${m.error}` : "";

export interface CardInput {
  info: ManagerInfo | null;
  /** When `info` last changed (epoch ms). */
  since: number;
  now: number;
  cap: Cap | null;
  /** Online with a session: commands can run. */
  ready: boolean;
  /** A manager command of this computer is in flight. */
  busy: boolean;
  /** When a `starting` reply arrived while `info` was still the same (epoch ms), else null. */
  localStart: number | null;
}

export interface Card {
  show: boolean;
  phase: Phase;
  /** "Continue last conversation" (resume:true) and "New conversation" (resume:false). */
  resume: BtnState;
  fresh: BtnState;
  open: BtnState;
  stop: BtnState;
  stopAll: BtnState;
  /** One line telling where to allow starting from the phone (Settings > Remote server on the PC). */
  needsSwitch: boolean;
  error: ManagerInfo["error"];
}

const HIDDEN: Card = { show: false, phase: "off", resume: "hidden", fresh: "hidden", open: "hidden", stop: "hidden", stopAll: "hidden", needsSwitch: false, error: "" };

export function managerCard(a: CardInput): Card {
  const m = a.info;
  if (!m) return HIDDEN;
  let phase: Phase = m.state;
  let since = a.since;
  if ((m.state === "off" || m.state === "failed") && a.localStart !== null) {
    phase = "starting";
    since = a.localStart;
  }
  if (phase === "starting" && a.now - since >= STALL_MS) phase = "stalled";
  const idle = a.ready && !a.busy;
  const gate = (ok: boolean, live = idle): BtnState => (ok ? (live ? "enabled" : "disabled") : "hidden");
  const canStart = capAllows(a.cap, "prompt") && m.allowed;
  const canStop = capAllows(a.cap, "respond");
  const startable = phase === "off" || phase === "failed";
  return {
    show: true,
    phase,
    resume: startable ? gate(canStart) : phase === "starting" ? gate(canStart, false) : "hidden",
    fresh: startable ? gate(canStart) : phase === "starting" ? gate(canStart, false) : "hidden",
    open: phase === "on" && m.pane !== "" ? "enabled" : "hidden",
    // a pending start can be cancelled too
    stop: phase === "on" || phase === "starting" || phase === "stalled" ? gate(canStop) : "hidden",
    stopAll: phase === "on" || phase === "starting" || phase === "stalled" ? gate(canStop) : "hidden",
    needsSwitch: startable && !m.allowed && capAllows(a.cap, "prompt"),
    error: phase === "failed" ? m.error || "other" : "",
  };
}

export type Msg = { kind: "key"; key: Key } | { kind: "error"; code: string };

const RESULT_KEY: Record<ManagerAction, Record<string, Key>> = {
  start: { starting: "mgr.res.starting", already: "mgr.res.already", off: "mgr.res.off", tracking: "mgr.res.tracking", no_root: "mgr.res.no_root" },
  stop: { stopped: "mgr.res.stopped", none: "mgr.res.none", failed: "mgr.res.stopFailed" },
  // not "Manager stopped": a running manager only gets Escape and stays on
  stop_all: { stopped: "mgr.res.stopAllStopped", none: "mgr.res.none" },
};

/** The words for one reply: a result word of that action, else an error code, else a plain failure. */
export function managerMessage(action: ManagerAction, r: ReplyResult): Msg {
  if (!r.ok) return r.code === "unknown_op" ? { kind: "key", key: "mgr.tooOld" } : { kind: "error", code: r.code };
  const word = (r.data as { result?: unknown } | null)?.result;
  const allowed: readonly string[] = action === "start" ? MANAGER_START_RESULTS : action === "stop" ? MANAGER_STOP_RESULTS : MANAGER_STOP_ALL_RESULTS;
  return typeof word === "string" && allowed.includes(word) ? { kind: "key", key: RESULT_KEY[action][word]! } : { kind: "key", key: "res.failed" };
}

/** Messages that report something that went wrong (drawn as an error). */
export const isErrorMsg = (m: Msg): boolean => m.kind === "error" || m.key === "res.failed" || m.key === "mgr.res.stopFailed";

/** True when the reply says a start is under way. */
export const startedOk = (r: ReplyResult): boolean => r.ok && (r.data as { result?: unknown } | null)?.result === "starting";

export const failureKey = (e: ManagerInfo["error"] | ""): Key =>
  e === "tracking" ? "mgr.err.tracking" : e === "agent_missing" ? "mgr.err.agent_missing" : e === "workspace_limit" ? "mgr.err.workspace_limit" : "mgr.err.other";

interface Note {
  seq: number;
  pending: ManagerAction | null;
  msg: Msg | null;
  /** When the message was recorded (epoch ms). */
  at: number;
  /** The card's `managerSig` when `localStart` was recorded. */
  sig: string;
  localStart: number | null;
  armed: { which: ArmKey; at: number } | null;
  /** The last phase the card was drawn in, for announcing a start that finished. */
  phase: Phase | null;
}

/**
 * Per-computer state of the card, keyed by desktop id, so a reply (even a late one) only ever writes
 * into the card of the computer that was asked, and only if no newer command was issued there since.
 */
export class ManagerNotes {
  private m = new Map<string, Note>();
  private subs = new Set<(say: string | null) => void>();

  /** The list views draw from these notes; one that is rebuilt subscribes anew. Returns the unsubscribe. */
  subscribe(fn: (say: string | null) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  /** Something changed (`say` null) or a line for screen readers; every live list view hears it. */
  emit(say: string | null): void {
    for (const fn of [...this.subs]) fn(say);
  }

  private note(id: string): Note {
    let n = this.m.get(id);
    if (!n) {
      n = { seq: 0, pending: null, msg: null, at: 0, sig: "", localStart: null, armed: null, phase: null };
      this.m.set(id, n);
    }
    return n;
  }

  /** A command goes out: returns its token. */
  begin(id: string, action: ManagerAction): number {
    const n = this.note(id);
    n.seq++;
    n.pending = action;
    n.msg = null;
    n.armed = null;
    return n.seq;
  }

  /** The reply (or a late one) for token `seq`; ignored unless it is still the newest command of this computer. */
  settle(id: string, seq: number, msg: Msg, sig: string, now: number, started = false): boolean {
    const n = this.m.get(id);
    if (!n || n.seq !== seq) return false;
    // the same answer twice (a late copy after the first) changes nothing and is announced once
    if (n.pending === null && n.msg && JSON.stringify(n.msg) === JSON.stringify(msg)) return false;
    n.pending = null;
    n.msg = msg;
    n.at = now;
    n.sig = sig;
    n.localStart = started ? now : null;
    return true;
  }

  busy(id: string): boolean {
    return this.m.get(id)?.pending != null;
  }

  /** The message to show: the newest command's result, for MSG_MS. */
  message(id: string, now: number): Msg | null {
    const n = this.m.get(id);
    return n && n.msg && now - n.at < MSG_MS ? n.msg : null;
  }

  localStart(id: string, sig: string): number | null {
    const n = this.m.get(id);
    return n && n.sig === sig ? n.localStart : null;
  }

  /** First tap arms (returns false), a second tap of the same button within ARM_MS confirms (true). */
  tap(id: string, which: ArmKey, now: number): boolean {
    const n = this.note(id);
    if (n.armed && n.armed.which === which && now - n.armed.at < ARM_MS) {
      n.armed = null;
      return true;
    }
    n.armed = { which, at: now };
    return false;
  }

  armed(id: string, now: number): ArmKey | null {
    const a = this.m.get(id)?.armed;
    return a && now - a.at < ARM_MS ? a.which : null;
  }

  disarm(id: string): void {
    const n = this.m.get(id);
    if (n) n.armed = null;
  }

  /**
   * The card was drawn in `phase`: "on" or "failed" when a start (starting or stalled before) just
   * finished, once; otherwise null.
   */
  finished(id: string, phase: Phase): "on" | "failed" | null {
    const n = this.note(id);
    const was = n.phase;
    n.phase = phase;
    return (was === "starting" || was === "stalled") && (phase === "on" || phase === "failed") ? phase : null;
  }

  /** Forget computers that are no longer paired. */
  prune(keep: Iterable<string>): void {
    const k = new Set(keep);
    for (const id of [...this.m.keys()]) if (!k.has(id)) this.m.delete(id);
  }
}
