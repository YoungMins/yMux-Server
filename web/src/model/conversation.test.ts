import { describe, expect, it } from "vitest";
import type { ChatItem, ChatPage } from "../protocol/messages";
import {
  MAX_KEPT,
  REPROBE_MS,
  applyPage,
  groupRows,
  items,
  fallsBackToScreen,
  isHardFailure,
  jumpLatest,
  kick,
  mergeImages,
  noteSoftFailure,
  requestRefresh,
  retryWaitMs,
  markUnsupported,
  newConversation,
  noteFailure,
  nextRequest,
  olderRequest,
  viewMode,
  withoutAskPill,
  type Conversation,
} from "./conversation";

const it_ = (id: number | string, role: ChatItem["role"] = "assistant"): ChatItem => ({ id: String(id), role, text: `m${id}`, ts: 0 });
const ids = (c: Conversation): string[] => items(c).map((i) => i.id);
const range = (a: number, b: number): ChatItem[] => Array.from({ length: b - a + 1 }, (_, i) => it_(a + i));
const pg = (over: Partial<ChatPage> & { items: ChatItem[] }): ChatPage => ({
  conv: "c1",
  agent: "claude",
  start: 0,
  end: 0,
  older: false,
  newer: false,
  ...over,
});
const T = 1_000_000;
const newest = (p: Partial<ChatPage> & { items: ChatItem[] }): Conversation => applyPage(newConversation(), {}, pg(p), T);

describe("conversation: busy and other soft failures", () => {
  it("busy never counts toward the 3-failure rule: the same request is asked again after 2, 4, 8, then 10 s", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    const req = olderRequest(c)!;
    expect(req).toEqual({ conv: "c1", before: 50 });
    const waits: number[] = [];
    for (let k = 0; k < 5; k++) {
      c = noteSoftFailure(c, T);
      waits.push(retryWaitMs(c, T));
      expect(olderRequest(c), `after ${k + 1} busy`).toEqual({ conv: "c1", before: 50 });
      expect(c.failCount).toBe(0);
    }
    expect(waits).toEqual([2000, 4000, 8000, 10000, 10000]);
    expect(retryWaitMs(c, T + 10_000)).toBe(0);
  });
  it("load older: busy three times then success keeps the history", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", after: 90 }, pg({ items: range(9, 10), start: 90, end: 99 }), T);
    for (let k = 0; k < 3; k++) c = noteSoftFailure(c, T);
    expect(olderRequest(c)).toEqual({ conv: "c1", before: 50 });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(1, 4), start: 10, end: 50 }), T + 30_000);
    expect(ids(c)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
    expect(c.softFails).toBe(0);
    expect(retryWaitMs(c, T + 30_000)).toBe(0);
  });
  it("polls wait out the backoff, and a success resets it", () => {
    let c = newest({ items: range(1, 2), end: 3 });
    c = noteSoftFailure(c, T);
    expect(nextRequest(c, T + 1000)).toBeNull();
    expect(nextRequest(c, T + 2000)).toEqual({ conv: "c1", after: 3 });
    c = noteSoftFailure(c, T + 2000);
    expect(retryWaitMs(c, T + 2000)).toBe(4000);
    c = applyPage(c, { conv: "c1", after: 3 }, pg({ items: [], start: 3, end: 3 }), T + 7000);
    expect(c.softFails).toBe(0);
    expect(retryWaitMs(c, T + 7000)).toBe(0);
  });
  it("only an unreadable page counts: three internal failures at one position ask the newest page", () => {
    expect(isHardFailure("internal")).toBe(true);
    expect(isHardFailure("bad_reply")).toBe(true);
    for (const code of ["busy", "rate_limited", "timeout", "offline", "session_changed", "not_delivered"]) expect(isHardFailure(code), code).toBe(false);
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    for (let k = 0; k < 3; k++) c = noteFailure(c, { conv: "c1", before: 50 });
    expect(olderRequest(c)).toEqual({});
  });
  it("a clock that went backwards does not stall the retry", () => {
    const c = noteSoftFailure(newest({ items: range(1, 2), end: 3 }), T);
    expect(retryWaitMs(c, T - 60_000)).toBe(0);
  });
});

describe("conversation: before the first load", () => {
  it("busy, rate limits and timeouts keep the loading state and keep retrying", () => {
    let c = newConversation();
    for (let k = 0; k < 6; k++) c = noteSoftFailure(c, T);
    expect(fallsBackToScreen(c)).toBe(false);
    expect(nextRequest(c, T + 1000)).toBeNull();
    expect(nextRequest(c, T + 10_000)).toEqual({}); // asked again once the backoff is over
  });
  it("two unreadable replies fall back to the screen; a success resets the count", () => {
    let c = newConversation();
    c = noteFailure(c, {});
    expect(fallsBackToScreen(c)).toBe(false);
    c = noteFailure(c, {});
    expect(fallsBackToScreen(c)).toBe(true);
    c = applyPage(c, {}, pg({ items: range(1, 2), end: 3 }), T);
    expect(fallsBackToScreen(c)).toBe(false);
  });
  it("soft failures do not add to hard ones", () => {
    let c = noteFailure(newConversation(), {});
    c = noteSoftFailure(noteSoftFailure(c, T), T);
    expect(fallsBackToScreen(c)).toBe(false);
  });
  it("once a conversation has loaded the fallback never applies", () => {
    let c = newest({ items: range(1, 2), end: 3 });
    c = noteFailure(noteFailure(c, {}), {});
    expect(fallsBackToScreen(c)).toBe(false);
  });
});

describe("conversation: pictures appear or go when sharing is switched", () => {
  const withImg = (id: number, images?: ChatItem["images"]): ChatItem => ({ ...it_(id), ...(images ? { images } : {}) });
  const IMG = [{ id: "1.0", type: "image/png" as const, size: 10 }];
  it("mergeImages updates the pictures of held items in place, either way", () => {
    const chunks = [{ start: 0, end: 5, items: [it_(1), withImg(2, IMG), it_(3)] }];
    const merged = mergeImages(chunks, [withImg(1, IMG), withImg(2), it_(9)])!;
    expect(merged[0]!.items.map((i) => i.images)).toEqual([IMG, undefined, undefined]);
    expect("images" in merged[0]!.items[1]!).toBe(false);
    expect(merged[0]!.items[0]!.text).toBe("m1");
    expect(mergeImages(chunks, [it_(1), withImg(2, IMG)])).toBeNull(); // nothing differs
    expect(mergeImages(chunks, [])).toBeNull();
  });
  it("a re-sent item with pictures reaches the held one", () => {
    let c = newest({ items: range(1, 3), end: 4 });
    const before = c.rev;
    c = applyPage(c, { conv: "c1", after: 4 }, pg({ items: [withImg(3, IMG), it_(4)], start: 4, end: 6 }), T);
    expect(items(c).find((i) => i.id === "3")!.images).toEqual(IMG);
    expect(ids(c)).toEqual(["1", "2", "3", "4"]);
    expect(c.rev).toBeGreaterThan(before);
  });
  it("a newest page after a refresh request updates pictures in place and keeps the loaded history", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(1, 4), start: 10, end: 50, older: false }), T);
    expect(nextRequest(c, T)).toEqual({ conv: "c1", after: 90 });
    c = requestRefresh(c);
    expect(nextRequest(c, T)).toEqual({});
    const page = pg({ items: [it_(6), withImg(7, IMG), it_(8)], start: 70, end: 90, older: true });
    c = applyPage(c, {}, page, T);
    expect(ids(c)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(items(c).find((i) => i.id === "7")!.images).toEqual(IMG);
    expect(c.refresh).toBe(false);
    expect(c.start).toBe(10);
    expect(nextRequest(c, T)).toEqual({ conv: "c1", after: 90 });
  });
  it("a refresh answered with another conversation replaces as usual; nothing to refresh before a conversation", () => {
    let c = requestRefresh(newest({ items: range(1, 2), end: 3 }));
    c = applyPage(c, {}, pg({ conv: "c2", items: range(1, 2), end: 3 }), T);
    expect(c.conv).toBe("c2");
    expect(c.refresh).toBe(false);
    expect(requestRefresh(newConversation())).toEqual(newConversation());
  });
});

describe("conversation: requests", () => {
  it("asks for the newest items first, then after the end", () => {
    let c = newConversation();
    expect(nextRequest(c, T)).toEqual({});
    c = applyPage(c, {}, pg({ items: range(1, 3), start: 10, end: 40 }), T);
    expect(nextRequest(c, T)).toEqual({ conv: "c1", after: 40 });
  });
  it("asks for older items before the start cursor", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    expect(olderRequest(c)).toEqual({ conv: "c1", before: 50 });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(1, 4), start: 10, end: 50 }), T);
    expect(olderRequest(c)).toBeNull();
  });
  it("an empty reply waits 30 s, unless something kicks it (a prompt, a status or kind change)", () => {
    const empty: ChatPage = { conv: "", agent: "", items: [], start: 0, end: 0, older: false, newer: false };
    const c = applyPage(newConversation(), {}, empty, T);
    expect(c.loaded && c.conv === "").toBe(true);
    expect(nextRequest(c, T + 1000)).toBeNull();
    expect(nextRequest(kick(c), T + 1000)).toEqual({});
    expect(nextRequest(kick(c), T)).toEqual({});
    // nothing to kick before the first reply or while a conversation is shown
    expect(kick(newConversation())).toEqual(newConversation());
    const shown = newest({ items: range(1, 2), end: 3 });
    expect(kick(shown)).toBe(shown);
  });
  it("never asks again after unknown_op", () => {
    const c = markUnsupported(newConversation());
    expect(nextRequest(c, T)).toBeNull();
    expect(nextRequest(c, T + 10 * REPROBE_MS)).toBeNull();
    expect(viewMode(c)).toBe("screen");
  });
});

describe("conversation: continuity", () => {
  it("an after reply is an append only when start equals the position asked", () => {
    let c = newest({ items: range(1, 3), start: 0, end: 5 });
    c = applyPage(c, { conv: "c1", after: 5 }, pg({ items: [it_(3), it_(4), it_(5)], start: 5, end: 8, newer: true }), T);
    expect(ids(c)).toEqual(["1", "2", "3", "4", "5"]);
    expect(c.newer).toBe(true);
    expect(c.end).toBe(8);
    c = applyPage(c, { conv: "c1", after: 8 }, pg({ items: [], start: 8, end: 9 }), T);
    expect(ids(c)).toEqual(["1", "2", "3", "4", "5"]);
    expect(c.end).toBe(9);
    expect(c.newer).toBe(false);
  });
  it("a newest page in answer to `after` replaces everything, with no duplicates or misplaced items", () => {
    let c = newest({ items: range(1, 5), start: 0, end: 50 });
    // the desktop did not honour after: 50 (start != 50): this is its newest page
    c = applyPage(c, { conv: "c1", after: 50 }, pg({ items: range(3, 9), start: 20, end: 90, older: true }), T);
    expect(ids(c)).toEqual(["3", "4", "5", "6", "7", "8", "9"]);
    expect(c.start).toBe(20);
    expect(c.end).toBe(90);
    expect(c.older).toBe(true);
  });
  it("a newest page in answer to `before` replaces everything", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(7, 12), start: 70, end: 120, older: true }), T);
    expect(ids(c)).toEqual(["7", "8", "9", "10", "11", "12"]);
    expect(c.end).toBe(120);
  });
  it("before replies prepend when end equals the position asked", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(3, 5), start: 20, end: 50, older: true }), T);
    expect(ids(c)).toEqual(["3", "4", "5", "6", "7", "8"]);
    expect(olderRequest(c)).toEqual({ conv: "c1", before: 20 });
  });
  it("a different conv replaces everything", () => {
    let c = newest({ items: range(1, 3), end: 5 });
    c = applyPage(c, { conv: "c1", after: 5 }, pg({ conv: "c2", items: range(100, 101), start: 5, end: 9 }), T);
    expect(ids(c)).toEqual(["100", "101"]);
    expect(nextRequest(c, T)).toEqual({ conv: "c2", after: 9 });
  });
  it("a request without params replaces", () => {
    let c = newest({ items: range(1, 3), end: 5 });
    c = applyPage(c, {}, pg({ items: range(2, 4), end: 6 }), T);
    expect(ids(c)).toEqual(["2", "3", "4"]);
  });
  it("an empty after reply with the same end changes nothing visible", () => {
    const c = newest({ items: range(1, 3), end: 5 });
    const d = applyPage(c, { conv: "c1", after: 5 }, pg({ items: [], start: 5, end: 5 }), T);
    expect(d.rev).toBe(c.rev);
  });
});

describe("conversation: older with empty stretches", () => {
  it("an empty before reply that moved the cursor back advances it and keeps older", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: [], start: 30, end: 50, older: true }), T);
    expect(ids(c)).toEqual(["5", "6", "7", "8"]);
    expect(c.olderEmpty).toBe(true);
    expect(olderRequest(c)).toEqual({ conv: "c1", before: 30 });
  });
  it("an empty before reply that did not move stops offering older", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = applyPage(c, { conv: "c1", before: 50 }, pg({ items: [], start: 50, end: 50, older: true }), T);
    expect(c.older).toBe(false);
    expect(olderRequest(c)).toBeNull();
  });
  it("an empty newest page with older true can still load older", () => {
    let c = newest({ items: [], start: 70, end: 70, older: true });
    expect(olderRequest(c)).toEqual({ conv: "c1", before: 70 });
    c = applyPage(c, { conv: "c1", before: 70 }, pg({ items: range(1, 2), start: 10, end: 70 }), T);
    expect(ids(c)).toEqual(["1", "2"]);
    expect(c.older).toBe(false);
  });
});

describe("conversation: memory cap and browsing", () => {
  const fill = (n: number): Conversation => {
    let c = newest({ items: range(1, 40), start: 0, end: 100, newer: true });
    let next = 41;
    let end = 100;
    while (next <= n) {
      const last = Math.min(next + 39, n);
      const prev = end;
      end += 100;
      c = applyPage(c, { conv: "c1", after: prev }, pg({ items: range(next, last), start: prev, end, newer: last < n }), T);
      next = last + 1;
    }
    return c;
  };
  it("keeps at most 400 items, dropping the oldest, and then older is true", () => {
    const c = fill(520);
    expect(items(c).length).toBeLessThanOrEqual(MAX_KEPT);
    expect(items(c).length).toBeGreaterThan(MAX_KEPT - 40);
    expect(items(c).at(-1)!.id).toBe("520");
    expect(c.older).toBe(true);
    expect(c.browsing).toBe(false);
    expect(olderRequest(c)!.before).toBeGreaterThan(0);
  });
  it("loading older beyond the cap drops the newest, suspends forward polling and offers the jump", () => {
    let c = fill(400);
    c = applyPage(c, { conv: "c1", before: 0 }, pg({ items: Array.from({ length: 40 }, (_, i) => it_(`p${i}`)), start: 0, end: 0, older: true }), T);
    // end === 0 === before, start 0: not moved but fresh items exist
    expect(items(c).length).toBeLessThanOrEqual(MAX_KEPT);
    expect(c.browsing).toBe(true);
    expect(c.newer).toBe(true);
    expect(nextRequest(c, T)).toBeNull();
    const j = jumpLatest(c);
    expect(nextRequest(j, T)).toEqual({});
    const fresh = applyPage(j, {}, pg({ items: range(361, 400), start: 3600, end: 4000 }), T);
    expect(fresh.browsing).toBe(false);
    expect(nextRequest(fresh, T)).toEqual({ conv: "c1", after: 4000 });
  });
});

describe("conversation: a page that keeps failing", () => {
  it("after 3 failures in a row at the same position the next request is a newest-page one", () => {
    let c = newest({ items: range(1, 3), start: 0, end: 5, older: true });
    const req = { conv: "c1", after: 5 };
    c = noteFailure(c, req);
    c = noteFailure(c, req);
    expect(nextRequest(c, T)).toEqual(req);
    c = noteFailure(c, req);
    expect(nextRequest(c, T)).toEqual({});
    // the newest page replaces the view and the count starts over
    c = applyPage(c, {}, pg({ items: range(4, 6), start: 10, end: 60 }), T);
    expect(nextRequest(c, T)).toEqual({ conv: "c1", after: 60 });
  });
  it("a success resets the count; failures at different positions do not add up", () => {
    let c = newest({ items: range(1, 3), end: 5, older: true });
    const req = { conv: "c1", after: 5 };
    c = noteFailure(noteFailure(c, req), req);
    c = applyPage(c, req, pg({ items: [], start: 5, end: 5 }), T);
    c = noteFailure(c, req);
    expect(nextRequest(c, T)).toEqual(req);
    c = noteFailure(noteFailure(c, { conv: "c1", after: 6 }), req);
    expect(nextRequest(c, T)).toEqual(req);
  });
  it("works for a `before` request too, and plain requests are not counted", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    const req = { conv: "c1", before: 50 };
    for (let i = 0; i < 3; i++) c = noteFailure(c, req);
    expect(olderRequest(c)).toEqual({});
    const d = noteFailure(noteFailure(noteFailure(c, {}), {}), {});
    // plain failures do not touch the position rule (they only count toward the first-load fallback)
    expect([d.failKey, d.failCount]).toEqual([c.failKey, c.failCount]);
    expect(d.loadFails).toBe(c.loadFails + 3);
  });
});

describe("conversation: jump to latest", () => {
  it("a late reply to an older request is ignored once the jump was asked", () => {
    let c = newest({ items: range(5, 8), start: 50, end: 90, older: true });
    c = jumpLatest(c);
    const late = applyPage(c, { conv: "c1", before: 50 }, pg({ items: range(1, 4), start: 10, end: 50 }), T);
    expect(late).toBe(c);
    const lateAfter = applyPage(c, { conv: "c1", after: 90 }, pg({ items: range(9, 10), start: 90, end: 100 }), T);
    expect(lateAfter).toBe(c);
    const fresh = applyPage(c, {}, pg({ items: range(7, 12), start: 70, end: 120 }), T);
    expect(ids(fresh)).toEqual(["7", "8", "9", "10", "11", "12"]);
    expect(fresh.resync).toBe(false);
  });
  it("the reprobe of an empty conversation does not stall when the clock went backwards", () => {
    const c = applyPage(newConversation(), {}, pg({ conv: "", items: [] }), T);
    expect(nextRequest(c, T - 5000)).toEqual({});
  });
});

describe("conversation: rows", () => {
  it("collapses consecutive tool items into one row and keeps messages apart", () => {
    const rows = groupRows([it_(1, "user"), it_(2, "tool"), it_(3, "tool"), it_(4, "assistant"), it_(5, "tool"), it_(6, "user")]);
    expect(rows.map((r) => (r.kind === "msg" ? r.item.id : r.items.map((i) => i.id).join("+")))).toEqual(["1", "2+3", "4", "5", "6"]);
    expect(groupRows([])).toEqual([]);
  });
});

describe("conversation: empty and unsupported", () => {
  it("the empty form means screen mode, re-probed after 30 s", () => {
    let c = newConversation();
    expect(viewMode(c)).toBe("screen");
    c = applyPage(c, {}, pg({ conv: "", items: [] }), T);
    expect(c.loaded).toBe(true);
    expect(viewMode(c)).toBe("screen");
    expect(nextRequest(c, T + 1000)).toBeNull();
    expect(nextRequest(c, T + REPROBE_MS)).toEqual({});
  });
  it("a conversation that appears later switches to chat", () => {
    let c = applyPage(newConversation(), {}, pg({ conv: "", items: [] }), T);
    c = applyPage(c, {}, pg({ items: range(1, 2), end: 3 }), T + REPROBE_MS);
    expect(viewMode(c)).toBe("chat");
    expect(ids(c)).toEqual(["1", "2"]);
  });
  it("one empty form after a good reply keeps the conversation; the second in a row clears it", () => {
    let c = newest({ items: range(1, 2), end: 3 });
    const empty = pg({ conv: "", items: [] });
    c = applyPage(c, { conv: "c1", after: 3 }, empty, T + 5);
    expect(viewMode(c)).toBe("chat");
    expect(ids(c)).toEqual(["1", "2"]);
    expect(nextRequest(c, T + 6)).toEqual({ conv: "c1", after: 3 });
    c = applyPage(c, { conv: "c1", after: 3 }, empty, T + 10);
    expect(items(c)).toEqual([]);
    expect(viewMode(c)).toBe("screen");
  });
  it("a good reply between two empty ones resets the streak", () => {
    let c = newest({ items: range(1, 2), end: 3 });
    const empty = pg({ conv: "", items: [] });
    c = applyPage(c, { conv: "c1", after: 3 }, empty, T);
    c = applyPage(c, { conv: "c1", after: 3 }, pg({ items: [], start: 3, end: 3 }), T);
    c = applyPage(c, { conv: "c1", after: 3 }, empty, T);
    expect(viewMode(c)).toBe("chat");
  });
  it("a conversation with no items yet is still chat mode", () => {
    const c = newest({ items: [], end: 0 });
    expect(viewMode(c)).toBe("chat");
    expect(nextRequest(c, T)).toEqual({ conv: "c1", after: 0 });
  });
  it("starts unsupported when told so", () => {
    expect(newConversation(true).unsupported).toBe(true);
  });
});

describe("withoutAskPill", () => {
  const tool = (id: number, text: string): ChatItem => ({ ...it_(id, "tool"), text });
  const list = [it_(1, "user"), tool(2, "Read: a.ts"), tool(3, "AskUserQuestion: colours")];
  it("hides the pending question's pill only while the card is up", () => {
    expect(withoutAskPill(list, true).map((i) => i.id)).toEqual(["1", "2"]);
    expect(withoutAskPill(list, false)).toBe(list);
  });
  it("leaves an answered question's pill (an assistant message follows it) alone", () => {
    const answered = [...list, it_(4, "assistant")];
    expect(withoutAskPill(answered, true)).toBe(answered);
  });
  it("removes only the last of two", () => {
    const two = [tool(1, "AskUserQuestion"), it_(2, "user"), tool(3, "AskUserQuestion")];
    expect(withoutAskPill(two, true).map((i) => i.id)).toEqual(["1", "2"]);
  });
});
