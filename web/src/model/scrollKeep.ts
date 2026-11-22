// Keeping the reader's place when something in the conversation changes height (a picture loads).
// Pure: positions are screen coordinates read by the caller after the change.

/**
 * One height observation of a tile. An element that is not in the page (or has no height) is not
 * "0 px tall": its remembered height is dropped, so that when it comes back (older messages loaded
 * again) the first measurement is a fresh start, not growth from 0 that would be scrolled away.
 */
export function trackHeight(prev: number | null, now: number, connected: boolean): { height: number | null; change: { before: number; after: number } | null } {
  if (!connected || !(now > 0)) return { height: null, change: null };
  if (prev === null || prev === now) return { height: now, change: null };
  return { height: now, change: { before: prev, after: now } };
}

export type ScrollFix = { to: "bottom" } | { by: number } | null;

/**
 * `before`/`after`: the tile's height around the change. `tileTop`: its top edge after the change
 * (its own resize does not move its top). `viewTop`: the top edge of the scrolling area.
 *  - reading at the bottom: stay at the bottom;
 *  - the tile lay wholly above the view: everything the reader sees moved by the height change, so
 *    scroll by the same amount;
 *  - a tile in or below the view pushes only what is below it: nothing to do.
 */
export function scrollCorrection(a: { stick: boolean; before: number; after: number; tileTop: number; viewTop: number }): ScrollFix {
  const delta = a.after - a.before;
  if (delta === 0) return null;
  if (a.stick) return { to: "bottom" };
  return a.tileTop + a.before <= a.viewTop ? { by: delta } : null;
}
