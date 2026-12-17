// The state of the message just sent from this screen, from the `prompt` command's result codes.
import type { ReplyResult } from "../protocol/messages";
import { COULD_NOT_CONFIRM, DELIVERED_UNKNOWN } from "../protocol/router";

/** `unsure`: the desktop may have accepted it (delivered with the result unknown); never offered for a retry. */
export type SendState = "sending" | "sent" | "queued" | "unsure" | "failed";

export type SendEvent =
  | { kind: "start" }
  /** The `prompt` reply (also a late one that settles an unconfirmed send); `result` is its parsed result word. */
  | { kind: "reply"; r: ReplyResult; result: string | null }
  /** Stopped before the prompt went out (an upload failed, no connection). */
  | { kind: "stopped" };

function fromReply(r: ReplyResult, result: string | null): SendState {
  if (r.ok) return result === "sent" ? "sent" : result === "queued" ? "queued" : "failed";
  return r.code === DELIVERED_UNKNOWN || r.code === COULD_NOT_CONFIRM ? "unsure" : "failed";
}

/** A new send starts over; a settled one never changes, except that a late reply may settle an unsure one. */
export function nextSendState(cur: SendState | null, ev: SendEvent): SendState | null {
  if (ev.kind === "start") return "sending";
  if (cur !== null && cur !== "sending" && cur !== "unsure") return cur;
  return ev.kind === "stopped" ? "failed" : fromReply(ev.r, ev.result);
}

/** Only a failed send offers a retry (which re-fills the composer; nothing is ever sent again by itself). */
export const offersRetry = (s: SendState | null): boolean => s === "failed";

/** A failed state stays until the user acts; the others may fade. */
export const mayFade = (s: SendState | null): boolean => s !== "failed" && s !== "sending";
