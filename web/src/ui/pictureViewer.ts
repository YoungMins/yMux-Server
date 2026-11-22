// The full-screen picture: a dark backdrop, the picture fitted to the screen, native scrolling when
// shown at 1x. Closes on a tap (while fitted), the Close button, Escape or the browser's back.
// The only address it ever uses is the object URL it is given.
import { t } from "../i18n";
import { h } from "./dom";

export interface Viewer {
  close(): void;
}

const DOUBLE_TAP_MS = 300;
/** A single tap closes only after this long, so that a second tap can still make it a double tap. */
const CLOSE_DELAY_MS = 280;

export function openViewer(url: string, onClosed: () => void): Viewer {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let zoomed = false;
  let closed = false;
  let pushed = false;
  let lastTap = 0;
  let tapTimer: ReturnType<typeof setTimeout> | null = null;

  const img = h("img", { class: "viewer__img", src: url, alt: t("pic.alt"), decoding: "async", draggable: "false" });
  const scroller = h("div", { class: "viewer__scroll", tabindex: "-1" }, img);
  const closeBtn = h("button", { class: "viewer__close", type: "button", onclick: () => close(true) }, t("pic.close"));
  const root = h("div", { class: "viewer", role: "dialog", "aria-modal": "true", "aria-label": t("pic.alt") }, scroller, closeBtn);

  const toggleZoom = (): void => {
    zoomed = !zoomed;
    root.classList.toggle("is-zoom", zoomed);
    if (zoomed) {
      // 1x is usually larger than the screen: start in the middle of it
      requestAnimationFrame(() => {
        scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) / 2;
        scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
      });
    }
  };

  scroller.addEventListener("click", (ev) => {
    const now = Date.now();
    if (ev.target === img) {
      if (now - lastTap < DOUBLE_TAP_MS) {
        lastTap = 0;
        if (tapTimer) clearTimeout(tapTimer);
        tapTimer = null;
        toggleZoom();
        return;
      }
      lastTap = now;
      if (!zoomed) tapTimer = setTimeout(() => close(true), CLOSE_DELAY_MS);
    } else if (!zoomed) {
      close(true);
    }
  });

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      close(true);
    } else if (ev.key === "Tab") {
      // the Close button is the only control: focus stays on it
      ev.preventDefault();
      closeBtn.focus();
    }
  };
  const onPop = (): void => close(false);

  function close(fromUi: boolean): void {
    if (closed) return;
    closed = true;
    if (tapTimer) clearTimeout(tapTimer);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("popstate", onPop);
    root.remove();
    // our own history entry is still there when the viewer was closed by a control, not by "back"
    // (only while that entry is still the current one: a navigation since then must not be undone)
    if (fromUi && pushed && history.state?.pictureViewer === true) {
      try {
        history.back();
      } catch {
        /* nothing to undo */
      }
    }
    opener?.focus();
    onClosed();
  }

  document.body.append(root);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("popstate", onPop);
  try {
    // "back" closes the viewer instead of leaving the conversation (the hash does not change)
    history.pushState({ pictureViewer: true }, "");
    pushed = true;
  } catch {
    /* no history entry: back leaves the screen, every other way of closing still works */
  }
  closeBtn.focus();
  return { close: () => close(true) };
}
