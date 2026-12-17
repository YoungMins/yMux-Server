// What to do with the view when the conversation was redrawn after a poll. Pure.

export interface PinInput {
  /** The reader was at the bottom before the redraw. */
  atBottom: boolean;
  /** Items that were not shown before (forward growth only). */
  added: number;
  /** The newest item's text grew (an assistant message still being written). */
  grew: boolean;
  /** "New messages" already counted while the reader was away. */
  unseen: number;
}

export interface PinResult {
  /** Scroll to the bottom (smoothly). */
  pin: boolean;
  /** Show the "new messages" pill. */
  pill: boolean;
  unseen: number;
}

export function pinDecision(a: PinInput): PinResult {
  if (a.atBottom) return { pin: a.added > 0 || a.grew, pill: false, unseen: 0 };
  const unseen = a.unseen + a.added;
  return { pin: false, pill: unseen > 0 || a.grew, unseen };
}

