import { describe, expect, it } from "vitest";
import { b64uEncode } from "./encoding";
import {
  FILE_PART_BYTES,
  FILE_SIZE_MAX,
  parseFileReply,
  parsePeekData,
  validateCmd,
  type Cmd,
} from "./messages";
import { CommandRouter, FILE_TIMEOUT_MS } from "./router";

const PANE = "01234567-89ab-4cde-8f01-23456789abcd";
const FID = "abcdefghijklmnop_-ABCD";
const SHA = "A".repeat(43);

const part = (over: Partial<Extract<Cmd, { op: "file"; idx: number }>> = {}): Cmd => ({
  op: "file",
  file: FID,
  idx: 0,
  size: FILE_PART_BYTES * 2,
  sha256: SHA,
  name: "clip.mp4",
  data: b64uEncode(new Uint8Array(FILE_PART_BYTES)),
  ...over,
});

describe("form command", () => {
  it("validates pane, menu id and action", () => {
    expect(validateCmd({ op: "form", pane: PANE, menu_id: "m1", action: "next" })).toBeNull();
    expect(validateCmd({ op: "form", pane: PANE, menu_id: "m1", action: "back" })).toBeNull();
    expect(validateCmd({ op: "form", pane: PANE, menu_id: "", action: "next" })).toBe("bad_request");
    expect(validateCmd({ op: "form", pane: PANE, menu_id: "m1", action: "submit" } as never)).toBe("bad_request");
    expect(validateCmd({ op: "form", pane: "x", menu_id: "m1", action: "next" })).toBe("bad_request");
  });
  it("peek keeps `form` only as two booleans", () => {
    const base = { lines: [], menu: [], menu_id: "m1", question: [], blocked: null, status: "waiting" };
    expect(parsePeekData({ ...base, form: { next: true, back: false } })?.form).toEqual({ next: true, back: false });
    expect(parsePeekData({ ...base, form: { next: "yes", back: false } })?.form).toBeUndefined();
    expect(parsePeekData({ ...base, form: { next: true } })?.form).toBeUndefined();
    expect(parsePeekData(base)).not.toHaveProperty("form");
  });
});

describe("file command", () => {
  it("accepts a well-formed part and the cancel form", () => {
    expect(validateCmd(part())).toBeNull();
    expect(validateCmd({ op: "file", file: FID, cancel: true })).toBeNull();
  });
  it("enforces the size, part and name rules", () => {
    expect(validateCmd(part({ size: 0 }))).toBe("bad_request");
    expect(validateCmd(part({ size: FILE_SIZE_MAX + 1 }))).toBe("bad_request");
    expect(validateCmd(part({ size: FILE_SIZE_MAX, idx: 2133 }))).toBeNull();
    expect(validateCmd(part({ size: FILE_SIZE_MAX, idx: 2134 }))).toBe("bad_request");
    expect(validateCmd(part({ idx: 2 }))).toBe("bad_request"); // beyond ceil(size/part)
    expect(validateCmd(part({ name: "" }))).toBe("bad_request");
    expect(validateCmd(part({ name: "x".repeat(201) }))).toBe("bad_request");
    expect(validateCmd(part({ name: "a\u0000b" }))).toBe("bad_request");
    expect(validateCmd(part({ name: "a\nb" }))).toBe("bad_request");
    expect(validateCmd(part({ name: "x".repeat(200) }))).toBeNull();
    expect(validateCmd(part({ name: "😀".repeat(200) }))).toBeNull(); // characters, not UTF-16 units
    expect(validateCmd(part({ name: "😀".repeat(201) }))).toBe("bad_request");
    expect(validateCmd(part({ file: "short" }))).toBe("bad_request");
    expect(validateCmd(part({ sha256: "nope" }))).toBe("bad_request");
    expect(validateCmd(part({ data: "" }))).toBe("bad_request");
    expect(validateCmd(part({ data: "A".repeat(131073) }))).toBe("bad_request");
    expect(validateCmd({ op: "file", file: FID, cancel: false } as never)).toBe("bad_request");
    expect(validateCmd({ op: "file", file: FID, cancel: true, idx: 0 } as never)).toBe("bad_request");
  });
  it("prompt files: at most 4 distinct ids; text may be empty with files", () => {
    const ids = ["a".repeat(16), "b".repeat(16), "c".repeat(16), "d".repeat(16)];
    expect(validateCmd({ op: "prompt", pane: PANE, text: "", queue: false, files: [ids[0]!] })).toBeNull();
    expect(validateCmd({ op: "prompt", pane: PANE, text: "", queue: false, files: ids })).toBeNull();
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, files: [...ids, "e".repeat(16)] })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, files: [ids[0]!, ids[0]!] })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "x", queue: false, files: ["bad id"] })).toBe("bad_request");
    expect(validateCmd({ op: "prompt", pane: PANE, text: "", queue: false, files: [] })).toBe("bad_request");
  });
});

describe("parseFileReply", () => {
  it("parses more, done and the bare results", () => {
    expect(parseFileReply({ result: "more", next: 5 })).toEqual({ result: "more", next: 5 });
    expect(parseFileReply({ result: "more", next: 2134 })).toEqual({ result: "more", next: 2134 });
    expect(parseFileReply({ result: "more", next: 2135 })).toBeNull();
    expect(parseFileReply({ result: "more", next: -1 })).toBeNull();
    expect(parseFileReply({ result: "done", name: "clip.mp4", size: 10 })).toEqual({ result: "done", name: "clip.mp4", size: 10 });
    expect(parseFileReply({ result: "done", name: "clip.mp4", size: 0 })).toBeNull();
    expect(parseFileReply({ result: "done", name: 5, size: 10 })).toBeNull();
    for (const r of ["off", "full", "invalid", "gone", "refused"]) expect(parseFileReply({ result: r })).toEqual({ result: r });
    expect(parseFileReply({ result: "sent" })).toBeNull();
    expect(parseFileReply(null)).toBeNull();
    expect(parseFileReply("more")).toBeNull();
  });
});

describe("router and files", () => {
  function setup() {
    const sent: { body: string }[] = [];
    const timers: { ms: number }[] = [];
    const router = new CommandRouter({
      send: (f) => sent.push(JSON.parse(f) as { body: string }),
      seal: async (s) => s,
      sign: async () => "sig",
      setTimer: (_fn, ms) => {
        timers.push({ ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    router.setSession({ desktopId: "11111111-2222-4333-8444-555555555555", deviceId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", session: "S1" });
    return { router, sent, timers };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("sends a full 96 KiB part (plaintext over 64 KiB, under 136 KiB) and waits long enough for the last part", async () => {
    const { router, sent, timers } = setup();
    void router.request(part());
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.length).toBeGreaterThan(64 * 1024);
    expect(sent[0]!.body.length).toBeLessThan(136 * 1024);
    expect(timers[0]!.ms).toBe(FILE_TIMEOUT_MS);
    expect(FILE_TIMEOUT_MS).toBeGreaterThan(30_000);
  });
  it("still refuses any other command over 64 KiB", async () => {
    const { router, sent } = setup();
    // 16000 four-byte characters are 64 000 bytes of text plus the envelope: over 64 KiB, refused before sealing
    const big = await router.request({ op: "prompt", pane: PANE, text: "😀".repeat(16000), queue: false });
    expect(big).toEqual({ ok: false, code: "bad_request" });
    expect(sent).toHaveLength(0);
  });
});