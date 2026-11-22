// Every picture of one pane's conversation: what is being fetched, what is held, and what is sent next.
// No DOM: object URLs, timers, the clock and the command channel come in through `StoreDeps`, so the
// whole thing runs under a fake clock in tests. One store belongs to one detail view and one
// conversation; a new conversation or the end of the view cancels everything.
import { parseImagePart, type Cmd, type ImageRef, type ImageType, type ReplyResult } from "../protocol/messages";
import {
  Download,
  Lru,
  attachCost,
  autoLoads,
  canAutoShow,
  decideImage,
  noteSent,
  noteSettled,
  planDetach,
  type Budget,
  type Dims,
  type FailReason,
  type PartOutcome,
} from "./pictures";

export interface StoreDeps {
  pane: string;
  /** Shared by every store: the picture command budget (see `decideImage`). */
  budget: Budget;
  request: (cmd: Cmd) => Promise<ReplyResult>;
  /** A monotonic clock, ms. */
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
  /** The page is visible and the link has a session. */
  canSend: () => boolean;
  /** A write (answer, interrupt, prompt) is unsettled: pictures wait. */
  writeBusy: () => boolean;
  /** An object URL for the verified bytes; the blob's type is the VERIFIED one. */
  makeUrl: (bytes: Uint8Array, type: ImageType) => string;
  revokeUrl: (url: string) => void;
  /** This desktop, in this session, already answered `unknown_op` to `image`. */
  imageUnsupported: () => boolean;
  markImageUnsupported: () => void;
}

export type PicState =
  | { phase: "idle" }
  | { phase: "loading"; done: number; total: number }
  /** Held. `shown`: an <img> may be attached (the picture is decoded then); otherwise the tile asks for a tap. */
  | { phase: "done"; url: string; shown: boolean; dims: Dims | null }
  | { phase: "gone" }
  | { phase: "failed"; reason: FailReason };

interface Held {
  size: number;
  url: string;
  ref: ImageRef;
  dims: Dims | null;
  shown: boolean;
}

/** `id` is the picture that changed; null means everything did (a new conversation). */
export type Change = string | null;

export class PictureStore {
  private conv = "";
  /** Pictures being fetched, or that ended without a picture (gone, failed), in the order they were asked for. */
  private entries = new Map<string, Download>();
  private held = new Lru<Held>();
  private autoTried = new Set<string>();
  private pinned = new Set<string>();
  private listeners = new Set<(c: Change) => void>();
  private timer: unknown = null;
  private disposed = false;

  constructor(private readonly deps: StoreDeps) {}

  subscribe(fn: (c: Change) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The conversation these pictures belong to. A different one cancels every download and revokes every URL. */
  setConv(conv: string): void {
    if (conv === this.conv) return;
    this.reset();
    this.conv = conv;
  }

  state(ref: ImageRef): PicState {
    const h = this.held.peek(ref.id);
    if (h) return { phase: "done", url: h.url, shown: h.shown, dims: h.dims };
    const d = this.entries.get(ref.id);
    if (!d) return { phase: "idle" };
    if (d.phase === "loading") return { phase: "loading", ...d.progress() };
    if (d.phase === "gone") return { phase: "gone" };
    if (d.phase === "failed") return { phase: "failed", reason: d.reason ?? "network" };
    return { phase: "idle" };
  }

  /** A tap (or the retry button): fetch it unless it is already here, on its way, or gone. */
  load(ref: ImageRef): void {
    if (this.disposed || this.conv === "") return;
    const cur = this.state(ref).phase;
    if (cur !== "idle" && cur !== "failed") return;
    this.entries.delete(ref.id);
    const d = new Download(this.conv, ref);
    if (this.deps.imageUnsupported()) d.abort("unsupported"); // nothing is sent to a desktop that said it cannot
    this.entries.set(ref.id, d);
    this.notify(ref.id);
    this.pump();
  }

  /** The tile scrolled into view: a small picture loads by itself, once; a large one waits for a tap. */
  autoLoad(ref: ImageRef): void {
    if (this.autoTried.has(ref.id) || !autoLoads(ref.size)) return;
    this.autoTried.add(ref.id);
    if (this.state(ref).phase === "idle") this.load(ref);
  }

  /**
   * Lets the tile attach its <img> (a tap on "Show", or a small picture arriving). Pictures already
   * attached that no longer fit the decoded-pixel budget go back to placeholders, least recently
   * viewed first; their bytes stay held.
   */
  show(id: string): void {
    const h = this.held.peek(id);
    if (!h) return;
    if (!h.shown) {
      const attached = this.held.keys().flatMap((k) => {
        const x = this.held.peek(k)!;
        return k !== id && x.shown ? [{ key: k, cost: attachCost(x.dims) }] : [];
      });
      for (const k of planDetach(attached, attachCost(h.dims), (key) => this.pinned.has(key))) {
        this.held.peek(k)!.shown = false;
        this.notify(k);
      }
      h.shown = true;
      this.notify(id);
    }
    this.held.get(id);
  }

  /** A shown picture counts as used: it is the last to go. */
  touch(id: string): void {
    this.held.get(id);
  }
  pin(id: string): void {
    this.pinned.add(id);
  }
  unpin(id: string): void {
    this.pinned.delete(id);
  }

  /** The browser could not decode what was assembled: drop the URL and say so. */
  broken(id: string): void {
    const h = this.held.delete(id);
    if (!h) return;
    this.deps.revokeUrl(h.url);
    const d = new Download(this.conv, h.ref);
    d.abort("decode");
    this.entries.set(id, d);
    this.notify(id);
  }

  /** Something that held pictures back changed (a write settled, the page became visible, a session came). */
  wake(): void {
    if (!this.deps.imageUnsupported()) {
      // a new session of an updated desktop: what was given up as unsupported may be asked again
      for (const [id, d] of [...this.entries]) {
        if (d.phase === "failed" && d.reason === "unsupported") {
          this.entries.delete(id);
          this.notify(id);
        }
      }
    }
    this.pump();
  }

  dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.disposed = true;
    this.listeners.clear();
  }

  private reset(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    for (const h of this.held.clear()) this.deps.revokeUrl(h.url);
    this.entries.clear();
    this.autoTried.clear();
    this.pinned.clear();
    this.notify(null);
  }

  private notify(c: Change): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(c);
      } catch {
        /* a view bug must not stop the store */
      }
    }
  }

  /** Sends what may go now, in the order the pictures were asked for, and arms a timer for what must wait. */
  private pump(): void {
    if (this.disposed) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    let wakeMs: number | null = null;
    const sooner = (ms: number): void => {
      wakeMs = wakeMs === null ? ms : Math.min(wakeMs, ms);
    };
    outer: for (const [, d] of this.entries) {
      if (d.phase !== "loading") continue;
      for (;;) {
        const now = this.deps.now();
        const part = d.candidate(now);
        if (part === null) {
          const r = d.retryIn(now);
          if (r !== null) sooner(r);
          break;
        }
        const verdict = decideImage(this.deps.budget, { now, canSend: this.deps.canSend(), writeBusy: this.deps.writeBusy() });
        if (verdict.do === "wait") sooner(verdict.ms);
        if (verdict.do !== "send") break outer;
        this.send(d, part, now);
      }
    }
    if (wakeMs !== null) {
      this.timer = this.deps.setTimer(() => {
        this.timer = null;
        this.pump();
      }, wakeMs);
    }
  }

  private send(d: Download, part: number, now: number): void {
    d.markSent(part);
    noteSent(this.deps.budget, now);
    const cmd: Cmd = { op: "image", pane: this.deps.pane, conv: d.conv, id: d.ref.id, part };
    this.deps.request(cmd).then(
      (r) => this.settle(d, part, r),
      () => this.settle(d, part, { ok: false, code: "offline" }),
    );
  }

  private settle(d: Download, part: number, r: ReplyResult): void {
    noteSettled(this.deps.budget); // even for a cancelled download: the slot is free again
    if (this.disposed || this.entries.get(d.ref.id) !== d) return;
    d.accept(part, outcome(r), this.deps.now());
    if (!r.ok && r.code === "unknown_op") {
      this.deps.markImageUnsupported();
      // every other picture on its way gets the same answer: stop asking
      for (const [id, other] of this.entries) {
        if (other.phase === "loading") {
          other.abort("unsupported");
          this.notify(id);
        }
      }
    }
    if (d.phase === "done" && d.bytes && d.verified) {
      const url = this.deps.makeUrl(d.bytes, d.verified);
      this.entries.delete(d.ref.id);
      for (const [key, h] of this.held.put(d.ref.id, { size: d.ref.size, url, ref: d.ref, dims: d.dims, shown: false },(k) => this.pinned.has(k))) {
        this.deps.revokeUrl(h.url);
        this.notify(key);
      }
    }
    this.notify(d.ref.id);
    // only a small picture with known dimensions is decoded without being asked
    if (this.held.has(d.ref.id) && canAutoShow(d.dims)) this.show(d.ref.id);
    this.pump();
  }
}

function outcome(r: ReplyResult): PartOutcome {
  if (!r.ok) return { kind: "error", code: r.code };
  const p = parseImagePart(r.data);
  if (p === "gone") return { kind: "gone" };
  return p === null ? { kind: "error", code: "bad_reply" } : { kind: "part", part: p };
}
