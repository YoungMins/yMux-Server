import { describe, expect, it } from "vitest";
import { parseBody, parseServerFrame, parseVersion } from "../protocol/messages";
import { firstVersion, pageDiffersFromServer } from "./versions";

describe("parseVersion", () => {
  it("accepts up to 32 of [0-9A-Za-z.+-]", () => {
    for (const v of ["0.19.0", "1.2.3-rc.1", "1.0.0+build.5", "v1", "a".repeat(32)]) expect(parseVersion(v), v).toBe(v);
  });
  it("is undefined for anything else", () => {
    for (const v of ["", "a".repeat(33), "1.0 0", "1.0\n", "<b>1</b>", "1_0", "é1", 5, null, undefined, {}, ["1"]]) expect(parseVersion(v), String(v)).toBeUndefined();
  });
});

describe("versions on the wire", () => {
  it("ready carries the server version when it is valid", () => {
    expect(parseServerFrame('{"t":"ready","desktop_id":"d","desktop_online":true,"server":"0.19.0"}')).toMatchObject({ t: "ready", server: "0.19.0" });
    expect(parseServerFrame('{"t":"ready","desktop_id":"d","desktop_online":true}')).toMatchObject({ server: undefined });
    expect(parseServerFrame('{"t":"ready","desktop_id":"d","desktop_online":true,"server":"<x>"}')).toMatchObject({ server: undefined });
    expect(parseServerFrame(`{"t":"ready","desktop_id":"d","desktop_online":true,"server":"${"9".repeat(40)}"}`)).toMatchObject({ server: undefined });
  });
  it("session carries the desktop app version when it is valid", () => {
    const s = (extra: string) => parseBody(`{"k":"session","session":"S","open":"O","cap":"view","name":"PC","now_ms":1${extra}}`);
    expect(s(',"app":"0.19.0"')).toMatchObject({ k: "session", app: "0.19.0" });
    expect(s("")).toMatchObject({ app: undefined });
    expect(s(',"app":"1 2"')).toMatchObject({ app: undefined });
    expect(s(',"app":7')).toMatchObject({ app: undefined });
  });
});

describe("pageDiffersFromServer", () => {
  it("says so only when both are valid and different", () => {
    expect(pageDiffersFromServer("0.18.0", "0.19.0")).toBe(true);
    expect(pageDiffersFromServer("0.19.0", "0.19.0")).toBe(false);
    expect(pageDiffersFromServer(undefined, "0.19.0")).toBe(false);
    expect(pageDiffersFromServer("0.19.0", undefined)).toBe(false);
    expect(pageDiffersFromServer("", "0.19.0")).toBe(false);
    expect(pageDiffersFromServer("0.19.0", "bad version")).toBe(false);
    expect(pageDiffersFromServer("dev", "0.19.0")).toBe(true);
  });
});

describe("firstVersion", () => {
  it("takes the first valid one", () => {
    expect(firstVersion([undefined, "bad one", "0.19.0", "0.20.0"])).toBe("0.19.0");
    expect(firstVersion([])).toBeUndefined();
  });
});
