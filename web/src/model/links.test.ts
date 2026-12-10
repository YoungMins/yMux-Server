import { describe, expect, it } from "vitest";
import { linkButtons } from "./links";
import type { Pane } from "../protocol/messages";

const P = { pane: "p", ws: "w", title: "t", kind: "claude", status: "idle", since_ms: 0, queued: 0 } as Pane;
const base = { pane: { ...P, links: { out: 1, active: false } }, cap: "prompt" as const, ready: true, busy: false, text: "go", unsupported: false };

describe("linkButtons", () => {
  it("hides both without links, for an old desktop or after unknown_op", () => {
    expect(linkButtons({ ...base, pane: P })).toEqual({ start: "hidden", stop: "hidden" });
    expect(linkButtons({ ...base, pane: undefined })).toEqual({ start: "hidden", stop: "hidden" });
    expect(linkButtons({ ...base, unsupported: true })).toEqual({ start: "hidden", stop: "hidden" });
  });
  it("start needs outgoing links, an agent, no running chain and the prompt capability", () => {
    expect(linkButtons(base).start).toBe("enabled");
    expect(linkButtons({ ...base, pane: { ...P, links: { out: 0, active: false } } }).start).toBe("hidden");
    expect(linkButtons({ ...base, pane: { ...P, status: "none", links: { out: 1, active: false } } }).start).toBe("hidden");
    expect(linkButtons({ ...base, pane: { ...P, links: { out: 1, active: true } } }).start).toBe("hidden");
    expect(linkButtons({ ...base, cap: "respond" }).start).toBe("hidden");
  });
  it("start is disabled with no text, a ! text, offline or busy", () => {
    for (const o of [{ text: " " }, { text: "!ls" }, { ready: false }, { busy: true }]) expect(linkButtons({ ...base, ...o }).start).toBe("disabled");
  });
  it("stop shows for a running chain with respond, disabled while busy or offline", () => {
    const on = { ...base, pane: { ...P, links: { out: 0, active: true } } };
    expect(linkButtons({ ...on, cap: "respond" }).stop).toBe("enabled");
    expect(linkButtons({ ...on, cap: "view" }).stop).toBe("hidden");
    expect(linkButtons({ ...on, busy: true }).stop).toBe("disabled");
    expect(linkButtons(base).stop).toBe("hidden");
  });
  it("a respond-only device sees Stop (not Start) for a running chain; view-only sees neither", () => {
    const on = { ...base, pane: { ...P, links: { out: 1, active: true } } };
    expect(linkButtons({ ...on, cap: "respond" })).toEqual({ start: "hidden", stop: "enabled" });
    expect(linkButtons({ ...on, cap: "view" })).toEqual({ start: "hidden", stop: "hidden" });
    expect(linkButtons({ ...base, cap: "view" })).toEqual({ start: "hidden", stop: "hidden" });
  });
});
