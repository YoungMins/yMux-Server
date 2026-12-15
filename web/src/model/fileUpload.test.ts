import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64uDecode, b64uEncode } from "../protocol/encoding";
import { FILE_PART_BYTES, FILE_SIZE_MAX, type Cmd, type ReplyResult } from "../protocol/messages";
import { filePartCount, keepFileIdAfter, runFileUpload, type FileDeps, type FileJob } from "./fileUpload";

const ID = "abcdefghijklmnop_-ABCD";
const P = FILE_PART_BYTES;
const bytesOf = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 13 + 5) & 255);
const shaOf = (b: Uint8Array): string => b64uEncode(new Uint8Array(createHash("sha256").update(b).digest()));

/** A file that records every slice it was asked for (so "never the whole file" can be checked). */
function source(b: Uint8Array) {
  const slices: [number, number][] = [];
  return {
    slices,
    file: {
      size: b.length,
      slice: (s: number, e: number) => {
        slices.push([s, e]);
        return { arrayBuffer: async () => b.slice(s, e).buffer as ArrayBuffer };
      },
    },
  };
}
const job = (b: Uint8Array, over: Partial<FileJob> = {}): FileJob & { slices: [number, number][] } => {
  const s = source(b);
  return { id: ID, file: s.file, name: "clip.mp4", sha256: shaOf(b), slices: s.slices, ...over };
};
type FileCmd = Extract<Cmd, { op: "file"; idx: number }>;
const more = (next: number): ReplyResult => ({ ok: true, data: { result: "more", next } });
const done = (size: number): ReplyResult => ({ ok: true, data: { result: "done", name: "clip.mp4", size } });
const res = (result: string): ReplyResult => ({ ok: true, data: { result } });

/** A desktop that behaves as PROTOCOL.md says: in-order append, ahead = `more`/`next`, `done` after the last. */
function desktop(total: number, opts: { busyAt?: Set<number>; goneOnce?: boolean } = {}) {
  const parts = filePartCount(total);
  let next = 0;
  let gave = false;
  const got: number[] = [];
  const bytes: Uint8Array[] = [];
  return {
    got,
    bytes,
    answer: (cmd: FileCmd): ReplyResult => {
      if (opts.goneOnce && cmd.idx === 2 && !gave) {
        gave = true;
        next = 0;
        bytes.length = 0;
        return res("gone");
      }
      if (opts.busyAt?.delete(cmd.idx)) return { ok: false, code: "busy" };
      if (cmd.idx === next) {
        bytes[cmd.idx] = b64uDecode(cmd.data)!;
        got.push(cmd.idx);
        next++;
        return next >= parts ? done(total) : more(next);
      }
      if (cmd.idx > next && next === 0) return res("gone");
      if (cmd.idx < next) return next >= parts ? done(total) : more(next);
      return more(next);
    },
  };
}

function harness(answer: (cmd: FileCmd, n: number) => ReplyResult, over: Partial<FileDeps> = {}) {
  const sent: FileCmd[] = [];
  const cancels: Cmd[] = [];
  let live = 0;
  let peak = 0;
  const sleeps: number[] = [];
  const progress: number[] = [];
  const deps: FileDeps = {
    request: async (cmd) => {
      if (cmd.op !== "file") throw new Error("only file");
      if ("cancel" in cmd) {
        cancels.push(cmd);
        return res("gone");
      }
      sent.push(cmd);
      live++;
      peak = Math.max(peak, live);
      await Promise.resolve();
      await Promise.resolve();
      live--;
      return answer(cmd, sent.length);
    },
    pace: async () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    cancelled: () => false,
    onProgress: (s) => progress.push(s),
    ...over,
  };
  return { deps, sent, cancels, sleeps, progress, peak: () => peak };
}

describe("file parts", () => {
  it("counts 98304-byte parts up to 2134 for 200 MiB", () => {
    expect(filePartCount(1)).toBe(1);
    expect(filePartCount(P)).toBe(1);
    expect(filePartCount(P + 1)).toBe(2);
    expect(filePartCount(FILE_SIZE_MAX)).toBe(2134);
  });
});

describe("runFileUpload", () => {
  it("sends every part in order, reads only part-sized slices and ends with done", async () => {
    const b = bytesOf(P * 5 + 17);
    const j = job(b);
    const d = desktop(b.length);
    const h = harness(d.answer);
    const out = await runFileUpload(j, h.deps);
    expect(out).toEqual({ ok: true, name: "clip.mp4", size: b.length });
    const glued = new Uint8Array(b.length);
    d.bytes.forEach((p, i) => glued.set(p, i * P));
    expect(glued).toEqual(b);
    expect(j.slices.every(([s, e]) => e - s <= P)).toBe(true);
    expect(j.slices.some(([s, e]) => s === 0 && e === b.length)).toBe(false);
    expect(h.sent.every((c) => c.name === "clip.mp4" && c.size === b.length && c.sha256 === j.sha256)).toBe(true);
  });
  it("sends part 0 alone, then keeps at most 3 parts in flight", async () => {
    const b = bytesOf(P * 10);
    const h = harness(desktop(b.length).answer);
    let firstWindow = -1;
    const base = h.deps.request;
    h.deps.request = async (c) => {
      if (firstWindow < 0 && c.op === "file" && "idx" in c && c.idx === 1) firstWindow = h.sent.length;
      return base(c);
    };
    expect((await runFileUpload(job(b), h.deps)).ok).toBe(true);
    expect(firstWindow).toBe(1); // part 1 left only after part 0 had been sent (and answered)
    expect(h.peak()).toBeLessThanOrEqual(3);
    expect(h.peak()).toBeGreaterThan(1);
  });
  it("part 0 refused: one part sent, nothing else", async () => {
    const b = bytesOf(P * 4);
    const h = harness(() => res("refused"));
    expect(await runFileUpload(job(b), h.deps)).toEqual({ ok: false, reason: "refused" });
    expect(h.sent).toHaveLength(1);
  });
  it("off and full are surfaced and stop", async () => {
    for (const r of ["off", "full", "invalid"] as const) {
      const h = harness(() => res(r));
      expect(await runFileUpload(job(bytesOf(P * 2)), h.deps)).toEqual({ ok: false, reason: r });
    }
  });
  it("a busy part turns the parts after it into gaps and the upload resumes from `next`", async () => {
    const b = bytesOf(P * 8);
    const d = desktop(b.length, { busyAt: new Set([3]) });
    const h = harness(d.answer);
    expect((await runFileUpload(job(b), h.deps)).ok).toBe(true);
    expect(d.got).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(h.sleeps.length).toBeGreaterThan(0);
  });
  it("gone restarts once from part 0, a second gone fails", async () => {
    const b = bytesOf(P * 6);
    const d = desktop(b.length, { goneOnce: true });
    const h = harness(d.answer);
    expect((await runFileUpload(job(b), h.deps)).ok).toBe(true);
    expect(d.got.slice(-6)).toEqual([0, 1, 2, 3, 4, 5]);
    const never = harness(() => res("gone"));
    expect(await runFileUpload(job(bytesOf(P * 2)), never.deps)).toEqual({ ok: false, reason: "gone" });
  });
  it("resumes from the desktop's `next` when it already has parts", async () => {
    const b = bytesOf(P * 4);
    const h = harness((c) => (c.idx === 0 ? more(2) : c.idx === 2 ? more(3) : c.idx === 3 ? done(b.length) : more(c.idx + 1)));
    expect((await runFileUpload(job(b), h.deps)).ok).toBe(true);
    expect(h.sent.map((c) => c.idx)).toContain(2);
  });
  it("cancel drops the staging with the cancel command and reports cancelled", async () => {
    const b = bytesOf(P * 6);
    let stop = false;
    const d = desktop(b.length);
    const h = harness((c) => {
      if (c.idx === 1) stop = true;
      return d.answer(c);
    }, { cancelled: () => stop });
    const out = await runFileUpload(job(b), h.deps);
    expect(out).toEqual({ ok: false, reason: "cancelled" });
    expect(h.cancels).toEqual([{ op: "file", file: ID, cancel: true }]);
  });
  it("unknown_op means an old desktop; forbidden is forwarded", async () => {
    expect(await runFileUpload(job(bytesOf(10)), harness(() => ({ ok: false, code: "unknown_op" })).deps)).toMatchObject({ reason: "unsupported" });
    expect(await runFileUpload(job(bytesOf(10)), harness(() => ({ ok: false, code: "forbidden" })).deps)).toMatchObject({ reason: "forbidden" });
  });
  it("soft failures are retried a few times and then give up", async () => {
    let n = 0;
    const b = bytesOf(10);
    const h = harness(() => (++n < 3 ? { ok: false, code: "timeout" } : done(b.length)));
    expect((await runFileUpload(job(b), h.deps)).ok).toBe(true);
    const bad = harness(() => ({ ok: false, code: "timeout" }));
    expect(await runFileUpload(job(b), bad.deps)).toMatchObject({ ok: false, reason: "error", code: "timeout" });
  });
  it("a desktop that never says done does not loop forever", async () => {
    const h = harness(() => more(0));
    const out = await runFileUpload(job(bytesOf(P * 2)), h.deps);
    expect(out).toMatchObject({ ok: false, reason: "error" });
  });
  it("paces every part", async () => {
    let paced = 0;
    const b = bytesOf(P * 3);
    const h = harness(desktop(b.length).answer, { pace: async () => void paced++ });
    await runFileUpload(job(b), h.deps);
    expect(paced).toBeGreaterThanOrEqual(3);
  });
  it("keepFileIdAfter keeps the id only when the desktop may still hold the staging", () => {
    expect(keepFileIdAfter({ ok: false, reason: "busy" })).toBe(true);
    expect(keepFileIdAfter({ ok: false, reason: "cancelled" })).toBe(true);
    for (const reason of ["gone", "invalid", "refused"] as const) expect(keepFileIdAfter({ ok: false, reason })).toBe(false);
  });
});