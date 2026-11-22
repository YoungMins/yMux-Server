import { describe, expect, it } from "vitest";
import { b64uEncode } from "./encoding";
import { IMAGE_PART_BYTES, parseChatData, parseImagePart, validateCmd } from "./messages";

const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const desc = (id: string, type = "image/png", size = 1000): unknown => ({ id, type, size });
const page = (items: unknown[]): Record<string, unknown> => ({ conv: "c1", agent: "claude", items, start: 0, end: 1, older: false, newer: false });
const item = (images: unknown, over: Record<string, unknown> = {}): unknown => ({ id: "1", role: "user", text: "hi", ts_ms: 0, images, ...over });

describe("image command", () => {
  it("validates pane, conv, id and part", () => {
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "3.1", part: 0 })).toBeNull();
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "3.1", part: 255 })).toBeNull();
    expect(validateCmd({ op: "image", pane: "x", conv: "abc", id: "3.1", part: 0 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "a b", id: "3.1", part: 0 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "a", part: 0 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "", part: 0 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "3", part: 256 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "3", part: -1 })).toBe("bad_request");
    expect(validateCmd({ op: "image", pane: P, conv: "abc", id: "3", part: 1.5 })).toBe("bad_request");
  });
});

describe("chat item images", () => {
  it("parses descriptors and leaves items without the field alone", () => {
    const p = parseChatData(page([item([desc("1.0"), desc("1.1", "image/webp", 5)]), { id: "2", role: "user", text: "x", ts_ms: 0 }]))!;
    expect(p.items[0]!.images).toEqual([
      { id: "1.0", type: "image/png", size: 1000 },
      { id: "1.1", type: "image/webp", size: 5 },
    ]);
    expect("images" in p.items[1]!).toBe(false);
  });
  it("drops a bad descriptor, not the item", () => {
    const bad = [
      desc("a"),
      desc("1".repeat(41)),
      desc("", "image/png"),
      desc("2", "image/svg+xml"),
      desc("3", "text/html"),
      desc("4", "image/png", 0),
      desc("5", "image/png", 8 * 1024 * 1024 + 1),
      desc("6", "image/png", 1.5),
      desc("7", "image/png", -1),
      { id: "8", type: "image/png" },
      "junk",
      null,
      desc("9", "image/gif", 8 * 1024 * 1024),
    ];
    const p = parseChatData(page([item(bad)]))!;
    expect(p.items).toHaveLength(1);
    expect(p.items[0]!.images).toEqual([{ id: "9", type: "image/gif", size: 8 * 1024 * 1024 }]);
  });
  it("keeps at most 8, drops a repeated id, ignores a non-array", () => {
    const many = Array.from({ length: 12 }, (_, i) => desc(`1.${i}`));
    expect(parseChatData(page([item(many)]))!.items[0]!.images).toHaveLength(8);
    expect(parseChatData(page([item([desc("1"), desc("1", "image/jpeg", 9)])]))!.items[0]!.images).toEqual([{ id: "1", type: "image/png", size: 1000 }]);
    expect("images" in parseChatData(page([item("nope")]))!.items[0]!).toBe(false);
    expect("images" in parseChatData(page([item([])]))!.items[0]!).toBe(false);
    expect("images" in parseChatData(page([item([desc("bad id")])]))!.items[0]!).toBe(false);
  });
  it("accepts a tool item with empty text and pictures", () => {
    const p = parseChatData(page([item([desc("4.0")], { role: "tool", text: "" })]))!;
    expect(p.items[0]).toMatchObject({ role: "tool", text: "", images: [{ id: "4.0" }] });
  });
});

const bytes = (n: number, fill = 7): Uint8Array => new Uint8Array(n).fill(fill);
const part = (over: Record<string, unknown> = {}, data: Uint8Array = bytes(10)): Record<string, unknown> => ({
  conv: "c1",
  id: "3.1",
  type: "image/png",
  size: 10,
  part: 0,
  parts: 1,
  data: b64uEncode(data),
  ...over,
});

describe("parseImagePart", () => {
  it("parses a single-part picture", () => {
    const r = parseImagePart(part());
    expect(r).toMatchObject({ conv: "c1", id: "3.1", type: "image/png", size: 10, part: 0, parts: 1 });
    expect((r as { bytes: Uint8Array }).bytes).toEqual(bytes(10));
  });
  it("reads gone", () => {
    expect(parseImagePart({ result: "gone" })).toBe("gone");
  });
  it("accepts full parts and the exact remainder", () => {
    const size = IMAGE_PART_BYTES * 2 + 5;
    expect(parseImagePart(part({ size, parts: 3, part: 0 }, bytes(IMAGE_PART_BYTES)))).toMatchObject({ parts: 3 });
    expect(parseImagePart(part({ size, parts: 3, part: 2 }, bytes(5)))).toMatchObject({ part: 2 });
    // an exact multiple: the last part is full
    expect(parseImagePart(part({ size: IMAGE_PART_BYTES * 2, parts: 2, part: 1 }, bytes(IMAGE_PART_BYTES)))).toMatchObject({ part: 1 });
  });
  it("is strict about lengths and counts", () => {
    const size = IMAGE_PART_BYTES * 2 + 5;
    expect(parseImagePart(part({ size, parts: 3, part: 0 }, bytes(IMAGE_PART_BYTES - 1))), "short non-last part").toBeNull();
    expect(parseImagePart(part({ size, parts: 3, part: 2 }, bytes(6))), "long last part").toBeNull();
    expect(parseImagePart(part({ size, parts: 3, part: 2 }, bytes(4))), "short last part").toBeNull();
    expect(parseImagePart(part({ size, parts: 2, part: 0 }, bytes(IMAGE_PART_BYTES))), "wrong parts").toBeNull();
    expect(parseImagePart(part({ size, parts: 4, part: 0 }, bytes(IMAGE_PART_BYTES))), "wrong parts").toBeNull();
    expect(parseImagePart(part({ part: 1 })), "part out of range").toBeNull();
    expect(parseImagePart(part({ part: -1 }))).toBeNull();
    expect(parseImagePart(part({ size: 10 }, bytes(11)))).toBeNull();
    expect(parseImagePart(part({ size: 0 }, bytes(0)))).toBeNull();
    expect(parseImagePart(part({ size: 8 * 1024 * 1024 + 1, parts: 86 }, bytes(10)))).toBeNull();
  });
  it("rejects bad encoding, types and shapes", () => {
    expect(parseImagePart(part({ data: b64uEncode(bytes(10)) + "=" }))).toBeNull();
    expect(parseImagePart(part({ data: "AAAA+/AA" }))).toBeNull();
    expect(parseImagePart(part({ data: "A" }))).toBeNull();
    expect(parseImagePart(part({ data: 5 }))).toBeNull();
    expect(parseImagePart(part({ type: "image/svg+xml" }))).toBeNull();
    expect(parseImagePart(part({ conv: "a b" }))).toBeNull();
    expect(parseImagePart(part({ id: "x" }))).toBeNull();
    expect(parseImagePart(part({ parts: "1" }))).toBeNull();
    expect(parseImagePart(part({ size: 10.5 }))).toBeNull();
    for (const bad of [null, undefined, 5, "x", [], {}, { result: "sent" }]) expect(parseImagePart(bad), JSON.stringify(bad)).toBeNull();
  });
  it("rejects a decoded part over 96 KiB without allocating more than needed", () => {
    expect(parseImagePart(part({ size: IMAGE_PART_BYTES + 1, parts: 2 }, bytes(IMAGE_PART_BYTES + 1)))).toBeNull();
  });
});
