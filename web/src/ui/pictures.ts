// The pictures of a conversation as tiles. A tile is a fixed-size placeholder (format and size, a
// button) that becomes a thumbnail when its picture is held; a tap on a thumbnail opens the viewer.
// Tiles are kept per picture and moved between repaints, so a loaded thumbnail is never rebuilt.
// DOM is built with h() only; the only `src` is the object URL the store made for verified bytes.
import { t } from "../i18n";
import type { PictureStore } from "../model/pictureStore";
import { humanSize, typeLabel } from "../model/pictures";
import { trackHeight } from "../model/scrollKeep";
import type { ChatItem, ImageRef } from "../protocol/messages";
import { h, setChildren } from "./dom";
import { openViewer, type Viewer } from "./pictureViewer";

interface Tile {
  ref: ImageRef;
  el: HTMLElement;
  /** The object URL the shown <img> has, "" when it shows none. */
  shown: string;
  /** Last measured height; null until measured. */
  height: number | null;
}

export interface PicturesOpts {
  store: PictureStore;
  /** The scrolling element the tiles live in (for "scrolled into view"). */
  root: HTMLElement;
  /** A tile changed height from `before` to `after` px: the owner keeps what the reader is looking at where it is. */
  onResize: (tile: HTMLElement, before: number, after: number) => void;
}

export interface Pictures {
  /** The tiles for an item's pictures, or null when it has none. */
  tilesFor(item: ChatItem): HTMLElement | null;
  dispose(): void;
}

export function createPictures(opts: PicturesOpts): Pictures {
  const { store } = opts;
  const tiles = new Map<string, Tile>();
  const byEl = new Map<Element, Tile>();
  let viewer: { id: string; v: Viewer } | null = null;

  const io =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              const tile = e.isIntersecting ? byEl.get(e.target) : undefined;
              if (!tile) continue;
              store.touch(tile.ref.id); // what is on screen is the last to be dropped
              store.autoLoad(tile.ref);
            }
          },
          { root: opts.root, rootMargin: "300px 0px" },
        );

  const ro =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          for (const e of entries) {
            const tile = byEl.get(e.target);
            if (!tile) continue;
            const t = trackHeight(tile.height, e.target.getBoundingClientRect().height, tile.el.isConnected);
            tile.height = t.height;
            if (t.change) opts.onResize(tile.el, t.change.before, t.change.after);
          }
        });

  function open(tile: Tile): void {
    const s = store.state(tile.ref);
    if (s.phase !== "done") return;
    viewer?.v.close();
    const id = tile.ref.id;
    store.pin(id);
    store.touch(id);
    const v = openViewer(s.url, () => {
      store.unpin(id);
      if (viewer?.id === id) viewer = null;
    });
    viewer = { id, v };
  }

  function paint(tile: Tile): void {
    const s = store.state(tile.ref);
    tile.el.dataset.state = s.phase === "done" && !s.shown ? "held" : s.phase;
    const meta = h("span", { class: "pic__meta" }, `${typeLabel(tile.ref.type)} · ${humanSize(tile.ref.size)}`);
    if (s.phase === "done" && !s.shown) {
      // held but not decoded: large (or of unknown dimensions), or sent back to make room for another
      tile.shown = "";
      const dims = s.dims ? h("span", { class: "pic__meta" }, `${s.dims.w}×${s.dims.h}`) : null;
      setChildren(tile.el, meta, dims, h("button", { class: "pic__btn", type: "button", onclick: () => store.show(tile.ref.id) }, t("pic.show")));
      return;
    }
    if (s.phase === "done") {
      if (tile.shown === s.url) return;
      tile.shown = s.url;
      const img = h("img", {
        class: "pic__img",
        src: s.url,
        alt: t("pic.alt"),
        decoding: "async",
        onerror: () => store.broken(tile.ref.id),
      });
      setChildren(tile.el, h("button", { class: "pic__open", type: "button", onclick: () => open(tile) }, img));
      return;
    }
    tile.shown = "";
    const retry = (): HTMLElement => h("button", { class: "pic__btn", type: "button", onclick: () => store.load(tile.ref) }, t("pic.retry"));
    if (s.phase === "idle") {
      setChildren(tile.el, meta, h("button", { class: "pic__btn", type: "button", onclick: () => store.load(tile.ref) }, t("pic.load")));
    } else if (s.phase === "loading") {
      setChildren(tile.el, meta, h("span", { class: "pic__status", role: "status" }, t("pic.loading", { done: s.done, total: s.total })));
    } else if (s.phase === "gone") {
      setChildren(tile.el, meta, h("span", { class: "pic__status" }, t("pic.gone")));
    } else if (s.reason === "toolarge" || s.reason === "nodims" || s.reason === "unsupported") {
      // final: asking again, or showing it anyway, would not help
      const key = s.reason === "toolarge" ? "pic.tooLarge" : s.reason === "nodims" ? "pic.cannotShow" : "pic.unsupported";
      setChildren(tile.el, meta, h("span", { class: "pic__status" }, t(key)));
    } else {
      setChildren(tile.el, meta, h("span", { class: "pic__status" }, t("pic.failed")), retry());
    }
  }

  function tile(ref: ImageRef): Tile {
    let tl = tiles.get(ref.id);
    if (!tl) {
      tl = { ref, el: h("div", { class: "pic" }), shown: "", height: null };
      tiles.set(ref.id, tl);
      byEl.set(tl.el, tl);
      paint(tl);
      io?.observe(tl.el);
      ro?.observe(tl.el);
    }
    return tl;
  }

  /** A new conversation: every tile is dropped (the store has already let go of the pictures). */
  function reset(): void {
    viewer?.v.close();
    for (const tl of tiles.values()) {
      io?.unobserve(tl.el);
      ro?.unobserve(tl.el);
    }
    tiles.clear();
    byEl.clear();
  }

  const unsub = store.subscribe((c) => {
    if (c === null) {
      reset();
      return;
    }
    const tl = tiles.get(c);
    if (tl) paint(tl);
    if (viewer?.id === c && tl && store.state(tl.ref).phase !== "done") viewer.v.close();
  });

  return {
    tilesFor: (item) => (item.images?.length ? h("div", { class: "pics" }, ...item.images.map((r) => tile(r).el)) : null),
    dispose: () => {
      unsub();
      reset();
      io?.disconnect();
      ro?.disconnect();
    },
  };
}
