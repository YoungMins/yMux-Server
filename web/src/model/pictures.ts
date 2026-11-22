// Pictures in the conversation (PROTOCOL.md 5.2, `image`). Pure: no DOM, no sockets, no clock of its own.
//
// One picture is fetched in parts (`Download`), checked by the FILE SIGNATURE of the assembled bytes
// (the desktop's word for the type is not trusted), and kept in a small LRU (`Lru`) of finished
// pictures. `decideImage` is the budget that keeps picture traffic from starving everything else.
import { IMAGE_PART_BYTES, type ImagePart, type ImageRef, type ImageType } from "../protocol/messages";
import { throttleMs } from "./chatSchedule";

// ---- what a file is -----------------------------------------------------------------------

const startsWith = (b: Uint8Array, sig: readonly number[], at = 0): boolean => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/** The format a file really is, from its first bytes; null for anything else (SVG and HTML included). */
export function sniffType(b: Uint8Array): ImageType | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "image/gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "image/webp";
  return null;
}

/** More than this many pixels is never decoded on a phone (128 MB). */
export const MAX_PIXELS = 32_000_000;

const u16be = (b: Uint8Array, i: number): number => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number): number => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number): number => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const be32 = (b: Uint8Array, i: number): number => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;

export interface Dims {
  w: number;
  h: number;
}
const dims = (w: number, h: number): Dims | null => (w > 0 && h > 0 ? { w, h } : null);
/** GIF: how far into the file the first image descriptor is looked for (its blocks are walked by length). */
const GIF_SCAN_BYTES = 256 * 1024;
/** JPEG: segments walked before a frame header, and fill bytes skipped, before giving up. */
const JPEG_MAX_SEGMENTS = 2000;
const JPEG_MAX_FILL = 65536;
/** JPEG: stray (non-marker) bytes tolerated between segments, in total. */
const JPEG_MAX_JUNK = 64 * 1024;

/**
 * Width and height a decoder will allocate, from the file header; null when it cannot be told
 * (cut, odd or missing fields, zero sides). The file is already known to be of `type`.
 */
export function sniffSize(b: Uint8Array, type: ImageType): Dims | null {
  switch (type) {
    case "image/png":
      return b.length >= 24 && String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!) === "IHDR" ? dims(be32(b, 16), be32(b, 20)) : null;
    case "image/gif": {
      // The canvas a decoder makes covers the logical screen AND the first frame: take both bounds.
      if (b.length < 13) return null;
      const w = u16le(b, 6);
      const h = u16le(b, 8);
      let i = 13 + (b[10]! & 0x80 ? 3 * 2 ** ((b[10]! & 7) + 1) : 0);
      const limit = Math.min(b.length, GIF_SCAN_BYTES);
      while (i < limit) {
        const m = b[i]!;
        if (m === 0x2c) {
          if (i + 9 > b.length) return null;
          return dims(Math.max(w, u16le(b, i + 1) + u16le(b, i + 5)), Math.max(h, u16le(b, i + 3) + u16le(b, i + 7)));
        }
        if (m !== 0x21) return null; // trailer or garbage before any frame
        i += 2; // introducer and label, then data sub-blocks up to a zero length
        while (i < limit) {
          const n = b[i]!;
          i += 1 + n;
          if (n === 0) break;
        }
      }
      return null;
    }
    case "image/jpeg": {
      // Walk the segments by their length fields (a big EXIF or ICC segment is jumped, not scanned).
      // Anything that is not a marker where one must be, too many segments, or the scan before a
      // frame header: unknown.
      let i = 2;
      let fill = 0;
      let junk = 0;
      let segments = 0;
      while (segments < JPEG_MAX_SEGMENTS) {
        if (i + 9 >= b.length) return null;
        // stray bytes between segments (decoders skip them): scan on to the next marker, within a bound
        if (b[i] !== 0xff || b[i + 1] === 0x00) {
          if (++junk > JPEG_MAX_JUNK) return null;
          i++;
          continue;
        }
        const m = b[i + 1]!;
        if (m === 0xff) {
          if (++fill > JPEG_MAX_FILL) return null; // fill bytes before a marker
          i++;
          continue;
        }
        segments++;
        if (m === 0xda || m === 0xd9) return null; // the scan began, or the file ended, with no frame header
        // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC)
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return dims(u16be(b, i + 7), u16be(b, i + 5));
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
          i += 2; // markers without a length
        } else {
          const len = u16be(b, i + 2);
          if (len < 2) return null;
          i += 2 + len;
        }
      }
      return null;
    }
    case "image/webp": {
      if (b.length < 16) return null;
      const kind = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
      if (kind === "VP8X") return b.length >= 30 ? dims(1 + u24le(b, 24), 1 + u24le(b, 27)) : null;
      if (kind === "VP8L") {
        if (b.length < 25 || b[20] !== 0x2f) return null;
        const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
        return dims((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
      if (kind === "VP8 ") {
        if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
        return dims(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
      }
      return null;
    }
  }
}

export function sniffPixels(b: Uint8Array, type: ImageType): number | null {
  const d = sniffSize(b, type);
  return d ? d.w * d.h : null;
}

/** An <img> is attached by itself only for known dimensions of at most this many pixels (decoded: 4 bytes each). */
export const AUTO_ATTACH_PIXELS = 4_000_000;
/** The pictures with an <img> attached at once may total at most this many pixels (about 96 MB decoded). */
export const ATTACHED_PIXEL_BUDGET = 24_000_000;
export const canAutoShow = (d: Dims | null): boolean => d !== null && d.w * d.h <= AUTO_ATTACH_PIXELS;
/** Unknown dimensions are costed as the largest picture allowed. */
export const attachCost = (d: Dims | null): number => (d ? d.w * d.h : MAX_PIXELS);

/**
 * Which attached pictures go back to placeholders so that one costing `incoming` fits the budget.
 * `attached` is least recently viewed first; `keep` names one that must stay (shown full screen).
 * A picture alone may exceed the budget.
 */
export function planDetach(attached: { key: string; cost: number }[], incoming: number, keep: (key: string) => boolean, budget = ATTACHED_PIXEL_BUDGET): string[] {
  let total = incoming + attached.reduce((n, a) => n + a.cost, 0);
  const drop: string[] = [];
  for (const a of attached) {
    if (total <= budget) break;
    if (keep(a.key)) continue;
    drop.push(a.key);
    total -= a.cost;
  }
  return drop;
}

// ---- labels -------------------------------------------------------------------------------

export const typeLabel = (t: ImageType): string => t.slice(6).toUpperCase();

export function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Up to this size a picture loads by itself when its tile scrolls into view; larger ones on a tap. */
export const AUTO_LOAD_MAX = 300 * 1024;
export const autoLoads = (size: number): boolean => size <= AUTO_LOAD_MAX;

// ---- one picture --------------------------------------------------------------------------

export const MAX_PARTS_IN_FLIGHT = 3;
/** A part that fails is asked again this many times before the picture is given up on. */
export const MAX_PART_RETRIES = 3;
const BACKOFF_MS = [500, 1500, 3500];
/** `busy` and `rate_limited` mean "slower, please": five retries, further apart. */
export const SLOW_BACKOFF_MS = [2000, 4000, 8000, 10000, 10000];
/** Delay before retry number `failures` (1-based) after an `internal`, `timeout` or other error. */
export const retryDelayMs = (failures: number): number => BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;

export type PartOutcome = { kind: "part"; part: ImagePart } | { kind: "gone" } | { kind: "error"; code: string };
export type DownloadPhase = "loading" | "done" | "gone" | "failed";
export type FailReason =
  | "mismatch"
  | "signature"
  | "size"
  | "toolarge"
  /** The header does not give the size the picture decodes to: never decoded. */
  | "nodims"
  | "network"
  | "decode"
  /** The desktop does not know `image` (an older yMux). */
  | "unsupported"
  /** The desktop refused the request (`forbidden`, `bad_request`). */
  | "refused";

/**
 * The state machine of one picture. It hands out parts in order (at most 3 in flight), takes each
 * reply, and assembles the file only when every part is present and the lengths add up; then the
 * signature must match the type the descriptor declared, or nothing is shown. To cancel, drop it:
 * a late reply to a dropped one changes nothing anyone looks at.
 */
export class Download {
  phase: DownloadPhase = "loading";
  reason: FailReason | undefined;
  /** The assembled file, only when `phase === "done"`. */
  bytes: Uint8Array | undefined;
  /** The type the signature proved, only when `phase === "done"`. */
  verified: ImageType | undefined;
  /** What the header says it decodes to, null when unknown; only when `phase === "done"`. */
  dims: Dims | null = null;
  readonly total: number;
  private have: (Uint8Array | undefined)[];
  private inflight = new Set<number>();
  private failures: number[];
  private notBefore: number[];

  constructor(
    readonly conv: string,
    readonly ref: ImageRef,
  ) {
    this.total = Math.max(1, Math.ceil(ref.size / IMAGE_PART_BYTES));
    this.have = new Array<Uint8Array | undefined>(this.total).fill(undefined);
    this.failures = new Array<number>(this.total).fill(0);
    this.notBefore = new Array<number>(this.total).fill(0);
  }

  progress(): { done: number; total: number } {
    return { done: this.have.filter((x) => x !== undefined).length, total: this.total };
  }

  /** The lowest part to ask now, or null (all asked, in backoff, or the limit of in-flight parts is reached). */
  candidate(now: number, max = MAX_PARTS_IN_FLIGHT): number | null {
    if (this.phase !== "loading" || this.inflight.size >= max) return null;
    for (let i = 0; i < this.total; i++) if (this.have[i] === undefined && !this.inflight.has(i) && this.notBefore[i]! <= now) return i;
    return null;
  }

  markSent(i: number): void {
    this.inflight.add(i);
  }

  /** Milliseconds until a part in backoff may be asked again; null when none waits. */
  retryIn(now: number): number | null {
    if (this.phase !== "loading") return null;
    let best: number | null = null;
    for (let i = 0; i < this.total; i++) {
      if (this.have[i] !== undefined || this.inflight.has(i) || this.notBefore[i]! <= now) continue;
      const ms = this.notBefore[i]! - now;
      if (best === null || ms < best) best = ms;
    }
    return best;
  }

  /** The reply to part `i`. */
  accept(i: number, out: PartOutcome, now: number): void {
    if (this.phase !== "loading") return;
    this.inflight.delete(i);
    if (this.have[i] !== undefined) return;
    if (out.kind === "gone") return this.end("gone");
    if (out.kind === "error") {
      // final at once: asking again cannot change the answer
      if (out.code === "unknown_op") return this.end("failed", "unsupported");
      if (out.code === "forbidden" || out.code === "bad_request") return this.end("failed", "refused");
      const delays = out.code === "busy" || out.code === "rate_limited" ? SLOW_BACKOFF_MS : BACKOFF_MS;
      this.failures[i] = this.failures[i]! + 1;
      if (this.failures[i]! > delays.length) this.end("failed", "network");
      else this.notBefore[i] = now + delays[this.failures[i]! - 1]!;
      return;
    }
    const p = out.part;
    // every part must say what the descriptor said (and so what every other part says)
    if (p.part !== i || p.conv !== this.conv || p.id !== this.ref.id || p.type !== this.ref.type || p.size !== this.ref.size || p.parts !== this.total) {
      return this.end("failed", "mismatch");
    }
    this.have[i] = p.bytes;
    if (this.have.every((x) => x !== undefined)) this.assemble();
  }

  private assemble(): void {
    const parts = this.have as Uint8Array[];
    if (parts.reduce((n, x) => n + x.length, 0) !== this.ref.size) return this.end("failed", "size");
    const bytes = new Uint8Array(this.ref.size);
    let at = 0;
    for (const x of parts) {
      bytes.set(x, at);
      at += x.length;
    }
    const type = sniffType(bytes);
    if (type === null || type !== this.ref.type) return this.end("failed", "signature");
    const size = sniffSize(bytes, type);
    // a picture whose size cannot be read is never decoded: it could be anything
    if (size === null) return this.end("failed", "nodims");
    if (size.w * size.h > MAX_PIXELS) return this.end("failed", "toolarge");
    this.dims = size;
    this.bytes = bytes;
    this.verified = type;
    this.have = [];
    this.phase = "done";
  }

  /** Gives the picture up (the browser could not decode what was assembled). */
  abort(reason: FailReason): void {
    this.end("failed", reason);
  }

  private end(phase: "gone" | "failed", reason?: FailReason): void {
    this.phase = phase;
    this.reason = reason;
    this.have = this.have.map(() => undefined);
  }
}

// ---- memory -------------------------------------------------------------------------------

export const MAX_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_COUNT = 12;

/** Finished pictures, least recently used first out. Holds descriptions only: the owner revokes what is evicted. */
export class Lru<V extends { size: number }> {
  private map = new Map<string, V>();
  private bytes = 0;

  constructor(
    private readonly maxBytes = MAX_CACHE_BYTES,
    private readonly maxCount = MAX_CACHE_COUNT,
  ) {}

  get size(): number {
    return this.map.size;
  }
  /** Keys, least recently used first. */
  keys(): string[] {
    return [...this.map.keys()];
  }
  get totalBytes(): number {
    return this.bytes;
  }
  has(key: string): boolean {
    return this.map.has(key);
  }
  /** Without counting as a use. */
  peek(key: string): V | undefined {
    return this.map.get(key);
  }
  /** A use: the entry becomes the newest. */
  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  /** Adds `v` and returns what was evicted to make room. `keep` names entries that must stay (one shown full screen). */
  put(key: string, v: V, keep: (key: string) => boolean = () => false): [string, V][] {
    const old = this.map.get(key);
    if (old !== undefined) {
      this.bytes -= old.size;
      this.map.delete(key);
    }
    this.map.set(key, v);
    this.bytes += v.size;
    const evicted: [string, V][] = [];
    for (const [k, x] of this.map) {
      if (this.map.size <= this.maxCount && this.bytes <= this.maxBytes) break;
      if (k === key || keep(k)) continue;
      this.map.delete(k);
      this.bytes -= x.size;
      evicted.push([k, x]);
    }
    return evicted;
  }

  delete(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.bytes -= v.size;
    }
    return v;
  }

  clear(): V[] {
    const all = [...this.map.values()];
    this.map.clear();
    this.bytes = 0;
    return all;
  }
}

// ---- the command budget -------------------------------------------------------------------

/** Of the 8 commands a desktop holds at once, pictures may take 3; chat, peek and writes keep the rest. */
export const MAX_IMAGE_INFLIGHT = 3;
/** Of the 20 commands a second the server allows a device, pictures may take 8; chat polls (4) and peeks (1) fit with room to spare. */
export const MAX_IMAGE_PER_SEC = 8;

export interface Budget {
  /** `image` commands sent and not yet answered, across every download. */
  inflight: number;
  /** Send times of the last second (a monotonic clock), pruned by `decideImage`. */
  sentAt: number[];
}
export const newBudget = (): Budget => ({ inflight: 0, sentAt: [] });
export const noteSent = (b: Budget, now: number): void => {
  b.inflight++;
  b.sentAt.push(now);
};
export const noteSettled = (b: Budget): void => {
  b.inflight = Math.max(0, b.inflight - 1);
};

export interface ImageEnv {
  now: number;
  /** The page is visible and the link has a session. */
  canSend: boolean;
  /** A write (answer, interrupt, prompt) has been started and not settled. */
  writeBusy: boolean;
}
export type ImageDecision = { do: "send" } | { do: "wait"; ms: number } | { do: "none" };

/**
 * Whether one more `image` command may leave now. Pictures never take what the rest needs:
 *  - a write in progress holds them back entirely (writes go first); they are asked again when it settles;
 *  - at most MAX_IMAGE_INFLIGHT are on the wire, so the desktop's 8 slots are never filled by them;
 *  - at most MAX_IMAGE_PER_SEC a second, so the server's 20 a second leaves chat and peek their share.
 * `none` means "asked again when something settles"; `wait` carries the time until the rate allows one.
 */
export function decideImage(b: Budget, env: ImageEnv): ImageDecision {
  if (!env.canSend || env.writeBusy) return { do: "none" };
  if (b.inflight >= MAX_IMAGE_INFLIGHT) return { do: "none" };
  const ms = throttleMs(b.sentAt, env.now, MAX_IMAGE_PER_SEC);
  return ms > 0 ? { do: "wait", ms } : { do: "send" };
}
