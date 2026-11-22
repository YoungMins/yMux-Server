import { describe, expect, it } from "vitest";
import { scrollCorrection, trackHeight } from "./scrollKeep";

describe("trackHeight", () => {
  it("the first measurement is not a change", () => {
    expect(trackHeight(null, 96, true)).toEqual({ height: 96, change: null });
  });
  it("a real change is reported with both heights", () => {
    expect(trackHeight(96, 300, true)).toEqual({ height: 300, change: { before: 96, after: 300 } });
    expect(trackHeight(96, 96, true)).toEqual({ height: 96, change: null });
  });
  it("leaving the page forgets the height, so coming back (0 -> h) yields no correction", () => {
    const gone = trackHeight(300, 0, true);
    expect(gone).toEqual({ height: null, change: null });
    expect(trackHeight(300, 300, false)).toEqual({ height: null, change: null });
    const back = trackHeight(gone.height, 300, true);
    expect(back.change).toBeNull();
    expect(back.height).toBe(300);
  });
});

const base = { stick: false, before: 96, after: 300, viewTop: 100 };

describe("scrollCorrection", () => {
  it("a tile wholly above the view that grows moves the view by the growth", () => {
    expect(scrollCorrection({ ...base, tileTop: -400 })).toEqual({ by: 204 });
    expect(scrollCorrection({ ...base, tileTop: 4 })).toEqual({ by: 204 }); // its old bottom was exactly at the top edge
  });
  it("a tile above the view that shrinks moves it back", () => {
    expect(scrollCorrection({ ...base, before: 300, after: 96, tileTop: -500 })).toEqual({ by: -204 });
  });
  it("a tile in the view, straddling its top edge, or below it needs nothing", () => {
    expect(scrollCorrection({ ...base, tileTop: 150 })).toBeNull();
    expect(scrollCorrection({ ...base, tileTop: 5 })).toBeNull(); // old bottom 101: one pixel inside
    expect(scrollCorrection({ ...base, tileTop: 20 })).toBeNull(); // old bottom 116: partly in the view
    expect(scrollCorrection({ ...base, tileTop: 900 })).toBeNull();
  });
  it("at the bottom it stays at the bottom, wherever the tile is", () => {
    expect(scrollCorrection({ ...base, stick: true, tileTop: -400 })).toEqual({ to: "bottom" });
    expect(scrollCorrection({ ...base, stick: true, tileTop: 150 })).toEqual({ to: "bottom" });
  });
  it("no change in height, no correction", () => {
    expect(scrollCorrection({ ...base, after: 96, tileTop: -400 })).toBeNull();
    expect(scrollCorrection({ ...base, stick: true, after: 96, tileTop: -400 })).toBeNull();
  });
});
