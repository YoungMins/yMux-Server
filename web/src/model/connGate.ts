// What the connection allows the conversation screen to do. No DOM.
import type { Key } from "../i18n";

export interface ConnLike {
  link: "connecting" | "online" | "offline" | "removed";
  desktopOnline: boolean;
  session: unknown | null;
}

export interface ConnGate {
  /** The pinned banner's text key; null when all is well. */
  banner: Key | null;
  /** A Retry button next to the banner (reconnect now). Not for a removed device: only pairing again helps. */
  canRetry: boolean;
  composerEnabled: boolean;
}

export function connGate(s: ConnLike | null): ConnGate {
  if (!s) return { banner: null, canRetry: false, composerEnabled: false };
  if (s.link === "removed") return { banner: "conn.removed", canRetry: false, composerEnabled: false };
  if (s.link === "connecting") return { banner: "conn.connecting", canRetry: true, composerEnabled: false };
  if (s.link === "offline") return { banner: "conn.offline", canRetry: true, composerEnabled: false };
  if (!s.desktopOnline) return { banner: "conn.desktopOffline", canRetry: true, composerEnabled: false };
  if (!s.session) return { banner: "conn.noSession", canRetry: true, composerEnabled: false };
  return { banner: null, canRetry: false, composerEnabled: true };
}
