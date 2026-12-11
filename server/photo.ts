/**
 * A photo the person picked an item from, sent with the drawing as a data URL. It is
 * checked here (JPEG or PNG only, by magic bytes and header, bounded size and pixel
 * dimensions), stored next to the object and shown to the vision model; it never runs
 * through anything else.
 */
export interface Photo {
  data: Buffer;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

export const PHOTO_MAX_BYTES = 1_500_000;
export const PHOTO_MAX_SIDE = 2048;

/** Pixel size from a PNG IHDR or a JPEG SOF marker; null if the header isn't one. */
export function imageSize(data: Buffer, mime: Photo["mime"]): { width: number; height: number } | null {
  if (mime === "image/png") {
    if (data.length < 24 || data.readUInt32BE(0) !== 0x89504e47 || data.toString("ascii", 12, 16) !== "IHDR") return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) return null;
    const marker = data[i + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = data.readUInt16BE(i + 2);
    // start of frame (baseline, progressive, ...), not DHT / JPG / DAC
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** null: no photo sent; string: a reason to refuse; Photo: a checked image. */
export function parsePhoto(v: unknown): Photo | string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > PHOTO_MAX_BYTES * 1.4 + 64) return "That photo is too large.";
  const m = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m) return "Photos must be JPEG or PNG.";
  const mime = m[1] as Photo["mime"];
  const data = Buffer.from(m[2]!, "base64");
  if (data.length > PHOTO_MAX_BYTES) return "That photo is too large.";
  const size = imageSize(data, mime);
  if (!size) return "That photo couldn't be read.";
  if (size.width < 8 || size.height < 8 || size.width > PHOTO_MAX_SIDE || size.height > PHOTO_MAX_SIDE) return "That photo's size isn't supported.";
  return { data, mime, ...size };
}
