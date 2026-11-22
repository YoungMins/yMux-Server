// Version strings shown to the user (display only). Pure.
import { parseVersion } from "../protocol/messages";

/**
 * True when this page and the server are both known and are not the same: the page was cached
 * from another release (a stale service worker), so closing and reopening the app updates it.
 * Nothing is said when either is missing or malformed.
 */
export function pageDiffersFromServer(page: unknown, server: unknown): boolean {
  const p = parseVersion(page);
  const s = parseVersion(server);
  return p !== undefined && s !== undefined && p !== s;
}

/** The server version a set of connections agrees on (the first valid one); undefined when none sent one. */
export function firstVersion(list: readonly (string | undefined)[]): string | undefined {
  for (const v of list) {
    const ok = parseVersion(v);
    if (ok !== undefined) return ok;
  }
  return undefined;
}
