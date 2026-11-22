// Which desktops answered `unknown_op` to `chat`, and until when that is believed. Pure.
// A desktop that was updated since gets a new session, so the entry is forgotten then and the next
// poll asks again: the phone starts showing the conversation without closing the page.

/** desktop id -> the session id (or "" when there was none) in which it said `unknown_op`. */
export type NoChat = Map<string, string>;

export const markNoChat = (m: NoChat, desktopId: string, session: string | null): void => {
  m.set(desktopId, session ?? "");
};

/**
 * Whether `chat` is still known to be unsupported by this desktop. The answer holds only for the
 * session it was given in; with no session right now nothing is learned, so the entry is kept.
 */
export function noChatNow(m: NoChat, desktopId: string, session: string | null): boolean {
  const at = m.get(desktopId);
  if (at === undefined) return false;
  if (session === null || session === at) return true;
  m.delete(desktopId);
  return false;
}
