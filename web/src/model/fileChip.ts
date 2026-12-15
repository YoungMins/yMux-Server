// Small pure helpers for the file chips in the composer.

/** "1.4 MB", "820 KB", "12 B": decimal units, one decimal only below 10. */
export function formatSize(bytes: number): string {
  if (!(bytes >= 0)) return "";
  if (bytes < 1000) return `${Math.floor(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let v = bytes;
  let u = -1;
  do {
    v /= 1000;
    u++;
  } while (v >= 1000 && u < units.length - 1);
  return `${v < 10 ? (Math.round(v * 10) / 10).toString() : Math.round(v).toString()} ${units[u]}`;
}

/** The name clipped in the middle so the extension stays visible: "very-long-na…final.mp4". */
export function clipMiddle(name: string, max = 28): string {
  const chars = [...name];
  if (chars.length <= max) return name;
  const keep = max - 1;
  const tail = Math.ceil(keep / 2);
  const head = keep - tail;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/** The longest name a `file` part may carry, in characters (PROTOCOL.md 5.2). */
export const SENT_NAME_MAX = 200;

/**
 * The name that is shown and sent: control, format (bidi, U+202E ...) and line/paragraph separator
 * characters dropped, then clipped to SENT_NAME_MAX characters (code points) with the extension kept.
 */
export function sentName(name: string): string {
  const base = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  const chars = [...base];
  if (chars.length === 0) return "file";
  if (chars.length <= SENT_NAME_MAX) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && [...base.slice(dot)].length <= 11 ? base.slice(dot) : "";
  const extLen = [...ext].length;
  return chars.slice(0, SENT_NAME_MAX - extLen).join("") + ext;
}

const PICTURE_TYPES = ["image/jpeg", "image/png", "image/heic", "image/heif", "image/webp"];
const PICTURE_EXT = /\.(jpe?g|png|heic|heif|webp)$/i;

/** Picks that go through the picture path (re-encoded, metadata dropped, `upload` op); everything else is a file. */
export const isPicturePick = (f: { name: string; type: string }): boolean => PICTURE_TYPES.includes(f.type.toLowerCase()) || PICTURE_EXT.test(f.name);