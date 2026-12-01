import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64uDecode, b64uEncode } from "../protocol/encoding";
import { MAX_UPLOAD_BYTES, UPLOAD_PART_BYTES, parseUploadReply, validateCmd, type Cmd, type ReplyResult } from "../protocol/messages";
import { DELIVERED_UNKNOWN, NOT_DELIVERED } from "../protocol/router";
import { composerMode } from "./chat";
import {
  MAX_BUSY_RETRIES,
  MAX_SOFT_RETRIES,
  afterPrompt,
  fitSize,
  keepIdAfter,
  makePacer,
  newUploadId,
  partBytes,
  partCount,
  promptCmd,
  runUpload,
  type UploadDeps,
  type UploadJob,
} from "./upload";

const PANE = "01234567-89ab-4cde-8f01-23456789abcd";
const ID = "abcdefghijklmnop_-ABCD";
const P = UPLOAD_PART_BYTES;

const bytesOf = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255);
const shaOf = (b: Uint8Array): string => b64uEncode(new Uint8Array(createHash("sha256").update(b).digest()));
const job = (n: number): UploadJob => {
  const bytes = bytesOf(n);
  return { id: ID, bytes, sha256: shaOf(bytes) };
};
type Up = Extract<Cmd, { op: "upload" }>;

/** A desktop that answers from a script; `sleeps` records the backoff waits. */
function harness(answer: (cmd: Up, n: number) => ReplyResult, over: Partial<UploadDeps> = {}) {
  const sent: Up[] = [];
  const sleeps: number[] = [];
  const progress: [number, number][] = [];
  const deps: UploadDeps = {
    request: async (cmd) => {
      if (cmd.op !== "upload") throw new Error("only uploads");
      sent.push(cmd);
      return answer(cmd, sent.length);
    },
    pace: async () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    cancelled: () => false,
    onProgress: (s, t) => progress.push([s, t]),
    ...over,
  };
  return { deps, sent, sleeps, progress };
}
const more = (next: number): ReplyResult => ({ ok: true, data: { result: "more", next } });
const done: ReplyResult = { ok: true, data: { result: "done", type: "image/jpeg", width: 640, height: 480 } };
const res = (result: string): ReplyResult => ({ ok: true, data: { result } });
/** The well-behaved desktop: asks for the part after the one it got, `done` after the last. */
const honest = (parts: number) => (cmd: Up): ReplyResult => (cmd.idx + 1 >= parts ? done : more(cmd.idx + 1));

describe("part splitting", () => {
  it("cuts exact 32768-byte parts and a shorter last one", () => {
    expect(partCount(1)).toBe(1);
    expect(partCount(P)).toBe(1);
    expect(partCount(P + 1)).toBe(2);
    expect(partCount(MAX_UPLOAD_BYTES)).toBe(256);
    const b = bytesOf(P * 2 + 100);
    expect([0, 1, 2].map((i) => partBytes(b, i).length)).toEqual([P, P, 100]);
    const glued = new Uint8Array(b.length);
    [0, 1, 2].forEach((i) => glued.set(partBytes(b, i), i * P));
    expect(glued).toEqual(b);
  });
  it("a size that is a multiple of the part size has no short last part", () => {
    const b = bytesOf(P * 2);
    expect(partCount(b.length)).toBe(2);
    expect(partBytes(b, 1).length).toBe(P);
  });
  it("sends each part as unpadded base64url that decodes to those bytes", async () => {
    const j = job(P + 5);
    const h = harness(honest(2));
    await runUpload(j, h.deps);
    expect(h.sent.map((c) => c.idx)).toEqual([0, 1]);
    for (const c of h.sent) {
      expect(c.data).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(b64uDecode(c.data)).toEqual(partBytes(j.bytes, c.idx));
      expect(c.size).toBe(P + 5);
      expect(c.sha256).toBe(j.sha256);
      expect(c.upload).toBe(ID);
    }
    expect(h.sent[0]!.data.length).toBe(43691);
  });
  it("mints ids the desktop accepts", () => {
    const ids = new Set(Array.from({ length: 50 }, newUploadId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{16,32}$/);
  });
  it("scales only down, to a long edge of 2048", () => {
    expect(fitSize(4000, 3000)).toEqual({ w: 2048, h: 1536 });
    expect(fitSize(3000, 4000)).toEqual({ w: 1536, h: 2048 });
    expect(fitSize(800, 600)).toEqual({ w: 800, h: 600 });
    expect(fitSize(10000, 1)).toEqual({ w: 2048, h: 1 });
  });
});

describe("upload state machine", () => {
  it("walks the parts and collects what the desktop says it made of the picture", async () => {
    const h = harness(honest(3));
    const out = await runUpload(job(P * 2 + 1), h.deps);
    expect(out).toEqual({ ok: true, type: "image/jpeg", width: 640, height: 480 });
    expect(h.sent.map((c) => c.idx)).toEqual([0, 1, 2]);
    expect(h.progress.at(-1)).toEqual([3, 3]);
  });
  it("a one-part picture is done after one request", async () => {
    const h = harness(() => done);
    expect(await runUpload(job(10), h.deps)).toMatchObject({ ok: true });
    expect(h.sent).toHaveLength(1);
  });
  it("resumes from the part the desktop names, whatever it was", async () => {
    // the desktop already holds parts 0..2 (a staging that survived a session reopen)
    const h = harness((c) => (c.idx === 0 ? more(3) : c.idx === 3 ? done : more(c.idx + 1)));
    expect(await runUpload(job(P * 3 + 1), h.deps)).toMatchObject({ ok: true });
    expect(h.sent.map((c) => c.idx)).toEqual([0, 3]);
  });
  it("a duplicate part is answered with the same `more` and the upload still ends", async () => {
    let dup = true;
    const h = harness((c) => {
      if (c.idx === 1 && dup) {
        dup = false;
        return more(1); // asked for the same part again
      }
      return honest(3)(c);
    });
    expect(await runUpload(job(P * 2 + 1), h.deps)).toMatchObject({ ok: true });
    expect(h.sent.map((c) => c.idx)).toEqual([0, 1, 1, 2]);
  });
  it("a desktop that never gets anywhere is given up on", async () => {
    const h = harness(() => more(0));
    expect(await runUpload(job(P + 1), h.deps)).toEqual({ ok: false, reason: "error", code: "no_progress" });
  });
  it("a `next` beyond the last part is invalid", async () => {
    const h = harness(() => more(9));
    expect(await runUpload(job(P + 1), h.deps)).toEqual({ ok: false, reason: "invalid" });
  });
  it("backs off on busy (doubling, capped) and carries on with the same part", async () => {
    let busy = 3;
    const h = harness((c) => (busy-- > 0 ? { ok: false, code: "busy" } : honest(1)(c)));
    expect(await runUpload(job(10), h.deps)).toMatchObject({ ok: true });
    expect(h.sleeps).toEqual([250, 500, 1000]);
    expect(h.sent.map((c) => c.idx)).toEqual([0, 0, 0, 0]);
  });
  it("gives up when busy never ends", async () => {
    const h = harness(() => ({ ok: false, code: "busy" }));
    const out = await runUpload(job(10), h.deps);
    expect(out).toMatchObject({ ok: false, reason: "busy" });
    expect(h.sent).toHaveLength(MAX_BUSY_RETRIES + 1);
    expect(Math.max(...h.sleeps)).toBeLessThanOrEqual(4000);
  });
  it("restarts from part 0 once on `gone`, then stops", async () => {
    let gone = 1;
    const a = harness((c) => (c.idx === 1 && gone-- > 0 ? res("gone") : honest(3)(c)));
    expect(await runUpload(job(P * 2 + 1), a.deps)).toMatchObject({ ok: true });
    expect(a.sent.map((c) => c.idx)).toEqual([0, 1, 0, 1, 2]);
    const b = harness(() => res("gone"));
    expect(await runUpload(job(P + 1), b.deps)).toEqual({ ok: false, reason: "gone" });
    expect(b.sent.map((c) => c.idx)).toEqual([0, 0]);
  });
  it.each(["off", "full", "invalid"] as const)("%s stops at once with that reason", async (r) => {
    const h = harness(() => res(r));
    expect(await runUpload(job(P * 2), h.deps)).toEqual({ ok: false, reason: r });
    expect(h.sent).toHaveLength(1);
  });
  it("unknown_op and forbidden are final and named", async () => {
    expect(await runUpload(job(5), harness(() => ({ ok: false, code: "unknown_op" })).deps)).toMatchObject({ ok: false, reason: "unsupported" });
    expect(await runUpload(job(5), harness(() => ({ ok: false, code: "forbidden" })).deps)).toMatchObject({ ok: false, reason: "forbidden" });
  });
  it("a link or session hiccup is retried a few times, any other failure is final", async () => {
    let n = 2;
    const soft = harness((c) => (n-- > 0 ? { ok: false, code: "session_changed" } : honest(1)(c)));
    expect(await runUpload(job(5), soft.deps)).toMatchObject({ ok: true });
    const hard = harness(() => ({ ok: false, code: "bad_request" }));
    expect(await runUpload(job(5), hard.deps)).toEqual({ ok: false, reason: "error", code: "bad_request" });
    const endless = harness(() => ({ ok: false, code: "timeout" }));
    expect(await runUpload(job(5), endless.deps)).toMatchObject({ ok: false, reason: "error", code: "timeout" });
    expect(endless.sent).toHaveLength(MAX_SOFT_RETRIES + 1);
  });
  it("an answer of the wrong shape is an error, and a type other than jpeg/png is not accepted", async () => {
    expect(await runUpload(job(5), harness(() => ({ ok: true, data: { result: "weird" } })).deps)).toMatchObject({ ok: false, reason: "error" });
    expect(await runUpload(job(5), harness(() => ({ ok: true, data: { result: "done", type: "image/gif", width: 1, height: 1 } })).deps)).toMatchObject({ ok: false, reason: "error" });
  });
  it("cancel stops before the next part and nothing more is sent", async () => {
    let stop = false;
    const h = harness((c) => {
      stop = true; // the user pressed cancel while part 0 was on the wire
      return honest(5)(c);
    }, { cancelled: () => stop });
    expect(await runUpload(job(P * 4 + 1), h.deps)).toEqual({ ok: false, reason: "cancelled" });
    expect(h.sent).toHaveLength(1);
    const before = harness(() => done, { cancelled: () => true });
    expect(await runUpload(job(5), before.deps)).toEqual({ ok: false, reason: "cancelled" });
    expect(before.sent).toHaveLength(0);
  });
  it("every command it builds passes validation", async () => {
    const h = harness(honest(2));
    await runUpload(job(P + 9), h.deps);
    for (const c of h.sent) expect(validateCmd(c)).toBeNull();
  });
});

describe("pacing", () => {
  it("lets at most 8 parts through per second", async () => {
    let now = 0;
    const waits: number[] = [];
    const pace = makePacer(
      () => now,
      async (ms) => {
        waits.push(ms);
        now += ms;
      },
    );
    for (let i = 0; i < 9; i++) await pace();
    expect(waits).toHaveLength(1);
    expect(now).toBeGreaterThanOrEqual(1000);
    expect(now).toBeLessThan(1100);
  });
});

describe("the prompt", () => {
  const u1 = "aaaaaaaaaaaaaaaaaaaaaa";
  const u2 = "bbbbbbbbbbbbbbbbbbbbbb";
  it("carries `images` only when there are some (an old desktop never sees the field)", () => {
    expect(promptCmd(PANE, "go", true, [])).toEqual({ op: "prompt", pane: PANE, text: "go", queue: true });
    expect("images" in promptCmd(PANE, "go", false, [])).toBe(false);
    expect(promptCmd(PANE, "look", true, [u1, u2])).toEqual({ op: "prompt", pane: PANE, text: "look", queue: false, images: [u1, u2] });
    expect(JSON.parse(JSON.stringify(promptCmd(PANE, "go", false, [])))).not.toHaveProperty("images");
  });
  it("allows empty text only together with images", () => {
    expect(validateCmd(promptCmd(PANE, "", false, []))).toBe("bad_request");
    expect(validateCmd(promptCmd(PANE, "", false, [u1]))).toBeNull();
    expect(validateCmd(promptCmd(PANE, "hi", false, [u1]))).toBeNull();
    expect(validateCmd({ op: "prompt", pane: PANE, text: "", queue: false, images: [] })).toBe("bad_request");
  });
  it("accepts 0 to 4 distinct well-formed ids and nothing else", () => {
    const ids = ["a", "b", "c", "d", "e"].map((c) => c.repeat(20));
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, images: ids.slice(0, 4) })).toBeNull();
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, images: ids })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, images: [u1, u1] })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, images: ["short"] })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, images: ["!".repeat(20)] })).toBe("bad_request");
  });
  it("lets the send button work for images alone", () => {
    expect(composerMode("", "idle", "prompt", true)).toBe("disabled");
    expect(composerMode("", "idle", "prompt", true, true)).toBe("send");
    expect(composerMode("", "working", "prompt", true, true)).toBe("send");
    expect(composerMode("", "idle", "respond", true, true)).toBe("disabled");
  });
});

describe("what a prompt reply means for the pictures", () => {
  const ok = (result: string): ReplyResult => ({ ok: true, data: { result } });
  it("sent and queued use the ids up and clear the composer", () => {
    expect(afterPrompt(ok("sent"), "sent")).toEqual({ consumed: true, ids: "forget" });
    expect(afterPrompt(ok("queued"), "queued")).toEqual({ consumed: true, ids: "forget" });
  });
  it("waiting, blocked, gone and refused keep the ids and the composer", () => {
    for (const r of ["waiting", "blocked", "gone", "refused"]) expect(afterPrompt(ok(r), r)).toEqual({ consumed: false, ids: "keep" });
  });
  it("missing forgets the ids, keeps the text and pictures: they are uploaded again", () => {
    expect(afterPrompt(ok("missing"), "missing")).toEqual({ consumed: false, ids: "forget" });
  });
  it("failed and an unreadable answer forget the ids", () => {
    expect(afterPrompt(ok("failed"), "failed")).toEqual({ consumed: false, ids: "forget" });
    expect(afterPrompt(ok("?"), null)).toEqual({ consumed: false, ids: "forget" });
  });
  it("a command that certainly never ran keeps them; one that may have run forgets them", () => {
    expect(afterPrompt({ ok: false, code: NOT_DELIVERED }, null)).toEqual({ consumed: false, ids: "keep" });
    expect(afterPrompt({ ok: false, code: "no_session" }, null)).toEqual({ consumed: false, ids: "keep" });
    expect(afterPrompt({ ok: false, code: DELIVERED_UNKNOWN }, null)).toEqual({ consumed: true, ids: "forget" });
    expect(afterPrompt({ ok: false, code: "could_not_confirm" }, null)).toEqual({ consumed: false, ids: "forget" });
  });
});

describe("upload wire shape", () => {
  const base: Up = { op: "upload", upload: ID, idx: 0, size: 100, sha256: "A".repeat(43), data: "AAAA" };
  it("validates id, index, size, hash and data", () => {
    expect(validateCmd(base)).toBeNull();
    expect(validateCmd({ ...base, upload: "short" })).toBe("bad_request");
    expect(validateCmd({ ...base, upload: "x".repeat(33) })).toBe("bad_request");
    expect(validateCmd({ ...base, idx: 1 })).toBe("bad_request"); // size 100 has one part
    expect(validateCmd({ ...base, size: 0 })).toBe("bad_request");
    expect(validateCmd({ ...base, size: MAX_UPLOAD_BYTES + 1 })).toBe("bad_request");
    expect(validateCmd({ ...base, size: MAX_UPLOAD_BYTES, idx: 255 })).toBeNull();
    expect(validateCmd({ ...base, sha256: "A".repeat(44) })).toBe("bad_request");
    expect(validateCmd({ ...base, data: "" })).toBe("bad_request");
    expect(validateCmd({ ...base, data: "ab+/" })).toBe("bad_request");
    expect(validateCmd({ ...base, data: "A".repeat(43692) })).toBe("bad_request");
  });
  it("parses the replies defensively", () => {
    expect(parseUploadReply({ result: "more", next: 4 })).toEqual({ result: "more", next: 4 });
    expect(parseUploadReply({ result: "more", next: -1 })).toBeNull();
    expect(parseUploadReply({ result: "more", next: 256 })).toBeNull();
    expect(parseUploadReply({ result: "done", type: "image/png", width: 3, height: 2 })).toEqual({ result: "done", type: "image/png", width: 3, height: 2 });
    expect(parseUploadReply({ result: "done", type: "image/webp", width: 3, height: 2 })).toBeNull();
    expect(parseUploadReply({ result: "done", type: "image/png", width: 0, height: 2 })).toBeNull();
    for (const r of ["off", "full", "invalid", "gone"]) expect(parseUploadReply({ result: r })).toEqual({ result: r });
    expect(parseUploadReply({ result: "sent" })).toBeNull();
    expect(parseUploadReply(null)).toBeNull();
  });
  it("a retry with the same id resumes from the part the desktop names", async () => {
    const j = job(P * 3 + 1);
    const h1 = harness((cmd) => (cmd.idx === 1 ? res("full") : more(cmd.idx + 1)));
    const first = await runUpload(j, h1.deps);
    expect(first).toEqual({ ok: false, reason: "full" });
    expect(keepIdAfter(first as Extract<typeof first, { ok: false }>)).toBe(true);
    const h2 = harness((cmd) => (cmd.idx === 0 ? more(2) : cmd.idx + 1 >= 4 ? done : more(cmd.idx + 1)));
    expect(await runUpload(j, h2.deps)).toMatchObject({ ok: true });
    expect(h2.sent.every((c) => c.upload === j.id)).toBe(true);
    expect(h2.sent.map((c) => c.idx)).toEqual([0, 2, 3]);
  });
  it("keeps the upload id for a retry unless the desktop dropped or refused the upload", () => {
    for (const reason of ["busy", "error", "off", "full", "cancelled", "forbidden", "unsupported"] as const) {
      expect(keepIdAfter({ ok: false, reason })).toBe(true);
    }
    for (const reason of ["gone", "invalid"] as const) expect(keepIdAfter({ ok: false, reason })).toBe(false);
  });
});
