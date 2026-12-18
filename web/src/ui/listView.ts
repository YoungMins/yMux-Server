import { currentLang, t, type Key } from "../i18n";
import { desktopName } from "../model/desktops";
import { listSections, rowSubtitle, showsComputers, subtitleContext } from "../model/chat";
import { collapseKey, groupPanes, parseCollapsed, serializeCollapsed, summaryParts, toggleCollapsed, type PaneGroup, type StatusCounts } from "../model/groups";
import { comparePanes, formatSince } from "../model/panes";
import { paneHash, paneKey } from "../model/route";
import type { Pane } from "../protocol/messages";
import { accountBadge, connectionNotice, computerName, installHint, offlineSinceText, onlineText, statusDot, statusText } from "./common";
import { h, setChildren } from "./dom";
import { icon } from "./icons";
import { cardOf, cardStamp, managerCardEl } from "./managerCard";
import type { Ctx, View } from "./view";

const COLLAPSED_STORE = "ymux-remote-collapsed";
const SUMMARY_KEY: Record<keyof StatusCounts, Key> = { waiting: "list.nWaiting", working: "list.nWorking", done: "list.nDone", idle: "list.nIdle" };

function loadCollapsed(): Set<string> {
  try {
    return parseCollapsed(localStorage.getItem(COLLAPSED_STORE));
  } catch {
    return new Set();
  }
}
function saveCollapsed(set: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_STORE, serializeCollapsed(set));
  } catch {
    /* storage unavailable: the choice lasts until the page closes */
  }
}

export interface ListView extends View {
  /** Marks the open conversation (wide screens show list and conversation side by side). */
  select: (key: string | null) => void;
}

function subtitleOf(el: HTMLElement, now: number): string {
  const since = Number(el.dataset.since);
  return rowSubtitle({
    ws: el.dataset.ws ?? "",
    computer: el.dataset.computer ? el.dataset.computer : null,
    status: el.dataset.status ?? "",
    since: since > 0 ? formatSince(since, now, currentLang()) : "",
  });
}

export function tickSince(root: ParentNode): void {
  const now = Date.now();
  for (const el of root.querySelectorAll<HTMLElement>("[data-sub]")) {
    const text = subtitleOf(el, now);
    if (el.textContent !== text) el.textContent = text;
  }
}

export function listView(ctx: Ctx): ListView {
  const body = h("div", { class: "list" });
  const live = h("div", { class: "sr-only", role: "status", "aria-live": "polite" });
  const notes = ctx.managerNotes;
  /** The phase each manager card was drawn in, so the clock can redraw one that has since stalled. */
  const drawn = new Map<string, string>();
  const el = h(
    "div",
    { class: "pane-col" },
    h(
      "header",
      { class: "topbar" },
      h("h1", { class: "topbar__title" }, t("app.name")),
      h("a", { class: "iconbtn", href: "#settings", "aria-label": t("nav.settings") }, icon("settings")),
    ),
    h("div", { class: "scroll" }, body, live),
  );
  let selected: string | null = null;

  const row = (desktopId: string, p: Pane, computer: string | null, inGroup: boolean): HTMLElement => {
    const key = paneKey({ desktopId, pane: p.pane });
    const mgr = ctx.fleet.get(desktopId)?.remote.state.manager;
    const isManager = !!mgr && mgr.pane === p.pane && (mgr.state === "on" || mgr.state === "starting");
    // the computer's header (shown whenever `computer` is given) and the group header already say these
    const ctxt = subtitleContext({ ws: p.ws, computer, inGroup, computerHeader: computer !== null });
    const subText = h("span", {
      class: "row__subtext",
      "data-sub": "",
      "data-ws": ctxt.ws,
      "data-computer": ctxt.computer ?? "",
      "data-status": statusText(p.status),
      "data-since": p.since_ms > 0 ? String(p.since_ms) : null,
    });
    // status/time text first, then the account badge; the text gives way before the badge does
    const sub = h("span", { class: "row__sub" }, subText, accountBadge(p));
    return h(
      "a",
      {
        class: `row row--${p.status}`,
        href: paneHash({ desktopId, pane: p.pane }),
        "data-pane-key": key,
        "aria-current": key === selected ? "page" : null,
      },
      statusDot(p.status),
      h(
        "span",
        { class: "row__main" },
        h(
          "span",
          { class: "row__top" },
          h("span", { class: "row__title" }, p.title || t("list.untitled")),
          isManager ? h("span", { class: "mbadge" }, t("mgr.title")) : null,
          p.status === "waiting" ? h("span", { class: "pill" }, t("list.needsAnswer")) : null,
        ),
        sub,
      ),
    );
  };

  let collapsed = loadCollapsed();
  /** A workspace's header (its toggle) and, below it, its panes; tapping the header hides or shows them. */
  const groupEl = (desktopId: string, index: number, g: PaneGroup, computer: string | null): HTMLElement => {
    const key = collapseKey(desktopId, g.label);
    const id = `wsg-${desktopId}-${index}`;
    const rows = h("div", { class: "wsgroup__rows", id }, ...g.panes.map((p) => row(desktopId, p, computer, true)));
    const summary = summaryParts(g.counts)
      .map((x) => t(SUMMARY_KEY[x.status as keyof StatusCounts], { n: x.n }))
      .join(" · ");
    const toggle = h(
      "button",
      {
        class: "wsgroup__toggle",
        type: "button",
        "aria-controls": id,
        onclick: () => {
          collapsed = toggleCollapsed(collapsed, key);
          saveCollapsed(collapsed);
          paint();
        },
      },
      h("span", { class: "wsgroup__chev", "aria-hidden": "true" }),
      h("span", { class: "wsgroup__name" }, g.label || t("list.noWorkspace")),
      h("span", { class: "wsgroup__count", "aria-label": t("list.nPanes", { n: g.total }) }, String(g.total)),
      summary ? h("span", { class: "wsgroup__sum" }, summary) : null,
      // a group that gains a waiting pane while collapsed stays collapsed, but says so
      g.counts.waiting > 0 ? h("span", { class: "pill wsgroup__badge" }, t("list.needsYou", { n: g.counts.waiting })) : null,
    );
    const paint = (): void => {
      const open = !collapsed.has(key);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.title = t(open ? "list.collapse" : "list.expand");
      rows.hidden = !open;
    };
    paint();
    return h("div", { class: "wsgroup" }, h("div", { class: "wsgroup__head" }, toggle), rows);
  };

  /** Back to the button that had focus; if it is now disabled or gone, the first enabled one of that card, else its heading. */
  const refocus = (name: string): void => {
    const cut = name.lastIndexOf(":");
    const id = name.slice(0, cut);
    const mine = [...body.querySelectorAll<HTMLElement>("[data-mgr]")].filter((b) => b.dataset.mgr?.startsWith(`${id}:`));
    const usable = (b: HTMLElement): boolean => b.tagName !== "BUTTON" || !(b as HTMLButtonElement).disabled;
    const buttons = mine.filter((b) => b.tagName === "BUTTON");
    (mine.find((b) => b.dataset.mgr === name && usable(b)) ?? buttons.find(usable) ?? mine.find((b) => b.tagName !== "BUTTON"))?.focus();
  };

  const render = (): void => {
    const entries = ctx.fleet.entries();
    notes.prune(entries.map((e) => e.pairing.desktopId));
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.mgr ?? null;
    // a start that just finished (or failed) is said once, whichever list view happens to be drawn
    for (const e of entries) {
      const done = notes.finished(e.pairing.desktopId, cardOf(e.pairing.desktopId, e.remote, notes, Date.now()).phase);
      if (done) live.textContent = t(done === "on" ? "mgr.announce.on" : "mgr.announce.failed");
    }
    const sections = listSections(
      entries.map((e) => ({
        desktopId: e.pairing.desktopId,
        name: computerName(desktopName(e.remote.state.session?.name, e.pairing.desktopName)),
        panes: e.remote.state.panes,
      })),
    );
    const multi = showsComputers(sections);
    const parts: (Node | null)[] = [];
    if (!multi) {
      const only = entries[0]?.remote;
      const notice = only ? connectionNotice(only) : null;
      if (notice) parts.push(h("p", { class: "notice", role: "status" }, notice));
    }
    parts.push(installHint());
    for (const s of sections) {
      const entry = ctx.fleet.get(s.desktopId);
      if (!entry) continue;
      if (multi) {
        const since = offlineSinceText(entry.remote);
        const notice = connectionNotice(entry.remote);
        parts.push(
          h(
            "div",
            { class: "section" },
            h("h2", { class: "section__name" }, s.name),
            h("span", { class: "section__state" }, onlineText(entry.remote)),
            since ? h("span", { class: "section__state" }, since) : null,
          ),
        );
        if (notice) parts.push(h("p", { class: "notice", role: "status" }, notice));
      }
      const card = managerCardEl({
        desktopId: s.desktopId,
        remote: entry.remote,
        notes,
        refresh: () => notes.emit(null),
        announce: (text) => notes.emit(text),
        open: (pane) => ctx.go(paneHash({ desktopId: s.desktopId, pane })),
      });
      if (card) parts.push(card);
      if (s.panes.length === 0 && entry.remote.state.panes !== null) {
        parts.push(h("p", { class: "muted pad" }, t("list.empty")));
      }
      // One workspace (or none): the flat attention-first list as before. Several: a collapsible group
      // each, in the computer's own workspace order, attention-first inside every group.
      const groups = groupPanes(entry.remote.state.panes ?? [], comparePanes);
      if (groups.length <= 1) {
        for (const p of s.panes) parts.push(row(s.desktopId, p, multi ? s.name : null, false));
      } else {
        groups.forEach((g, i) => parts.push(groupEl(s.desktopId, i, g, multi ? s.name : null)));
      }
    }
    setChildren(body, ...parts);
    tickSince(body);
    drawn.clear();
    for (const c of body.querySelectorAll<HTMLElement>("[data-desk]")) drawn.set(c.dataset.desk ?? "", c.dataset.stamp ?? "");
    // a repaint must not drop the keyboard focus from a card button
    if (focused) refocus(focused);
  };

  render();
  const unsubFleet = ctx.fleet.subscribe(render);
  const unsubNotes = notes.subscribe((say) => {
    if (say) live.textContent = say;
    render();
  });
  const unsub = (): void => {
    unsubFleet();
    unsubNotes();
  };
  const timer = setInterval(() => {
    tickSince(body);
    // a card changes by the clock alone when it stalls, when a result line fades, or when an armed button lapses
    const now = Date.now();
    for (const e of ctx.fleet.entries()) {
      const id = e.pairing.desktopId;
      const have = drawn.get(id);
      if (have !== undefined && have !== cardStamp(id, e.remote, notes, now)) return render();
    }
  }, 1000);
  return {
    el,
    select: (key) => {
      selected = key;
      for (const a of body.querySelectorAll<HTMLElement>("[data-pane-key]")) {
        if (a.dataset.paneKey === key) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
      }
    },
    destroy: () => {
      unsub();
      clearInterval(timer);
    },
  };
}
