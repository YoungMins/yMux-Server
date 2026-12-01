// End-to-end DEVICE side for pictures attached to a prompt (PROTOCOL.md 5.2; run by scripts/e2e.ps1 through
// `vitest run --config vitest.e2e.config.ts scripts/e2e-upload.ts`). One real server, one real desktop (the
// live test `live_upload_pictures_for_a_prompt`, `accept_images` on, a fake page), and the PWA's own upload
// code (`runUpload`, `partBytes`, the message builders, sealing) as the phone.
//
// Env: E2E_URL, E2E_DIR (rendezvous directory), E2E_IMAGE (a real JPEG; the ymux repo's
// src-tauri/src/remote/fixtures_upload/canvas_edge.jpg).
//
// The picture sent is that JPEG padded with an EXIF APP1 and two COM segments (about 127 KB, four parts of
// 32 KiB); the desktop must hand the page the file rebuilt WITHOUT them (it checks the bytes itself).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BASE, WS_BASE, rendezvous, sleep, until } from "./e2e-common";
import { b64uEncode, newUuid } from "../src/protocol/encoding";
import { UPLOAD_PART_BYTES, parseUploadReply, type Cmd, type ReplyResult } from "../src/protocol/messages";
import { deriveLinkKey, generateAgreementKey } from "../src/protocol/seal";
import { exportPublicKey, generateDeviceKey } from "../src/protocol/signing";
import { Remote } from "../src/net/remote";
import { parsePairFragment, pairWsUrl, runPairing } from "../src/net/pairing";
import { promoteIfConfirmed } from "../src/net/provisional";
import type { Pairing } from "../src/net/storage";
import { makePacer, newUploadId, partBytes, partCount, runUpload, type UploadJob } from "../src/model/upload";

const DIR = process.env.E2E_DIR ?? "";
const IMAGE = process.env.E2E_IMAGE ?? "";
if (!DIR || !IMAGE) throw new Error("E2E_DIR and E2E_IMAGE are required");
const { touch, fromDesktop } = rendezvous(DIR);
const P1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

let remote: Remote;
let firstId = "";
let secondId = "";
let smallId = "";
afterAll(() => remote?.stop());

const ok = (r: ReplyResult): unknown => {
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  return (r as { ok: true; data: unknown }).data;
};

const sha256 = async (b: Uint8Array): Promise<string> =>
  b64uEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)));

/** A marker segment: FF <code> <len16> <data>. */
function segment(code: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  out.set([0xff, code, (data.length + 2) >> 8, (data.length + 2) & 0xff]);
  out.set(data, 4);
  return out;
}

/** The fixture with an EXIF APP1 and two COMs behind its SOI: more than three parts, metadata to strip. */
function padded(jpeg: Uint8Array): Uint8Array {
  const exif = new Uint8Array(40000).fill(0x41);
  exif.set(new TextEncoder().encode("Exif\0\0"));
  const com = new Uint8Array(40000).fill(0x42);
  const parts = [jpeg.subarray(0, 2), segment(0xe1, exif), segment(0xfe, com), segment(0xfe, com), jpeg.subarray(2)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Width and height from the first SOF segment. */
function jpegSize(b: Uint8Array): { width: number; height: number } {
  for (let i = 2; i + 9 < b.length; ) {
    expect(b[i]).toBe(0xff);
    const code = b[i + 1]!;
    if (code === 0xc0 || code === 0xc1 || code === 0xc2) {
      return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]! };
    }
    i += 2 + ((b[i + 2]! << 8) | b[i + 3]!);
  }
  throw new Error("no SOF");
}

const jpeg = new Uint8Array(readFileSync(IMAGE));
const big = padded(jpeg);
const want = { type: "image/jpeg", ...jpegSize(jpeg) };

async function job(bytes: Uint8Array): Promise<UploadJob> {
  return { id: newUploadId(), bytes, sha256: await sha256(bytes) };
}

/** One raw part, exactly as the protocol shows it. */
async function part(j: UploadJob, idx: number): Promise<ReplyResult> {
  return remote.request({
    op: "upload",
    upload: j.id,
    idx,
    size: j.bytes.length,
    sha256: j.sha256,
    data: b64uEncode(partBytes(j.bytes, idx)),
  });
}

const result = async (r: Promise<ReplyResult>) => parseUploadReply(ok(await r));

const deps = () => ({
  request: (cmd: Cmd) => remote.request(cmd),
  pace: makePacer(() => Date.now(), sleep),
  sleep,
  cancelled: () => false,
});

async function prompt(text: string, images: string[]): Promise<string> {
  const r = ok(await remote.request({ op: "prompt", pane: P1, text, queue: false, images })) as { result: string };
  return r.result;
}

describe("a prompt device uploads pictures to a real desktop", () => {
  it("pairs and gets a prompt session", async () => {
    await until("pair-url.txt", () => existsSync(join(DIR, "pair-url.txt")), 60000);
    const url = readFileSync(join(DIR, "pair-url.txt"), "utf8").trim();
    const link = parsePairFragment(new URL(url).hash)!;
    expect(link).not.toBeNull();
    expect(url.startsWith(BASE + "/#pair=")).toBe(true);
    const kp = await generateDeviceKey();
    const pubkey = await exportPublicKey(kp.publicKey);
    const deviceId = newUuid();
    const agree = await generateAgreementKey();
    const ek = await exportPublicKey(agree.publicKey);
    const linkKey = await deriveLinkKey({
      ekPrivate: agree.privateKey,
      ek,
      dk: link.dk,
      code: link.code,
      desktopId: link.desktopId,
      deviceId,
      pubkey,
    });
    const outcome = await runPairing({
      url: pairWsUrl(new URL(BASE)),
      link,
      deviceId,
      pubkey,
      ek,
      name: "Upload phone",
      privateKey: kp.privateKey,
      linkKey,
      onSent: () => {},
      onCheck: (digits) => touch("pair-check-device.txt", digits),
      timeoutMs: 60000,
    });
    expect(outcome).toBe("ok");
    const pairing: Pairing = {
      deviceId,
      desktopId: link.desktopId,
      pubkey,
      name: "Upload phone",
      privateKey: kp.privateKey,
      linkKey,
      desktopName: "",
      addedMs: Date.now(),
    };
    const promoted = await promoteIfConfirmed(() => [], pairing, (p) => new Remote(p, `${WS_BASE}/ws/device`), 30000);
    expect(promoted).toMatchObject({ ok: true });
    remote = new Remote(pairing, `${WS_BASE}/ws/device`);
    remote.start();
    await until("online with a session", () => remote.state.link === "online" && remote.state.session, 20000);
    expect(remote.state.session).toMatchObject({ cap: "prompt" });
    touch("d.session");
  });

  it("uploads the real JPEG in one part and in 32 KiB parts (a duplicate and a higher idx are harmless)", async () => {
    // The unpadded fixture is one part.
    expect(partCount(jpeg.length)).toBe(1);
    const small = await job(jpeg);
    const o = await runUpload(small, deps());
    expect(o).toEqual({ ok: true, ...want });

    expect(partCount(big.length), "the padded picture is four parts").toBe(4);
    expect(big.length).toBeGreaterThan(3 * UPLOAD_PART_BYTES);
    const j = await job(big);
    expect(await result(part(j, 0))).toEqual({ result: "more", next: 1 });
    expect(await result(part(j, 0)), "a duplicate of part 0 changes nothing").toEqual({ result: "more", next: 1 });
    expect(await result(part(j, 2)), "a higher idx stores nothing").toEqual({ result: "more", next: 1 });
    expect(await result(part(j, 1))).toEqual({ result: "more", next: 2 });
    expect(await result(part(j, 1)), "a duplicate of part 1").toEqual({ result: "more", next: 2 });
    expect(await result(part(j, 2))).toEqual({ result: "more", next: 3 });
    expect(await result(part(j, 3))).toEqual({ result: "done", ...want });
    expect(await result(part(j, 3)), "the last part again answers done again").toEqual({ result: "done", ...want });
    // An id the desktop never staged, idx above 0: start again.
    const stranger = await job(big);
    expect(await result(part(stranger, 1))).toEqual({ result: "gone" });
    firstId = j.id;
    smallId = small.id;
  });

  it("resumes a half-sent picture after the desktop's link (and every session) was reopened", async () => {
    const j = await job(big);
    expect(await result(part(j, 0))).toEqual({ result: "more", next: 1 });
    expect(await result(part(j, 1))).toEqual({ result: "more", next: 2 });
    const before = remote.sessionId;
    touch("d.reopen");
    await fromDesktop("h.reopened");
    await until("a new session", () => remote.sessionId && remote.sessionId !== before && remote.state.session !== null, 30000);
    // The PWA's own resume: it restarts at part 0 and follows what the desktop asks for.
    const seen: number[] = [];
    const o = await runUpload(j, { ...deps(), onProgress: (n) => seen.push(n) });
    expect(o).toEqual({ ok: true, ...want });
    expect(seen[0], "the desktop asked for part 2, not 0").toBe(2);
    secondId = j.id;
  });

  it("sends prompts with images: the first use works, a second use and an unknown id are `missing`", async () => {
    expect(await prompt("look at this", [firstId])).toBe("sent");
    expect(await prompt("again", [firstId]), "a spent handle").toBe("missing");
    expect(await prompt("nobody", [newUploadId()]), "an id never uploaded").toBe("missing");
    expect(await prompt("", [secondId]), "text may be empty with a picture").toBe("sent");
    // The small one-part upload was never used; it stays a handle (dropped with the device).
    expect(smallId).toBeTruthy();
    touch("d.prompted");
  });

  it("is told `off` while the desktop's switch is off", async () => {
    touch("d.off");
    await fromDesktop("h.off");
    const j = await job(jpeg);
    expect(await result(part(j, 0))).toEqual({ result: "off" });
    touch("d.on");
    await fromDesktop("h.on");
    // Back on: the same upload works from part 0 (nothing was stored while off).
    expect(await runUpload(j, deps())).toEqual({ ok: true, ...want });
  });

  it("is `forbidden` with the view and the respond capability", async () => {
    for (const cap of ["view", "respond"] as const) {
      touch(`d.cap${cap}`);
      await fromDesktop(`h.cap${cap}`);
      await until(`a ${cap} session`, () => remote.state.link === "online" && remote.state.session?.cap === cap, 30000);
      const j = await job(jpeg);
      const r = await part(j, 0);
      expect(r, `${cap} device`).toMatchObject({ ok: false, code: "forbidden" });
      const o = await runUpload(j, deps());
      expect(o).toMatchObject({ ok: false, reason: "forbidden" });
    }
    touch("d.done");
  });
});
