// Turns a picked file into what is uploaded: decoded by the browser, scaled to a long edge of at
// most MAX_EDGE, redrawn on a canvas and saved as JPEG. Redrawing drops the EXIF block (GPS
// included) and converts what the browser can decode but the desktop does not read (HEIC on iOS).
import { b64uEncode } from "../protocol/encoding";
import { MAX_UPLOAD_BYTES } from "../protocol/messages";
import { JPEG_QUALITY, MAX_EDGE, fitSize } from "../model/upload";

export type PrepareFail = "bad" | "big";
export type Prepared = { ok: true; blob: Blob; bytes: Uint8Array; sha256: string } | { ok: false; why: PrepareFail };

interface Decoded {
  src: CanvasImageSource;
  w: number;
  h: number;
  release: () => void;
}

async function decode(file: Blob): Promise<Decoded> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      return { src: bmp, w: bmp.width, h: bmp.height, release: () => bmp.close() };
    } catch {
      /* fall back to an <img> */
    }
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  return { src: img, w: img.naturalWidth, h: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
}

const toJpeg = (canvas: HTMLCanvasElement): Promise<Blob | null> =>
  new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));

export async function prepareImage(file: Blob): Promise<Prepared> {
  let d: Decoded;
  try {
    d = await decode(file);
  } catch {
    return { ok: false, why: "bad" };
  }
  try {
    if (!(d.w > 0 && d.h > 0)) return { ok: false, why: "bad" };
    const size = fitSize(d.w, d.h, MAX_EDGE);
    const canvas = document.createElement("canvas");
    canvas.width = size.w;
    canvas.height = size.h;
    const g = canvas.getContext("2d");
    if (!g) return { ok: false, why: "bad" };
    g.fillStyle = "#fff"; // JPEG has no transparency
    g.fillRect(0, 0, size.w, size.h);
    g.drawImage(d.src, 0, 0, size.w, size.h);
    const blob = await toJpeg(canvas);
    canvas.width = canvas.height = 0;
    if (!blob || blob.size === 0) return { ok: false, why: "bad" };
    if (blob.size > MAX_UPLOAD_BYTES) return { ok: false, why: "big" };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return { ok: true, blob, bytes, sha256: b64uEncode(digest) };
  } catch {
    return { ok: false, why: "bad" };
  } finally {
    d.release();
  }
}
