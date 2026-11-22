import { describe, expect, it } from "vitest";
import { markNoChat, noChatNow, type NoChat } from "./chatSupport";

describe("noChat", () => {
  it("is believed within the session it was learned in", () => {
    const m: NoChat = new Map();
    expect(noChatNow(m, "d1", "S1")).toBe(false);
    markNoChat(m, "d1", "S1");
    expect(noChatNow(m, "d1", "S1")).toBe(true);
  });
  it("is forgotten when that desktop's session is re-established", () => {
    const m: NoChat = new Map();
    markNoChat(m, "d1", "S1");
    expect(noChatNow(m, "d1", "S2")).toBe(false);
    expect(m.has("d1")).toBe(false);
    expect(noChatNow(m, "d1", "S2")).toBe(false);
  });
  it("is kept while there is no session (nothing was learned)", () => {
    const m: NoChat = new Map();
    markNoChat(m, "d1", "S1");
    expect(noChatNow(m, "d1", null)).toBe(true);
    expect(noChatNow(m, "d1", "S1")).toBe(true);
  });
  it("is per desktop", () => {
    const m: NoChat = new Map();
    markNoChat(m, "d1", "S1");
    expect(noChatNow(m, "d2", "S9")).toBe(false);
    expect(noChatNow(m, "d2", "S1")).toBe(false);
    expect(noChatNow(m, "d1", "S1")).toBe(true);
    markNoChat(m, "d2", null);
    expect(noChatNow(m, "d2", "S3")).toBe(false);
    expect(noChatNow(m, "d1", "S1")).toBe(true);
  });
});
