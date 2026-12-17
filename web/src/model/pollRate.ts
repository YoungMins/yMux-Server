// How often the open conversation asks for news. Pure. The desktop answers at most 5 `chat` per
// device per second (PROTOCOL.md); one a second while the agent works stays far under it, and every
// soft failure (busy, timeout) slows the loop down along the same ladder that holds back requests.
import { softBackoffMs } from "./conversation";

export const POLL_IDLE_MS = 2000;
export const POLL_WORKING_MS = 1000;

export function chatPollMs(a: { status: string; softFails: number; hidden: boolean }): number {
  const base = a.status === "working" && !a.hidden ? POLL_WORKING_MS : POLL_IDLE_MS;
  return a.softFails > 0 ? Math.max(base, softBackoffMs(a.softFails)) : base;
}
