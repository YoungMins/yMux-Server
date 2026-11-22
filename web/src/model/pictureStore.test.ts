import { describe, expect, it } from "vitest";
import { b64uEncode } from "../protocol/encoding";
import { IMAGE_PART_BYTES, type Cmd, type ImageRef, type ImageType, type ReplyResult } from "../protocol/messages";
import { AUTO_LOAD_MAX, MAX_IMAGE_INFLIGHT, autoLoads, MAX_IMAGE_PER_SEC, newBudget, retryDelayMs } from "./pictures";
import { PictureStore } from "./pictureStore";

const PANE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV = "conv1";

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function png(size: number, w = 8, h = 8): Uint8Array {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(w), ...be32(h)];
  const out = new Uint8Array(Math.max(size, head.length));
  out.set(head);
  for (let i = head.length; i < out.length; i++) out[i] = i % 253;
  return out;
}
const refOf = (id: string, size: number, type: ImageType = "image/png"): ImageRef => ({ id, type, size });

function harness(over: { canSend?: () => boolean; writeBusy?: () => boolean } = {}) {
  const noImage = { on: false, marks: 0 };
  let now = 10_000;
  const sent: { cmd: Extract<Cmd, { op: "image" }>; resolve: (r: ReplyResult) => void }[] = [];
  const timers: { fn: () => void; at: number; live: boolean }[] = [];
  const made: { url: string; type: ImageType; size: number }[] = [];
  const revoked: string[] = [];
  const changes: (string | null)[] = [];
  const budget = newBudget();
  const sentTimes: number[] = [];
  const store = new PictureStore({
    pane: PANE,
    budget,
    request: (cmd) => {
      if (cmd.op !== "image") throw new Error("only image commands");
      sentTimes.push(now);
      return new Promise<ReplyResult>((resolve) => sent.push({ cmd, resolve }));
    },
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { live: boolean }).live = false;
    },
    canSend: over.canSend ?? (() => true),
    writeBusy: over.writeBusy ?? (() => false),
    makeUrl: (bytes, type) => {
      const url = `blob:test/${made.length}`;
      made.push({ url, type, size: bytes.length });
      return url;
    },
    revokeUrl: (u) => revoked.push(u),
    imageUnsupported: () => noImage.on,
    markImageUnsupported: () => {
      noImage.on = true;
      noImage.marks++;
    },
  });
  store.subscribe((id) => changes.push(id));
  store.setConv(CONV);
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      now = Math.max(now, due.at);
      due.fn();
    }
    now = end;
  };
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  /** Answers the oldest unanswered request with the real part of `file`. */
  const answer = async (k: number, file: Uint8Array, ref: ImageRef): Promise<void> => {
    const s = sent[k]!;
    const i = s.cmd.part;
    const parts = Math.ceil(ref.size / IMAGE_PART_BYTES);
    s.resolve({
      ok: true,
      data: { conv: s.cmd.conv, id: ref.id, type: ref.type, size: ref.size, part: i, parts, data: b64uEncode(file.slice(i * IMAGE_PART_BYTES, (i + 1) * IMAGE_PART_BYTES)) },
    });
    await flush();
  };
  const reply = async (k: number, r: ReplyResult): Promise<void> => {
    sent[k]!.resolve(r);
    await flush();
  };
  return { store, noImage, sent, sentTimes, made, revoked, changes, budget, advance, answer, reply };
}

describe("PictureStore", () => {
  it("fetches parts in order, 3 at a time, and shows the picture with its verified type", async () => {
    const h = harness();
    const size = IMAGE_PART_BYTES * 4 + 7;
    const file = png(size);
    const ref = refOf("3.1", size);
    expect(h.store.state(ref)).toEqual({ phase: "idle" });
    h.store.load(ref);
    expect(h.sent.map((s) => s.cmd.part)).toEqual([0, 1, 2]);
    expect(h.sent[0]!.cmd).toMatchObject({ op: "image", pane: PANE, conv: CONV, id: "3.1" });
    expect(h.store.state(ref)).toEqual({ phase: "loading", done: 0, total: 5 });
    await h.answer(1, file, ref);
    expect(h.sent.map((s) => s.cmd.part)).toEqual([0, 1, 2, 3]);
    expect(h.store.state(ref)).toEqual({ phase: "loading", done: 1, total: 5 });
    await h.answer(0, file, ref);
    await h.answer(2, file, ref);
    await h.answer(3, file, ref);
    expect(h.sent.map((s) => s.cmd.part)).toEqual([0, 1, 2, 3, 4]);
    await h.answer(4, file, ref);
    expect(h.store.state(ref)).toEqual({ phase: "done", url: "blob:test/0", shown: true, dims: { w: 8, h: 8 } });
    expect(h.made).toEqual([{ url: "blob:test/0", type: "image/png", size }]);
    expect(h.budget.inflight).toBe(0);
  });

  it("shares the in-flight limit between pictures: a second one waits for a free slot", async () => {
    const h = harness();
    const a = refOf("1.0", IMAGE_PART_BYTES * 2);
    const b = refOf("2.0", 40);
    h.store.load(a);
    h.store.load(b);
    expect(h.sent.map((s) => s.cmd.id)).toEqual(["1.0", "1.0", "2.0"]);
    expect(h.budget.inflight).toBe(MAX_IMAGE_INFLIGHT);
    const c = refOf("3.0", 40);
    h.store.load(c);
    expect(h.sent).toHaveLength(3); // over the limit: nothing more goes
    await h.answer(2, png(40), b);
    expect(h.sent.map((s) => s.cmd.id)).toEqual(["1.0", "1.0", "2.0", "3.0"]);
  });

  it("gone is final: no more requests for that picture", async () => {
    const h = harness();
    const ref = refOf("1", IMAGE_PART_BYTES * 3);
    h.store.load(ref);
    await h.reply(0, { ok: true, data: { result: "gone" } });
    expect(h.store.state(ref)).toEqual({ phase: "gone" });
    await h.reply(1, { ok: false, code: "busy" });
    await h.reply(2, { ok: false, code: "busy" });
    h.advance(60_000);
    expect(h.sent).toHaveLength(3);
    h.store.load(ref); // a tap on a gone picture does nothing
    expect(h.sent).toHaveLength(3);
  });

  it("retries busy/internal/timeout with backoff, then gives up with a retry that starts over", async () => {
    const h = harness();
    const file = png(40);
    const ref = refOf("1", 40);
    h.store.load(ref);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(h.sent).toHaveLength(attempt);
      await h.reply(attempt - 1, { ok: false, code: ["internal", "timeout", "internal"][attempt - 1]! });
      expect(h.store.state(ref).phase).toBe("loading");
      h.advance(retryDelayMs(attempt) - 1);
      expect(h.sent, "not before the backoff").toHaveLength(attempt);
      h.advance(1);
    }
    expect(h.sent).toHaveLength(4);
    await h.reply(3, { ok: false, code: "timeout" });
    expect(h.store.state(ref)).toEqual({ phase: "failed", reason: "network" });
    h.advance(60_000);
    expect(h.sent).toHaveLength(4);
    h.store.load(ref); // the retry button
    expect(h.sent).toHaveLength(5);
    await h.answer(4, file, ref);
    expect(h.store.state(ref).phase).toBe("done");
  });

  it("unknown_op is final and remembered: other pictures say so without sending anything; a new session forgets it", async () => {
    const h = harness();
    const a = refOf("1", 40);
    const b = refOf("2", IMAGE_PART_BYTES * 2);
    h.store.load(a);
    h.store.load(b);
    await h.reply(0, { ok: false, code: "unknown_op" });
    expect(h.store.state(a)).toEqual({ phase: "failed", reason: "unsupported" });
    expect(h.store.state(b)).toEqual({ phase: "failed", reason: "unsupported" }); // its parts in flight are given up too
    expect(h.noImage.marks).toBe(1);
    const n = h.sent.length;
    const c = refOf("3", 40);
    h.store.load(c);
    expect(h.store.state(c)).toEqual({ phase: "failed", reason: "unsupported" });
    expect(h.sent).toHaveLength(n);
    h.advance(60_000);
    expect(h.sent).toHaveLength(n);
    // a new session of that desktop: the memory is gone and the tiles may be loaded again
    h.noImage.on = false;
    h.store.wake();
    expect(h.store.state(c)).toEqual({ phase: "idle" });
    h.store.load(c);
    expect(h.sent).toHaveLength(n + 1);
  });

  it("forbidden and bad_request are final at once, without retries", async () => {
    const h = harness();
    const a = refOf("1", 40);
    h.store.load(a);
    await h.reply(0, { ok: false, code: "forbidden" });
    expect(h.store.state(a)).toEqual({ phase: "failed", reason: "refused" });
    h.advance(60_000);
    expect(h.sent).toHaveLength(1);
  });

  it("busy waits 2, 4, 8, 10, 10 s and then fails", async () => {
    const h = harness();
    const a = refOf("1", 40);
    h.store.load(a);
    let k = 0;
    for (const wait of [2000, 4000, 8000, 10000, 10000]) {
      await h.reply(k, { ok: false, code: "busy" });
      h.advance(wait - 1);
      expect(h.sent).toHaveLength(k + 1);
      h.advance(1);
      expect(h.sent).toHaveLength(k + 2);
      k++;
    }
    await h.reply(k, { ok: false, code: "rate_limited" });
    expect(h.store.state(a)).toEqual({ phase: "failed", reason: "network" });
  });

  it("treats a reply that does not parse like an error, and a wrong signature as a failure with nothing shown", async () => {
    const h = harness();
    const ref = refOf("1", 40, "image/jpeg");
    h.store.load(ref);
    await h.reply(0, { ok: true, data: { nonsense: true } });
    expect(h.store.state(ref).phase).toBe("loading");
    h.advance(retryDelayMs(1));
    await h.answer(1, png(40), ref); // a PNG declared as JPEG
    expect(h.store.state(ref)).toEqual({ phase: "failed", reason: "signature" });
    expect(h.made).toEqual([]);
  });

  it("holds every send while a write is unsettled and resumes on wake()", () => {
    let busy = true;
    const h = harness({ writeBusy: () => busy });
    h.store.load(refOf("1", 40));
    expect(h.sent).toHaveLength(0);
    busy = false;
    h.store.wake();
    expect(h.sent).toHaveLength(1);
  });

  it("sends nothing while the page is hidden or offline", () => {
    let can = false;
    const h = harness({ canSend: () => can });
    h.store.load(refOf("1", 40));
    expect(h.sent).toHaveLength(0);
    can = true;
    h.store.wake();
    expect(h.sent).toHaveLength(1);
  });

  it("never sends more than 8 in one second, however many pictures are wanted", async () => {
    const h = harness();
    const refs = Array.from({ length: 20 }, (_, i) => refOf(`${i}`, 40));
    for (const r of refs) h.store.load(r);
    let answered = 0;
    for (let step = 0; step < 400 && answered < 20; step++) {
      while (answered < h.sent.length) {
        const r = refs[Number(h.sent[answered]!.cmd.id)]!;
        await h.answer(answered, png(40), r);
        answered++;
      }
      h.advance(50);
    }
    expect(answered).toBe(20);
    const stamps = h.sentTimes;
    expect(stamps).toHaveLength(20);
    for (const t of stamps) expect(stamps.filter((x) => x >= t && x < t + 1000).length).toBeLessThanOrEqual(MAX_IMAGE_PER_SEC);
    expect(stamps.at(-1)! - stamps[0]!, "it did have to wait").toBeGreaterThanOrEqual(1000);
  });

  it("keeps at most 12 pictures: the oldest is revoked and goes back to its placeholder, and does not reload by itself", async () => {
    const h = harness();
    const refs = Array.from({ length: 13 }, (_, i) => refOf(`${i}`, AUTO_LOAD_MAX - 1));
    const file = png(AUTO_LOAD_MAX - 1);
    const answered = new Set<number>();
    for (const r of refs) {
      h.store.autoLoad(r);
      for (let k = 0; k < 40; k++) {
        h.advance(300); // the rate limit (8 a second) holds back a quick run of pictures
        const pend = h.sent.findIndex((s, idx) => s.cmd.id === r.id && !answered.has(idx));
        if (pend < 0) break;
        answered.add(pend);
        await h.answer(pend, file, r);
      }
      expect(h.store.state(r).phase, r.id).toBe("done");
    }
    expect(h.revoked).toEqual(["blob:test/0"]);
    expect(h.store.state(refs[0]!)).toEqual({ phase: "idle" });
    expect(h.changes).toContain("0");
    const before = h.sent.length;
    h.store.autoLoad(refs[0]!); // already tried once: only a tap loads it again
    expect(h.sent).toHaveLength(before);
    h.store.load(refs[0]!);
    expect(h.sent.length).toBeGreaterThan(before);
  });

  it("downloads a small file by itself but attaches an <img> only for known dimensions up to 4 MP", async () => {
    const h = harness();
    const small = refOf("1", 200);
    const big = refOf("2", 200); // 6000 x 6600 = 39.6 MP would be refused; 3000 x 3000 = 9 MP is held but not shown
    h.store.load(small);
    await h.answer(0, png(200, 2000, 2000), small);
    expect(h.store.state(small)).toMatchObject({ phase: "done", shown: true });
    h.store.load(big);
    await h.answer(1, png(200, 3000, 3000), big);
    expect(h.store.state(big)).toMatchObject({ phase: "done", shown: false, dims: { w: 3000, h: 3000 } });
    expect(h.made).toHaveLength(2); // held (bytes), just not decoded
    h.store.show(big.id);
    expect(h.store.state(big)).toMatchObject({ shown: true });
    expect(h.changes).toContain("2");
  });

  it("keeps the pictures with an <img> under 24 MP: showing another sends the least recently viewed back to its placeholder", async () => {
    const h = harness();
    const refs = ["1", "2", "3"].map((id) => refOf(id, 200)); // a, b, c
    for (const r of refs) {
      h.advance(200);
      h.store.load(r);
      await h.answer(h.sent.length - 1, png(200, 3000, 3000), r); // 9 MP each: held, not shown
    }
    h.store.show("1");
    h.store.show("2");
    expect(h.store.state(refs[0]!)).toMatchObject({ shown: true });
    h.store.touch("1"); // a was viewed more recently than b
    h.store.show("3"); // 27 MP: b goes
    expect(h.store.state(refs[0]!)).toMatchObject({ shown: true });
    expect(h.store.state(refs[1]!)).toMatchObject({ phase: "done", shown: false });
    expect(h.store.state(refs[2]!)).toMatchObject({ shown: true });
    expect(h.revoked, "the bytes stay: nothing is revoked").toEqual([]);
    h.store.show("2"); // and it can come back
    expect(h.store.state(refs[1]!)).toMatchObject({ shown: true });
  });

  it("a picture shown full screen keeps its <img> when the budget is exceeded", async () => {
    const h = harness();
    const refs = ["1", "2", "3"].map((id) => refOf(id, 200));
    for (const r of refs) {
      h.advance(200);
      h.store.load(r);
      await h.answer(h.sent.length - 1, png(200, 3000, 3000), r);
    }
    h.store.show("1");
    h.store.pin("1");
    h.store.show("2");
    h.store.show("3");
    expect(h.store.state(refs[0]!)).toMatchObject({ shown: true });
    expect(h.store.state(refs[1]!)).toMatchObject({ shown: false });
  });

  it("autoLoad starts only small pictures, once", () => {
    const h = harness();
    h.store.autoLoad(refOf("big", AUTO_LOAD_MAX + 1));
    expect(h.sent).toHaveLength(0);
    expect(h.store.state(refOf("big", AUTO_LOAD_MAX + 1))).toEqual({ phase: "idle" });
    h.store.autoLoad(refOf("small", 1000));
    expect(h.sent).toHaveLength(1);
    expect(autoLoads(AUTO_LOAD_MAX)).toBe(true);
  });

  it("a picture shown full screen is never evicted", async () => {
    const h = harness();
    const refs = Array.from({ length: 13 }, (_, i) => refOf(`${i}`, 40));
    h.store.pin(refs[0]!.id);
    for (const r of refs) {
      h.advance(200);
      h.store.load(r);
      await h.answer(h.sent.length - 1, png(40), r);
    }
    expect(h.store.state(refs[0]!).phase).toBe("done");
    expect(h.store.state(refs[1]!).phase).toBe("idle");
    expect(h.revoked).toEqual(["blob:test/1"]);
  });

  it("a conversation change cancels everything: URLs revoked, late replies ignored", async () => {
    const h = harness();
    const ref = refOf("1", 40);
    const slow = refOf("2", 40);
    h.store.load(ref);
    await h.answer(0, png(40), ref);
    expect(h.store.state(ref).phase).toBe("done");
    h.store.load(slow);
    h.store.setConv("conv2");
    expect(h.revoked).toEqual(["blob:test/0"]);
    expect(h.store.state(ref)).toEqual({ phase: "idle" });
    expect(h.changes.at(-1)).toBeNull();
    await h.answer(1, png(40), slow); // the late reply of the old conversation
    expect(h.store.state(slow)).toEqual({ phase: "idle" });
    expect(h.made).toHaveLength(1);
    expect(h.budget.inflight, "a late reply still frees its slot").toBe(0);
    h.store.setConv("conv2"); // the same conversation again: nothing is thrown away
    h.store.load(slow);
    expect(h.sent.at(-1)!.cmd.conv).toBe("conv2");
  });

  it("dispose revokes everything and stops sending", async () => {
    const h = harness();
    const a = refOf("1", 40);
    h.store.load(a);
    await h.answer(0, png(40), a);
    h.store.load(refOf("2", IMAGE_PART_BYTES * 2));
    h.store.dispose();
    expect(h.revoked).toEqual(["blob:test/0"]);
    const n = h.sent.length;
    h.store.load(refOf("3", 40));
    h.store.wake();
    h.advance(10_000);
    expect(h.sent).toHaveLength(n);
  });

  it("broken() (the browser could not decode it) revokes and marks the picture failed", async () => {
    const h = harness();
    const ref = refOf("1", 40);
    h.store.load(ref);
    await h.answer(0, png(40), ref);
    h.store.broken(ref.id);
    expect(h.revoked).toEqual(["blob:test/0"]);
    expect(h.store.state(ref)).toEqual({ phase: "failed", reason: "decode" });
  });
});
