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

const PICTURE_TYPES = ["image/jpeg", "image/png", "image/heic", "image/heif", "image/webp"];
const PICTURE_EXT = /\.(jpe?g|png|heic|heif|webp)$/i;

/** Picks that go through the picture path (re-encoded, metadata dropped, `upload` op); everything else is a file. */
export const isPicturePick = (f: { name: string; type: string }): boolean => PICTURE_TYPES.includes(f.type.toLowerCase()) || PICTURE_EXT.test(f.name);