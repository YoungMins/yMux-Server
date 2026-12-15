// Files attached to a prompt (PROTOCOL.md 5.2, `file`). Pure: no DOM, no clock of its own.
//
// A file goes up in parts of exactly FILE_PART_BYTES (the last may be shorter), read from the file
// one slice at a time (never the whole file), paced at UPLOAD_PARTS_PER_SEC with at most
// MAX_UPLOAD_INFLIGHT parts in flight. The desktop names the part it wants next: a part that
// arrives ahead of it stores nothing and answers `more`/`next`, so after any such answer (or a
// `busy`) the window is drained and sending resumes from the desktop's `next`.
import { b64uEncode } from "../protocol/encoding";
import { FILE_PART_BYTES, parseFileReply, type Cmd, type ReplyResult } from "../protocol/messages";
import { NOT_DELIVERED } from "../protocol/router";
import { MAX_BUSY_RETRIES, MAX_RESTARTS, MAX_SOFT_RETRIES, MAX_UPLOAD_INFLIGHT } from "./upload";
import type { Sliceable } from "./sha256";

export const filePartCount = (size: number): number => Math.ceil(size / FILE_PART_BYTES);

export type FileFailReason = "off" | "full" | "invalid" | "gone" | "refused" | "busy" | "unsupported" | "forbidden" | "cancelled" | "error";

export type FileOutcome = { ok: true; name: string; size: number } | { ok: false; reason: FileFailReason; code?: string };

/** Whether a retry of the same file may name the same id: not after the desktop dropped or refused that upload. */
export const keepFileIdAfter = (out: Extract<FileOutcome, { ok: false }>): boolean =>
  out.reason !== "gone" && out.reason !== "invalid" && out.reason !== "refused";

export interface FileJob {
  /** The id the prompt will name; minted by this page. */
  id: string;
  file: Sliceable;
  /** The name on the phone (the desktop cleans it). */
  name: string;
  /** b64u of SHA-256 of the whole file. */
  sha256: string;
}

export interface FileDeps {
  request: (cmd: Cmd) => Promise<ReplyResult>;
  /** Resolves when the next part may go (rate limit). */
  pace: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  cancelled: () => boolean;
  /** `sent` parts of `total` are known to be in. */
  onProgress?: (sent: number, total: number) => void;
  maxInflight?: number;
}

const SOFT_CODES: readonly string[] = ["timeout", "session_changed", "no_session", "offline", "desktop_offline", "bad_session", "expired", NOT_DELIVERED];
const BUSY_BASE_MS = 250;
const SOFT_BASE_MS = 500;
const BACKOFF_CAP_MS = 4000;
const backoff = (base: number, n: number): number => Math.min(BACKOFF_CAP_MS, base * 2 ** (n - 1));

export const fileCancelCmd = (id: string): Cmd => ({ op: "file", file: id, cancel: true });

/**
 * Sends one file and returns what the desktop made of it. Part 0 goes alone (so `off` and
 * `refused` cost one part), then up to `maxInflight` parts at a time; resumes from the part the
 * desktop names, backs off on `busy`, restarts once on `gone`, stops at the first answer that
 * says no. On cancel it tells the desktop to drop the staging.
 */
export async function runFileUpload(job: FileJob, deps: FileDeps): Promise<FileOutcome> {
  const size = job.file.size;
  const parts = filePartCount(size);
  const window = Math.max(1, Math.min(deps.maxInflight ?? MAX_UPLOAD_INFLIGHT, MAX_UPLOAD_INFLIGHT));
  let nextSend = 0;
  let desktopNext = 0;
  let epoch = 0;
  let restarts = 0;
  let busy = 0;
  let soft = 0;
  let rewind = false;
  let started = false;
  let answers = 0;
  const maxAnswers = parts * 3 + 20;
  let failure: FileOutcome | null = null;
  let finished: FileOutcome | null = null;
  const inflight = new Set<Promise<void>>();

  const fail = (reason: FileFailReason, code?: string): void => {
    failure ??= code === undefined ? { ok: false, reason } : { ok: false, reason, code };
  };

  const handle = async (idx: number, at: number, r: ReplyResult): Promise<void> => {
    if (failure || finished) return;
    if (!r.ok) {
      if (at !== epoch) return;
      rewind = true;
      if (r.code === "busy") {
        if (++busy > MAX_BUSY_RETRIES) return fail("busy", r.code);
        await deps.sleep(backoff(BUSY_BASE_MS, busy));
      } else if (r.code === "unknown_op") fail("unsupported", r.code);
      else if (r.code === "forbidden") fail("forbidden", r.code);
      else if (SOFT_CODES.includes(r.code) && ++soft <= MAX_SOFT_RETRIES) await deps.sleep(backoff(SOFT_BASE_MS, soft));
      else fail("error", r.code);
      return;
    }
    busy = 0;
    soft = 0;
    if (++answers > maxAnswers) return fail("error", "no_progress");
    const reply = parseFileReply(r.data);
    if (!reply) return fail("error", "bad_reply");
    switch (reply.result) {
      case "more":
        if (at !== epoch) return;
        if (reply.next >= parts) return fail("invalid");
        started = true;
        if (reply.next > desktopNext) desktopNext = reply.next;
        // the part was not taken (it was ahead of `next`, or a duplicate): drain, then resend from `next`
        if (reply.next <= idx) rewind = true;
        else if (nextSend < desktopNext) nextSend = desktopNext;
        deps.onProgress?.(desktopNext, parts);
        return;
      case "done":
        deps.onProgress?.(parts, parts);
        finished = { ok: true, name: reply.name, size: reply.size };
        return;
      case "gone":
        if (at !== epoch) return;
        if (++restarts > MAX_RESTARTS) return fail("gone");
        epoch++;
        desktopNext = 0;
        started = false;
        rewind = true;
        deps.onProgress?.(0, parts);
        return;
      default:
        return fail(reply.result);
    }
  };

  const sendOne = async (idx: number, at: number): Promise<void> => {
    let r: ReplyResult;
    try {
      const data = new Uint8Array(await job.file.slice(idx * FILE_PART_BYTES, Math.min(size, (idx + 1) * FILE_PART_BYTES)).arrayBuffer());
      r = await deps.request({ op: "file", file: job.id, idx, size, sha256: job.sha256, name: job.name, data: b64uEncode(data) });
    } catch {
      r = { ok: false, code: "read_failed" };
    }
    await handle(idx, at, r);
  };

  while (!failure && !finished && !deps.cancelled()) {
    if (rewind && inflight.size === 0) {
      nextSend = desktopNext;
      rewind = false;
    }
    const room = started ? window : 1;
    if (!rewind && inflight.size < room && nextSend < parts) {
      await deps.pace();
      if (failure || finished || deps.cancelled()) break;
      if (rewind) continue;
      const idx = nextSend++;
      const p: Promise<void> = sendOne(idx, epoch).finally(() => inflight.delete(p));
      inflight.add(p);
      continue;
    }
    if (inflight.size === 0) {
      // everything was sent and nothing says `done`: ask again for the part the desktop wants
      if (nextSend >= parts) {
        if (++answers > maxAnswers) fail("error", "no_progress");
        nextSend = Math.min(desktopNext, parts - 1);
        rewind = false;
      }
      continue;
    }
    await Promise.race(inflight);
  }
  await Promise.allSettled([...inflight]);

  if (finished) return finished;
  if (failure) return failure;
  // cancelled: the desktop drops the staging and its data (its answer, `gone`, is not needed)
  // not awaited: a dead link must not hold the composer (the desktop also drops it after 300 s idle)
  void deps.request(fileCancelCmd(job.id)).catch(() => undefined);
  return { ok: false, reason: "cancelled" };
}