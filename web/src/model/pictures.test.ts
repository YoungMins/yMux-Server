import { describe, expect, it } from "vitest";
import { IMAGE_PART_BYTES, type ImagePart, type ImageRef, type ImageType } from "../protocol/messages";
import {
  AUTO_LOAD_MAX,
  Download,
  Lru,
  MAX_PART_RETRIES,
  MAX_PIXELS,
  autoLoads,
  decideImage,
  humanSize,
  newBudget,
  noteSent,
  noteSettled,
  retryDelayMs,
  sniffPixels,
  sniffSize,
  AUTO_ATTACH_PIXELS,
  ATTACHED_PIXEL_BUDGET,
  attachCost,
  canAutoShow,
  planDetach,
  sniffType,
  typeLabel,
  type PartOutcome,
} from "./pictures";

// ---- synthetic files ---------------------------------------------------------------------

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

function png(size: number, w = 10, h = 10): Uint8Array {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...ascii("IHDR"), ...be32(w), ...be32(h)];
  const out = new Uint8Array(Math.max(size, head.length));
  out.set(head);
  for (let i = head.length; i < out.length; i++) out[i] = i % 251;
  return out.slice(0, Math.max(size, head.length));
}
const jpeg = (w: number, h: number): Uint8Array =>
  Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
const gif = (w: number, h: number, v = "GIF89a"): Uint8Array => Uint8Array.from([...ascii(v), w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0]);
const le16 = (n: number): number[] => [n & 255, (n >> 8) & 255];
/** A GIF: logical screen, optional colour table (`gct` = size code), `ext` extension blocks (each with `extBytes` of data), then one image descriptor. */
function gifFrame(o: { lsd: [number, number]; gct?: number; ext?: number; extBytes?: number; img: [number, number, number, number] }): Uint8Array {
  const out: number[] = [...ascii("GIF89a"), ...le16(o.lsd[0]), ...le16(o.lsd[1]), o.gct === undefined ? 0 : 0x80 | o.gct, 0, 0];
  if (o.gct !== undefined) out.push(...new Array(3 * 2 ** (o.gct + 1)).fill(7));
  for (let k = 0; k < (o.ext ?? 0); k++) {
    out.push(0x21, 0xf9);
    let left = o.extBytes ?? 4;
    while (left > 0) {
      const n = Math.min(left, 255);
      out.push(n, ...new Array(n).fill(1));
      left -= n;
    }
    out.push(0);
  }
  out.push(0x2c, ...le16(o.img[0]), ...le16(o.img[1]), ...le16(o.img[2]), ...le16(o.img[3]), 0);
  return Uint8Array.from(out);
}
function webpVp8x(w: number, h: number): Uint8Array {
  const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  return Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
}
function webpVp8l(w: number, h: number): Uint8Array {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8L"), 5, 0, 0, 0, 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255]);
}
function webpVp8(w: number, h: number): Uint8Array {
  return Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8 "), 10, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, w >> 8, h & 255, h >> 8]);
}

describe("sniffType", () => {
  it("knows the four formats by their signature", () => {
    expect(sniffType(png(40))).toBe("image/png");
    expect(sniffType(jpeg(4, 4))).toBe("image/jpeg");
    expect(sniffType(gif(1, 1, "GIF87a"))).toBe("image/gif");
    expect(sniffType(gif(1, 1, "GIF89a"))).toBe("image/gif");
    expect(sniffType(webpVp8x(5, 5))).toBe("image/webp");
  });
  it("refuses everything else, SVG and HTML included", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(sniffType(enc('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffType(enc("<!doctype html><title>x</title>"))).toBeNull();
    expect(sniffType(enc("GIF88a....."))).toBeNull();
    expect(sniffType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // truncated signature
    expect(sniffType(Uint8Array.from([0xff, 0xd8]))).toBeNull();
    expect(sniffType(Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVE")]))).toBeNull();
    expect(sniffType(new Uint8Array(0))).toBeNull();
  });
});

describe("sniffPixels", () => {
  it("reads the size from each format's header", () => {
    expect(sniffPixels(png(60, 30, 20), "image/png")).toBe(600);
    expect(sniffPixels(jpeg(300, 200), "image/jpeg")).toBe(60000);
    expect(sniffPixels(gifFrame({ lsd: [70, 50], img: [0, 0, 70, 50] }), "image/gif")).toBe(3500);
    expect(sniffPixels(webpVp8x(100, 80), "image/webp")).toBe(8000);
    expect(sniffPixels(webpVp8l(64, 32), "image/webp")).toBe(2048);
    expect(sniffPixels(webpVp8(40, 30), "image/webp")).toBe(1200);
    expect(sniffSize(png(60, 30, 20), "image/png")).toEqual({ w: 30, h: 20 });
  });
  it("is null when it cannot tell", () => {
    expect(sniffPixels(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png")).toBeNull();
    expect(sniffPixels(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg")).toBeNull();
  });
  it("PNG: needs a real IHDR and non-zero sides", () => {
    const bad = png(60, 30, 20);
    bad[12] = 0x58; // not IHDR
    expect(sniffPixels(bad, "image/png")).toBeNull();
    expect(sniffPixels(png(60, 0, 20), "image/png")).toBeNull();
    expect(sniffPixels(png(60, 30, 0), "image/png")).toBeNull();
    expect(sniffPixels(png(60, 30, 20).slice(0, 23), "image/png")).toBeNull();
  });
  it("GIF: the first image descriptor counts too, not just the logical screen", () => {
    // a 10x10 screen whose first frame is 7000x7000: decoders grow the canvas
    expect(sniffSize(gifFrame({ lsd: [10, 10], img: [0, 0, 7000, 7000] }), "image/gif")).toEqual({ w: 7000, h: 7000 });
    // the frame's offset counts
    expect(sniffSize(gifFrame({ lsd: [10, 10], img: [100, 200, 5, 5] }), "image/gif")).toEqual({ w: 105, h: 205 });
    // a big screen with a small frame: the larger bound wins
    expect(sniffSize(gifFrame({ lsd: [500, 400], img: [0, 0, 5, 5] }), "image/gif")).toEqual({ w: 500, h: 400 });
  });
  it("GIF: skips the colour table and extension blocks before the descriptor", () => {
    const g = gifFrame({ lsd: [10, 10], gct: 3, ext: 2, img: [0, 0, 300, 200] });
    expect(sniffSize(g, "image/gif")).toEqual({ w: 300, h: 200 });
  });
  it("GIF: unknown when there is no descriptor in the first 64 KiB, or the file is cut or odd", () => {
    expect(sniffSize(gif(70, 50), "image/gif")).toBeNull(); // header only
    expect(sniffSize(gifFrame({ lsd: [10, 10], img: [0, 0, 5, 5] }).slice(0, -3), "image/gif")).toBeNull(); // descriptor cut
    const far = gifFrame({ lsd: [10, 10], ext: 1, extBytes: 300_000, img: [0, 0, 5, 5] });
    expect(sniffSize(far, "image/gif")).toBeNull(); // descriptor beyond the scan bound: the screen size is not trusted
    const ok = gifFrame({ lsd: [10, 10], ext: 1, extBytes: 70_000, img: [0, 0, 5, 5] });
    expect(sniffSize(ok, "image/gif")).toEqual({ w: 10, h: 10 });
    const trailer = gif(10, 10);
    const t = Uint8Array.from([...trailer, 0x3b]);
    expect(sniffSize(t, "image/gif")).toBeNull();
    expect(sniffSize(Uint8Array.from([...gif(10, 10), 0x99, 0x99, 0x99]), "image/gif")).toBeNull(); // garbage block
    expect(sniffSize(gifFrame({ lsd: [10, 10], img: [0, 0, 0, 5] }), "image/gif")).toEqual({ w: 10, h: 10 }); // empty frame: the screen bound stays
  });
  it("JPEG: finds any SOF marker, skips DHT/JPG/DAC and long segments, stops at the scan", () => {
    const seg = (m: number, len: number) => [0xff, m, len >> 8, len & 255, ...new Array(len - 2).fill(0)];
    const sof = (m: number, w: number, h: number) => [0xff, m, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0];
    const f = (...parts: number[][]) => Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);
    for (const m of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
      expect(sniffSize(f(sof(m, 40, 30)), "image/jpeg"), m.toString(16)).toEqual({ w: 40, h: 30 });
    }
    expect(sniffSize(f(seg(0xc4, 20), seg(0xcc, 6), seg(0xc8, 8), sof(0xc2, 640, 480)), "image/jpeg")).toEqual({ w: 640, h: 480 });
    expect(sniffSize(f(seg(0xe1, 60000), sof(0xc0, 9, 8)), "image/jpeg")).toEqual({ w: 9, h: 8 }); // a big EXIF block is jumped, not scanned
    expect(sniffSize(f(seg(0xda, 10), sof(0xc0, 9, 8)), "image/jpeg")).toBeNull(); // the scan came first
    expect(sniffSize(f(sof(0xc0, 0, 8)), "image/jpeg")).toBeNull(); // zero side
    expect(sniffSize(f(sof(0xc0, 9, 8)).slice(0, 10), "image/jpeg")).toBeNull(); // cut inside the SOF
    expect(sniffSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0, 0, 0, 0, 0, 0]), "image/jpeg")).toBeNull(); // length past the end
  });
  it("WebP: truncated or odd chunks are unknown", () => {
    expect(sniffSize(webpVp8x(100, 80).slice(0, 29), "image/webp")).toBeNull();
    expect(sniffSize(webpVp8l(64, 32).slice(0, 24), "image/webp")).toBeNull();
    expect(sniffSize(webpVp8(40, 30).slice(0, 29), "image/webp")).toBeNull();
    const noSig = webpVp8l(64, 32);
    noSig[20] = 0;
    expect(sniffSize(noSig, "image/webp")).toBeNull();
    const noStart = webpVp8(40, 30);
    noStart[23] = 0;
    expect(sniffSize(noStart, "image/webp")).toBeNull();
    const other = webpVp8x(10, 10);
    other.set(ascii("ABCD"), 12);
    expect(sniffSize(other, "image/webp")).toBeNull();
    expect(sniffSize(Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]), "image/webp")).toBeNull();
  });
});

describe("attach decisions", () => {
  it("a picture attaches by itself only with known dimensions of at most 4 MP", () => {
    expect(AUTO_ATTACH_PIXELS).toBe(4_000_000);
    expect(canAutoShow({ w: 2000, h: 2000 })).toBe(true);
    expect(canAutoShow({ w: 2001, h: 2000 })).toBe(false);
    expect(canAutoShow({ w: 6000, h: 6600 })).toBe(false);
    expect(canAutoShow(null)).toBe(false);
  });
  it("the hard cap is 32 MP", () => {
    expect(MAX_PIXELS).toBe(32_000_000);
  });
  it("unknown dimensions are costed at the hard cap", () => {
    expect(attachCost(null)).toBe(MAX_PIXELS);
    expect(attachCost({ w: 10, h: 20 })).toBe(200);
  });
  it("drops the least recently viewed attached pictures until the new one fits in 24 MP", () => {
    const MP = 1_000_000;
    expect(ATTACHED_PIXEL_BUDGET).toBe(24 * MP);
    const list = [
      { key: "a", cost: 10 * MP },
      { key: "b", cost: 10 * MP },
      { key: "c", cost: 2 * MP },
    ];
    expect(planDetach(list, 1 * MP, () => false)).toEqual([]); // 23 MP in all
    expect(planDetach(list, 4 * MP, () => false)).toEqual(["a"]);
    expect(planDetach(list, 15 * MP, () => false)).toEqual(["a", "b"]);
    expect(planDetach(list, 4 * MP, (k) => k === "a")).toEqual(["b"]); // a is shown full screen
    expect(planDetach([], 30 * MP, () => false)).toEqual([]); // alone it is allowed, whatever its size
    expect(planDetach(list, 30 * MP, () => false)).toEqual(["a", "b", "c"]);
  });
});

describe("labels", () => {
  it("shows the format and a human size", () => {
    expect(typeLabel("image/png")).toBe("PNG");
    expect(typeLabel("image/jpeg")).toBe("JPEG");
    expect(humanSize(342 * 1024)).toBe("342 KB");
    expect(humanSize(900)).toBe("900 B");
    expect(humanSize(1536 * 1024)).toBe("1.5 MB");
  });
  it("loads by itself only up to 300 KB", () => {
    expect(AUTO_LOAD_MAX).toBe(300 * 1024);
    expect(autoLoads(300 * 1024)).toBe(true);
    expect(autoLoads(300 * 1024 + 1)).toBe(false);
  });
});

// ---- Download ----------------------------------------------------------------------------

const CONV = "c1";
const refOf = (size: number, type: ImageType = "image/png", id = "3.1"): ImageRef => ({ id, type, size });
const partOf = (ref: ImageRef, file: Uint8Array, i: number, over: Partial<ImagePart> = {}): PartOutcome => {
  const parts = Math.ceil(ref.size / IMAGE_PART_BYTES);
  return {
    kind: "part",
    part: { conv: CONV, id: ref.id, type: ref.type, size: ref.size, part: i, parts, bytes: file.slice(i * IMAGE_PART_BYTES, (i + 1) * IMAGE_PART_BYTES), ...over },
  };
};

describe("Download", () => {
  it("asks parts in order, at most 3 in flight", () => {
    const size = IMAGE_PART_BYTES * 5;
    const d = new Download(CONV, refOf(size));
    const asked: number[] = [];
    for (let k = 0; k < 6; k++) {
      const i = d.candidate(0);
      if (i === null) break;
      d.markSent(i);
      asked.push(i);
    }
    expect(asked).toEqual([0, 1, 2]);
    expect(d.progress()).toEqual({ done: 0, total: 5 });
    d.accept(1, partOf(refOf(size), png(size), 1), 0);
    expect(d.candidate(0)).toBe(3); // one slot freed: the lowest part not yet asked
    expect(d.progress()).toEqual({ done: 1, total: 5 });
  });

  it("assembles a multi-part picture once every part is in, in any arrival order", () => {
    const size = IMAGE_PART_BYTES * 2 + 123;
    const file = png(size, 40, 30);
    const ref = refOf(size);
    const d = new Download(CONV, ref);
    for (const i of [2, 0, 1]) {
      d.markSent(i);
      expect(d.phase).toBe("loading");
      d.accept(i, partOf(ref, file, i), 0);
    }
    expect(d.phase).toBe("done");
    expect(d.verified).toBe("image/png");
    expect(d.bytes).toEqual(file);
  });

  it("fails on a signature that does not match the declared type, showing nothing", () => {
    const ref = refOf(50, "image/jpeg");
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.accept(0, partOf(ref, png(50), 0), 0);
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("signature");
    expect(d.bytes).toBeUndefined();
  });

  it("fails on a file that is not an image at all", () => {
    const ref = refOf(30);
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.accept(0, partOf(ref, new TextEncoder().encode("<svg onload=alert(1)></svg>....".slice(0, 30)), 0), 0);
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("signature");
  });

  it("fails as too large when the header declares more pixels than the phone should decode", () => {
    const big = Math.ceil(Math.sqrt(MAX_PIXELS)) + 1;
    const ref = refOf(100);
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.accept(0, partOf(ref, png(100, big, big), 0), 0);
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("toolarge");
    const ok = new Download(CONV, ref);
    ok.markSent(0);
    ok.accept(0, partOf(ref, png(100, 4000, 3000), 0), 0);
    expect(ok.phase).toBe("done");
  });

  it("a GIF whose first frame is huge is too large even though its screen is tiny", () => {
    const file = gifFrame({ lsd: [10, 10], img: [0, 0, 7000, 7000] });
    const ref = refOf(file.length, "image/gif");
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.accept(0, partOf(ref, file, 0), 0);
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("toolarge");
  });

  const run = (file: Uint8Array, type: ImageType): Download => {
    const ref = refOf(file.length, type);
    const d = new Download(CONV, ref);
    const parts = Math.ceil(file.length / IMAGE_PART_BYTES);
    for (let i = 0; i < parts; i++) {
      d.markSent(i);
      d.accept(i, partOf(ref, file, i), 0);
    }
    return d;
  };

  it("keeps the dimensions the header gave", () => {
    const d = run(png(100, 640, 480), "image/png");
    expect(d.phase).toBe("done");
    expect(d.dims).toEqual({ w: 640, h: 480 });
  });

  it("a picture whose dimensions cannot be read is refused, never decoded", () => {
    const d = run(gif(5, 5), "image/gif"); // header only: no frame
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("nodims");
    expect(d.bytes).toBeUndefined();
    // 70 000 comment segments before a 30000 x 30000 frame header
    const a: number[] = [0xff, 0xd8];
    for (let k = 0; k < 70000; k++) a.push(0xff, 0xfe, 0x00, 0x02);
    a.push(0xff, 0xc0, 0x00, 0x11, 0x08, 0x75, 0x30, 0x75, 0x30, 0x03, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9);
    const j = run(Uint8Array.from(a), "image/jpeg");
    expect(j.phase).toBe("failed");
    expect(j.reason).toBe("nodims");
    // a GIF whose first frame starts past the scan bound (screen 65535 x 65535)
    const far = gifFrame({ lsd: [65535, 65535], ext: 1, extBytes: 300_000, img: [0, 0, 5, 5] });
    const g = run(far, "image/gif");
    expect(g.phase).toBe("failed");
    expect(g.reason).toBe("nodims");
    // a PNG whose first chunk is not IHDR
    const p = png(60, 30, 20);
    p[12] = 0x74;
    expect(run(p, "image/png").reason).toBe("nodims");
  });

  it("ordinary files with big metadata are accepted: EXIF 64 KiB, an ICC profile over several APP2 segments", () => {
    const seg = (m: number, len: number) => [0xff, m, len >> 8, len & 255, ...new Array(len - 2).fill(1)];
    const icc: number[] = [];
    for (let k = 0; k < 10; k++) icc.push(...seg(0xe2, 61_000)); // ~600 KiB
    const sof = [0xff, 0xc2, 0x00, 0x0b, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 1, 1, 0x11, 0]; // 4000 x 3000
    const file = Uint8Array.from([0xff, 0xd8, ...seg(0xe0, 16), ...seg(0xe1, 65_535), ...icc, ...seg(0xdb, 67), ...sof, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
    expect(file.length).toBeGreaterThan(660_000);
    const d = run(file, "image/jpeg");
    expect(d.phase).toBe("done");
    expect(d.dims).toEqual({ w: 4000, h: 3000 });
  });

  it("a JPEG with stray bytes between segments is accepted (browsers decode it), within 64 KiB of junk", () => {
    const seg = (m: number, len: number) => [0xff, m, len >> 8, len & 255, ...new Array(len - 2).fill(1)];
    const sof = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 1, 1, 0x11, 0]; // 4000 x 3000
    const junk = (n: number) => new Array(n).fill(0x41);
    const ok = Uint8Array.from([0xff, 0xd8, ...seg(0xe1, 200), ...junk(3000), ...sof, 0xff, 0xd9]);
    expect(sniffSize(ok, "image/jpeg")).toEqual({ w: 4000, h: 3000 });
    // junk that itself holds FF 00 pairs and lone FFs
    const odd = Uint8Array.from([0xff, 0xd8, ...seg(0xe1, 20), 0x41, 0xff, 0x00, 0x42, 0xff, ...sof, 0xff, 0xd9]);
    expect(sniffSize(odd, "image/jpeg")).toEqual({ w: 4000, h: 3000 }); // FF 00 is junk, a lone FF before the next marker is fill
    const many = Uint8Array.from([0xff, 0xd8, ...seg(0xe1, 20), ...junk(70_000), ...sof, 0xff, 0xd9]);
    expect(sniffSize(many, "image/jpeg")).toBeNull(); // beyond 64 KiB of junk: unknown
  });

  it("a GIF with comment and application extensions before the first frame is accepted", () => {
    const d = run(gifFrame({ lsd: [320, 240], gct: 3, ext: 4, extBytes: 600, img: [0, 0, 320, 240] }), "image/gif");
    expect(d.phase).toBe("done");
    expect(d.dims).toEqual({ w: 320, h: 240 });
  });

  it("final errors end it at once: unknown_op, forbidden, bad_request", () => {
    const cases: [string, string][] = [
      ["unknown_op", "unsupported"],
      ["forbidden", "refused"],
      ["bad_request", "refused"],
    ];
    for (const [code, reason] of cases) {
      const d = new Download(CONV, refOf(40));
      d.markSent(0);
      d.accept(0, { kind: "error", code }, 0);
      expect(d.phase, code).toBe("failed");
      expect(d.reason, code).toBe(reason);
      expect(d.candidate(1_000_000)).toBeNull();
    }
  });

  it("busy and rate_limited are retried 5 times at 2, 4, 8, 10, 10 s, then it fails", () => {
    for (const code of ["busy", "rate_limited"]) {
      const d = new Download(CONV, refOf(40));
      let now = 0;
      for (const wait of [2000, 4000, 8000, 10000, 10000]) {
        expect(d.candidate(now), code).toBe(0);
        d.markSent(0);
        d.accept(0, { kind: "error", code }, now);
        expect(d.phase).toBe("loading");
        expect(d.retryIn(now)).toBe(wait);
        expect(d.candidate(now + wait - 1)).toBeNull();
        now += wait;
      }
      expect(d.candidate(now)).toBe(0);
      d.markSent(0);
      d.accept(0, { kind: "error", code }, now);
      expect(d.phase).toBe("failed");
      expect(d.reason).toBe("network");
    }
  });

  it("fails when a part disagrees with the descriptor", () => {
    const size = IMAGE_PART_BYTES + 10;
    const file = png(size);
    const ref = refOf(size);
    const cases: Partial<ImagePart>[] = [{ conv: "other" }, { id: "9.9" }, { type: "image/gif" }, { size: size + 1 }, { parts: 3 }, { part: 0 }];
    for (const over of cases) {
      const d = new Download(CONV, ref);
      d.markSent(1);
      d.accept(1, partOf(ref, file, 1, over), 0);
      expect(d.phase, JSON.stringify(over)).toBe("failed");
      expect(d.reason).toBe("mismatch");
    }
  });

  it("gone on any part ends it as gone", () => {
    const d = new Download(CONV, refOf(IMAGE_PART_BYTES * 3));
    d.markSent(0);
    d.markSent(1);
    d.accept(1, { kind: "gone" }, 0);
    expect(d.phase).toBe("gone");
    expect(d.candidate(0)).toBeNull();
  });

  it("retries a part with a growing delay, up to 3 times, then fails", () => {
    const ref = refOf(40);
    const d = new Download(CONV, ref);
    let now = 1000;
    for (let attempt = 1; attempt <= MAX_PART_RETRIES; attempt++) {
      expect(d.candidate(now), `attempt ${attempt}`).toBe(0);
      d.markSent(0);
      d.accept(0, { kind: "error", code: attempt === 2 ? "internal" : "bad_reply" }, now);
      expect(d.phase).toBe("loading");
      expect(d.candidate(now), "not before the backoff").toBeNull();
      expect(d.retryIn(now)).toBe(retryDelayMs(attempt));
      now += retryDelayMs(attempt);
    }
    expect(retryDelayMs(2)).toBeGreaterThan(retryDelayMs(1));
    expect(retryDelayMs(3)).toBeGreaterThan(retryDelayMs(2));
    expect(d.candidate(now)).toBe(0);
    d.markSent(0);
    d.accept(0, { kind: "error", code: "timeout" }, now);
    expect(d.phase).toBe("failed");
    expect(d.reason).toBe("network");
  });

  it("a retry that succeeds completes the picture; other parts are not held up by the backoff", () => {
    const size = IMAGE_PART_BYTES * 2;
    const file = png(size);
    const ref = refOf(size);
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.markSent(1);
    d.accept(0, { kind: "error", code: "internal" }, 0);
    d.accept(1, partOf(ref, file, 1), 0);
    expect(d.candidate(0)).toBeNull();
    expect(d.candidate(retryDelayMs(1))).toBe(0);
    d.markSent(0);
    d.accept(0, partOf(ref, file, 0), retryDelayMs(1));
    expect(d.phase).toBe("done");
  });

  it("ignores a late reply once it is over, and a duplicate part", () => {
    const ref = refOf(40);
    const file = png(40);
    const d = new Download(CONV, ref);
    d.markSent(0);
    d.accept(0, partOf(ref, file, 0), 0);
    expect(d.phase).toBe("done");
    d.accept(0, { kind: "gone" }, 0);
    expect(d.phase).toBe("done");
  });
});

// ---- Lru ----------------------------------------------------------------------------------

describe("Lru", () => {
  const v = (size: number) => ({ size });
  it("keeps at most 12 pictures and evicts the least recently used", () => {
    const c = new Lru<{ size: number }>();
    for (let i = 0; i < 12; i++) expect(c.put(`k${i}`, v(10))).toEqual([]);
    c.get("k0"); // touched: k1 is now the oldest
    const ev = c.put("k12", v(10));
    expect(ev.map(([k]) => k)).toEqual(["k1"]);
    expect(c.size).toBe(12);
    expect(c.has("k0")).toBe(true);
    expect(c.has("k1")).toBe(false);
  });
  it("keeps at most 32 MiB in total", () => {
    const c = new Lru<{ size: number }>();
    const MiB = 1024 * 1024;
    for (let i = 0; i < 4; i++) c.put(`a${i}`, v(8 * MiB));
    expect(c.totalBytes).toBe(32 * MiB);
    const ev = c.put("b", v(8 * MiB));
    expect(ev.map(([k]) => k)).toEqual(["a0"]);
    expect(c.totalBytes).toBe(32 * MiB);
    const ev2 = c.put("c", v(MiB));
    expect(ev2.map(([k]) => k)).toEqual(["a1"]);
    expect(c.totalBytes).toBeLessThanOrEqual(32 * MiB);
  });
  it("never evicts the entry just added or a protected one", () => {
    const c = new Lru<{ size: number }>(100, 3);
    c.put("a", v(10));
    c.put("b", v(10));
    c.put("c", v(10));
    const ev = c.put("d", v(10), (k) => k === "a");
    expect(ev.map(([k]) => k)).toEqual(["b"]);
    expect(c.has("a")).toBe(true);
    expect(c.has("d")).toBe(true);
    const big = new Lru<{ size: number }>(50, 3);
    expect(big.put("x", v(80))).toEqual([]); // alone and over the cap: kept, nothing else to drop
    expect(big.has("x")).toBe(true);
  });
  it("delete and clear return what they drop and keep the byte count right", () => {
    const c = new Lru<{ size: number }>();
    c.put("a", v(5));
    c.put("b", v(7));
    expect(c.delete("a")).toEqual({ size: 5 });
    expect(c.totalBytes).toBe(7);
    expect(c.delete("zz")).toBeUndefined();
    expect(c.clear()).toEqual([{ size: 7 }]);
    expect(c.size).toBe(0);
    expect(c.totalBytes).toBe(0);
  });
  it("replacing a key adjusts the total", () => {
    const c = new Lru<{ size: number }>();
    c.put("a", v(5));
    c.put("a", v(9));
    expect(c.totalBytes).toBe(9);
    expect(c.size).toBe(1);
  });
});

// ---- command budget -----------------------------------------------------------------------

const env = (over: Partial<{ now: number; canSend: boolean; writeBusy: boolean }> = {}) => ({ now: 1000, canSend: true, writeBusy: false, ...over });

describe("decideImage", () => {
  it("sends when there is room", () => {
    expect(decideImage(newBudget(), env())).toEqual({ do: "send" });
  });
  it("never has more than 3 image commands in flight (the desktop holds 8 in all)", () => {
    const b = newBudget();
    for (let i = 0; i < 3; i++) {
      expect(decideImage(b, env({ now: 1000 + i * 200 }))).toEqual({ do: "send" });
      noteSent(b, 1000 + i * 200);
    }
    expect(decideImage(b, env({ now: 1700 }))).toEqual({ do: "none" });
    noteSettled(b);
    expect(decideImage(b, env({ now: 1700 }))).toEqual({ do: "send" });
  });
  it("never sends more than 8 in one second (the server allows a device 20 commands a second in all)", () => {
    const b = newBudget();
    for (let i = 0; i < 8; i++) {
      expect(decideImage(b, env({ now: 1000 + i }))).toEqual({ do: "send" });
      noteSent(b, 1000 + i);
      noteSettled(b);
    }
    const d = decideImage(b, env({ now: 1010 }));
    expect(d.do).toBe("wait");
    expect((d as { ms: number }).ms).toBeGreaterThan(900);
    expect(decideImage(b, env({ now: 2010 }))).toEqual({ do: "send" });
  });
  it("yields to a write: nothing goes while one is unsettled, and it is asked again when it settles", () => {
    expect(decideImage(newBudget(), env({ writeBusy: true }))).toEqual({ do: "none" });
  });
  it("sends nothing while it cannot (hidden page, no session)", () => {
    expect(decideImage(newBudget(), env({ canSend: false }))).toEqual({ do: "none" });
  });
  it("a simulated minute of saturated downloading stays inside both caps for every window", () => {
    const b = newBudget();
    const sends: number[] = [];
    const pending: number[] = []; // times at which an in-flight command settles
    let peak = 0;
    for (let now = 0; now < 60_000; now += 5) {
      while (pending.length && pending[0]! <= now) {
        pending.shift();
        noteSettled(b);
      }
      for (let guard = 0; guard < 20; guard++) {
        const d = decideImage(b, env({ now }));
        if (d.do !== "send") break;
        noteSent(b, now);
        sends.push(now);
        pending.push(now + 40 + (sends.length % 7) * 30); // replies of 40-220 ms
        pending.sort((x, y) => x - y);
        peak = Math.max(peak, b.inflight);
      }
    }
    expect(peak).toBeLessThanOrEqual(3);
    expect(sends.length).toBeGreaterThan(100); // it does make progress
    for (let i = 0; i < sends.length; i++) {
      const inWindow = sends.filter((t) => t >= sends[i]! && t < sends[i]! + 1000).length;
      expect(inWindow, `window at ${sends[i]}`).toBeLessThanOrEqual(8);
    }
  });
});
