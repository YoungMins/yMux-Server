import { describe, expect, it } from "vitest";
import { SENT_NAME_MAX, clipMiddle, formatSize, isPicturePick, sentName } from "./fileChip";

describe("file chips", () => {
  it("formats sizes", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(999)).toBe("999 B");
    expect(formatSize(1500)).toBe("1.5 KB");
    expect(formatSize(12_345_678)).toBe("12 MB");
    expect(formatSize(209_715_200)).toBe("210 MB");
    expect(formatSize(-1)).toBe("");
  });
  it("clips the middle and keeps the extension", () => {
    expect(clipMiddle("a.mp4")).toBe("a.mp4");
    const c = clipMiddle("a-very-long-recording-name-from-the-phone-0001.mp4", 20);
    expect([...c]).toHaveLength(20);
    expect(c.endsWith("0001.mp4")).toBe(true);
    expect(c.includes("…")).toBe(true);
  });
  it("sentName strips format characters and clips to 200 characters keeping the extension", () => {
    expect(sentName("clip.mp4")).toBe("clip.mp4");
    expect(sentName("evil\u202Efdp.exe")).toBe("evilfdp.exe");
    expect(sentName("\u202E\u0000")).toBe("file");
    const out = sentName("😀".repeat(300) + ".mp4");
    expect([...out]).toHaveLength(SENT_NAME_MAX);
    expect(out.endsWith(".mp4")).toBe(true);
    expect([...sentName("a".repeat(500))]).toHaveLength(SENT_NAME_MAX);
  });
  it("routes JPEG, PNG, HEIC and WebP picks to the picture path and nothing else", () => {
    expect(isPicturePick({ name: "x.HEIC", type: "" })).toBe(true);
    expect(isPicturePick({ name: "x", type: "image/png" })).toBe(true);
    expect(isPicturePick({ name: "x.webp", type: "application/octet-stream" })).toBe(true);
    expect(isPicturePick({ name: "clip.mp4", type: "video/mp4" })).toBe(false);
    expect(isPicturePick({ name: "doc.pdf", type: "application/pdf" })).toBe(false);
    expect(isPicturePick({ name: "anim.gif", type: "image/gif" })).toBe(false);
  });
});