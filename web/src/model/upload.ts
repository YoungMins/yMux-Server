// Pictures attached to a prompt (PROTOCOL.md 5.2, `upload`). Pure: no DOM, no clock of its own.
//
// A picture goes up in parts of exactly UPLOAD_PART_BYTES (the last may be shorter), one request at
// a time (so never more than MAX_UPLOAD_INFLIGHT in flight), paced at UPLOAD_PARTS_PER_SEC. The
// desktop names the part it wants next, which is what makes a resume or a repeated part harmless.
import { b64uEncode } from "../protocol/encoding";
import {
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  UPLOAD_PART_BYTES,
  parseUploadReply,
  type Cmd,
  type ReplyResult,
} from "../protocol/messages";
import { NOT_DELIVERED } from "../protocol/router";
import { throttleMs } from "./chatSchedule";
import { promptConsumed } from "./chat";

export const UPLOAD_PARTS_PER_SEC = 8;
/** An upload is one request at a time; this is the ceiling the protocol review asked for. */
export const MAX_UPLOAD_INFLIGHT = 3;
/** The long edge of an attached picture after downscaling, in pixels. */
export const MAX_EDGE = 2048;
export const JPEG_QUALITY = 0.85;

const BUSY_BASE_MS = 250;
const SOFT_BASE_MS = 500;
const BACKOFF_CAP_MS = 4000;
export const MAX_BUSY_RETRIES = 8;
export const MAX_SOFT_RETRIES = 5;
/** `gone` (staging expired) restarts a picture this many times. */
export const MAX_RESTARTS = 1;

export const partCount = (size: number): number => Math.ceil(size / UPLOAD_PART_BYTES);

/** Part `idx` of `bytes`: exactly UPLOAD_PART_BYTES long, except the last. */
export const partBytes = (bytes: Uint8Array, idx: number): Uint8Array => bytes.subarray(idx * UPLOAD_PART_BYTES, (idx + 1) * UPLOAD_PART_BYTES);

/** 16 random bytes as b64u: 22 characters of [A-Za-z0-9_-], within the 16..32 the desktop accepts. */
export const newUploadId = (): string => b64uEncode(crypto.getRandomValues(new Uint8Array(16)));

/** The size after scaling so that the long edge is at most `max`; never scaled up. */
export function fitSize(w: number, h: number, max = MAX_EDGE): { w: number; h: number } {
  const scale = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

/** Allows at most `max` parts per second; the returned function resolves when the next may go. */
export function makePacer(now: () => number, sleep: (ms: number) => Promise<void>, max = UPLOAD_PARTS_PER_SEC): () => Promise<void> {
  const sentAt: number[] = [];
  return async () => {
    for (;;) {
      const wait = throttleMs(sentAt, now(), max);
      if (wait <= 0) break;
      await sleep(wait);
    }
    sentAt.push(now());
  };
}

export type UploadFailReason = "off" | "full" | "invalid" | "gone" | "busy" | "unsupported" | "forbidden" | "cancelled" | "error";

export type UploadOutcome =
  | { ok: true; type: "image/jpeg" | "image/png"; width: number; height: number }
  | { ok: false; reason: UploadFailReason; code?: string };

/** Whether a retry of the same picture may name the same id: not after the desktop dropped or refused that upload. */
export const keepIdAfter = (out: Extract<UploadOutcome, { ok: false }>): boolean => out.reason !== "gone" && out.reason !== "invalid";

export interface UploadJob {
  /** The id the prompt will name; minted by this page. */
  id: string;
  bytes: Uint8Array;
  /** b64u of SHA-256 of `bytes`. */
  sha256: string;
}

export interface UploadDeps {
  request: (cmd: Cmd) => Promise<ReplyResult>;
  /** Resolves when the next part may go (rate limit). */
  pace: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  cancelled: () => boolean;
  /** `sent` parts of `total` are known to be in. */
  onProgress?: (sent: number, total: number) => void;
}

/** Replies that say nothing about the picture: the link or the session was not there; ask again. */
const SOFT_CODES: readonly string[] = ["timeout", "session_changed", "no_session", "offline", "desktop_offline", "bad_session", "expired", NOT_DELIVERED];

const backoff = (base: number, n: number): number => Math.min(BACKOFF_CAP_MS, base * 2 ** (n - 1));

/**
 * Sends one picture and returns what the desktop made of it. Resumes from the part the desktop
 * names, backs off on `busy`, restarts once on `gone`, and stops at the first answer that says no.
 */
export async function runUpload(job: UploadJob, deps: UploadDeps): Promise<UploadOutcome> {
  const size = job.bytes.length;
  const parts = partCount(size);
  const cancel: UploadOutcome = { ok: false, reason: "cancelled" };
  let idx = 0;
  let restarts = 0;
  let busy = 0;
  let soft = 0;
  // a desktop that keeps answering `more` without getting anywhere is not followed forever
  let answers = 0;
  const maxAnswers = parts * 3 + 20;
  for (;;) {
    if (deps.cancelled()) return cancel;
    await deps.pace();
    if (deps.cancelled()) return cancel;
    const r = await deps.request({
      op: "upload",
      upload: job.id,
      idx,
      size,
      sha256: job.sha256,
      data: b64uEncode(partBytes(job.bytes, idx)),
    });
    if (deps.cancelled()) return cancel;
    if (!r.ok) {
      if (r.code === "busy") {
        if (++busy > MAX_BUSY_RETRIES) return { ok: false, reason: "busy", code: r.code };
        await deps.sleep(backoff(BUSY_BASE_MS, busy));
        continue;
      }
      if (r.code === "unknown_op") return { ok: false, reason: "unsupported", code: r.code };
      if (r.code === "forbidden") return { ok: false, reason: "forbidden", code: r.code };
      if (SOFT_CODES.includes(r.code) && ++soft <= MAX_SOFT_RETRIES) {
        await deps.sleep(backoff(SOFT_BASE_MS, soft));
        continue;
      }
      return { ok: false, reason: "error", code: r.code };
    }
    busy = 0;
    soft = 0;
    if (++answers > maxAnswers) return { ok: false, reason: "error", code: "no_progress" };
    const reply = parseUploadReply(r.data);
    if (!reply) return { ok: false, reason: "error", code: "bad_reply" };
    switch (reply.result) {
      case "more":
        if (reply.next >= parts) return { ok: false, reason: "invalid" };
        idx = reply.next;
        deps.onProgress?.(idx, parts);
        break;
      case "done":
        deps.onProgress?.(parts, parts);
        return { ok: true, type: reply.type, width: reply.width, height: reply.height };
      case "gone":
        if (++restarts > MAX_RESTARTS) return { ok: false, reason: "gone" };
        idx = 0;
        deps.onProgress?.(0, parts);
        break;
      default:
        return { ok: false, reason: reply.result };
    }
  }
}

/** The `prompt` command: `images` and `files` appear only when there are some, so an old desktop never sees the fields. */
export function promptCmd(pane: string, text: string, queue: boolean, ids: readonly string[], fileIds: readonly string[] = []): Cmd {
  const base = { op: "prompt" as const, pane, text, queue: ids.length > 0 || fileIds.length > 0 ? false : queue };
  return {
    ...base,
    ...(ids.length > 0 ? { images: ids.slice(0, MAX_PROMPT_IMAGES) } : {}),
    ...(fileIds.length > 0 ? { files: fileIds.slice(0, MAX_PROMPT_FILES) } : {}),
  };
}

/** Codes of a failed `prompt` that say the command never reached the desktop's agent. */
const NOT_SENT_CODES: readonly string[] = [NOT_DELIVERED, "no_session", "session_changed", "offline", "bad_request"];

/**
 * What a `prompt` reply means for the composer: `consumed` = the text (and the pictures) are
 * done with; `ids` = whether the upload ids may be named again. An id is single use, so it is
 * kept only while the prompt certainly did not use it (waiting, blocked, gone, refused, not
 * delivered); `missing` and anything unknown forget it, and the pictures are uploaded again.
 */
export function afterPrompt(r: ReplyResult, result: string | null): { consumed: boolean; ids: "keep" | "forget" } {
  const consumed = promptConsumed(r, result);
  if (r.ok) return { consumed, ids: result !== null && ["waiting", "blocked", "gone", "refused"].includes(result) ? "keep" : "forget" };
  return { consumed, ids: NOT_SENT_CODES.includes(r.code) ? "keep" : "forget" };
}
