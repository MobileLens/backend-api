import { copyRange, R2Writer, type Source } from "./r2.js";

// ════════════════════════════════════════════════════════════════════════════
// Recognising the file type by its first bytes ("magic bytes"), not by what
// the client declared.
// ════════════════════════════════════════════════════════════════════════════

export type SniffedType = { ext: "jpg" | "png" | "webp" | "gif" | "heic" | "avif"; mime: string };

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);

/** Image type; null for anything else (also videos, which have an "ftyp" header similar to HEIC). */
export async function sniffFile(src: Source): Promise<SniffedType | null> {
  const b = await src.read(0, 32);
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: "png", mime: "image/png" };
  }
  if (b.toString("ascii", 0, 4) === "GIF8") return { ext: "gif", mime: "image/gif" };
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    return { ext: "webp", mime: "image/webp" };
  }
  if (b.toString("ascii", 4, 8) === "ftyp") {
    const brand = b.toString("ascii", 8, 12);
    if (HEIC_BRANDS.has(brand)) return { ext: "heic", mime: "image/heic" };
    if (AVIF_BRANDS.has(brand)) return { ext: "avif", mime: "image/avif" };
  }
  return null;
}

// ════════════════════════════════════════════════════════════════════════════
// Lossless metadata removal: pixels are not re-encoded, so photo quality
// doesn't change. Two modes:
//  - "camera": of the EXIF, only data about the photo and camera stays (model, lens, focal length,
//    aperture, exposure time, ISO, date); GPS, serial numbers, owner, MakerNote, XMP, IPTC,
//    the EXIF thumbnail and data appended after the image go,
//  - "orientation": only the orientation tag stays (without it portrait photos would be rotated).
// ════════════════════════════════════════════════════════════════════════════

export type MetadataMode = "camera" | "orientation";

// Allowed IFD0 tags: make, model, orientation, resolution, software, date saved.
// Rejected, among others: Artist, Copyright, HostComputer, ImageDescription, the GPS pointer (0x8825).
const IFD0_KEEP = new Set([0x010f, 0x0110, 0x0112, 0x011a, 0x011b, 0x0128, 0x0131, 0x0132, 0x0213]);
// Allowed Exif IFD tags: exposure parameters, dates and time zones, focal lengths, lens.
// Rejected, among others: MakerNote, UserComment, ImageUniqueID, CameraOwnerName, BodySerialNumber,
// LensSerialNumber, the Interoperability pointer.
const EXIF_KEEP = new Set([
  0x829a, 0x829d, 0x8822, 0x8827, 0x8830, 0x8832, 0x9000, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012,
  0x9101, 0x9201, 0x9202, 0x9203, 0x9204, 0x9205, 0x9206, 0x9207, 0x9208, 0x9209, 0x920a, 0x9214,
  0x9290, 0x9291, 0x9292, 0xa000, 0xa001, 0xa002, 0xa003, 0xa217, 0xa300, 0xa301, 0xa401, 0xa402,
  0xa403, 0xa404, 0xa405, 0xa406, 0xa407, 0xa408, 0xa409, 0xa40a, 0xa40c, 0xa432, 0xa433, 0xa434, 0xa460,
]);
const EXIF_IFD_POINTER = 0x8769;
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
const MAX_VALUE_BYTES = 4096;

type TiffEntry = { tag: number; type: number; count: number; raw: Buffer };

/**
 * Builds a new TIFF (EXIF) block with only the allowed tags. Byte order as in the original,
 * so values are copied without conversion. Without IFD1 (thumbnail) and without GPS.
 * Returns null when the EXIF is damaged or nothing in it is worth keeping.
 */
export function sanitizeExifTiff(t: Buffer): Buffer | null {
  try {
    const order = t.toString("binary", 0, 2);
    if (order !== "II" && order !== "MM") return null;
    const le = order === "II";
    const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    if (u16(2) !== 42) return null;

    const readIfd = (off: number, keep: Set<number>): { entries: TiffEntry[]; exifPtr: number | null } => {
      const entries: TiffEntry[] = [];
      let exifPtr: number | null = null;
      const n = u16(off);
      if (n > 1000) throw new Error("too many entries");
      for (let i = 0; i < n; i++) {
        const e = off + 2 + i * 12;
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
        if (tag === EXIF_IFD_POINTER) { exifPtr = u32(e + 8); continue; }
        if (!keep.has(tag)) continue;
        const size = (TYPE_SIZE[type] ?? 0) * count;
        if (size === 0 || size > MAX_VALUE_BYTES) continue;
        const at = size <= 4 ? e + 8 : u32(e + 8);
        if (at + size > t.length) continue;
        entries.push({ tag, type, count, raw: Buffer.from(t.subarray(at, at + size)) });
      }
      return { entries, exifPtr };
    };

    const ifd0 = readIfd(u32(4), IFD0_KEEP);
    const exif = ifd0.exifPtr !== null && ifd0.exifPtr < t.length ? readIfd(ifd0.exifPtr, EXIF_KEEP).entries : [];
    if (ifd0.entries.length === 0 && exif.length === 0) return null;

    const w16 = (b: Buffer, o: number, v: number) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
    const w32 = (b: Buffer, o: number, v: number) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));

    const ifd0Entries = ifd0.entries.length + (exif.length ? 1 : 0);
    const ifd0Size = 2 + ifd0Entries * 12 + 4;
    const exifOff = 8 + ifd0Size;
    const exifSize = exif.length ? 2 + exif.length * 12 + 4 : 0;
    let dataOff = exifOff + exifSize;
    const blocks: Buffer[] = [];

    const writeIfd = (entries: TiffEntry[], extraPointer: number | null): Buffer => {
      const all = [...entries];
      const n = all.length + (extraPointer !== null ? 1 : 0);
      const b = Buffer.alloc(2 + n * 12 + 4);
      w16(b, 0, n);
      const rows: { tag: number; write: (o: number) => void }[] = all.map((en) => ({
        tag: en.tag,
        write: (o) => {
          w16(b, o, en.tag); w16(b, o + 2, en.type); w32(b, o + 4, en.count);
          if (en.raw.length <= 4) en.raw.copy(b, o + 8);
          else {
            w32(b, o + 8, dataOff);
            const padded = en.raw.length % 2 ? Buffer.concat([en.raw, Buffer.alloc(1)]) : en.raw;
            blocks.push(padded);
            dataOff += padded.length;
          }
        },
      }));
      if (extraPointer !== null) {
        rows.push({ tag: EXIF_IFD_POINTER, write: (o) => { w16(b, o, EXIF_IFD_POINTER); w16(b, o + 2, 4); w32(b, o + 4, 1); w32(b, o + 8, extraPointer); } });
      }
      rows.sort((a, c) => a.tag - c.tag).forEach((r, i) => r.write(2 + i * 12));
      w32(b, 2 + n * 12, 0); // no next IFD (the IFD1 thumbnail is dropped)
      return b;
    };

    const head = Buffer.alloc(8);
    head.write(order, 0, "binary");
    w16(head, 2, 42);
    w32(head, 4, 8);
    const ifd0Buf = writeIfd(ifd0.entries, exif.length ? exifOff : null);
    const exifBuf = exif.length ? writeIfd(exif, null) : Buffer.alloc(0);
    return Buffer.concat([head, ifd0Buf, exifBuf, ...blocks]);
  } catch {
    return null;
  }
}

/** Minimal TIFF with only the orientation. */
function orientationTiff(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "binary");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);      // IFD0 right after the header
  tiff.writeUInt16LE(1, 8);      // 1 entry
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);     // SHORT
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22);     // no next IFD
  return tiff;
}

/** The cleaned TIFF for the mode; null = nothing stays. */
function cleanTiff(tiff: Buffer, mode: MetadataMode): Buffer | null {
  if (mode === "camera") {
    const cleaned = sanitizeExifTiff(tiff);
    if (cleaned) return cleaned;
  }
  const o = tiffOrientation(tiff);
  return o !== null && o !== 1 ? orientationTiff(o) : null;
}

const CHUNK = 1024 * 1024;

// Real images have at most a dozen or so thousand segments.
const MAX_BLOCKS = 100_000;

function checkBlockCount(n: number): void {
  if (n > MAX_BLOCKS) throw new Error("too many segments");
}

/** Orientation (tag 0x0112) from a TIFF block; null when there is none. */
function tiffOrientation(t: Buffer): number | null {
  if (t.length < 8) return null;
  const le = t.toString("binary", 0, 2) === "II";
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch { /* damaged EXIF: treated as missing */ }
  return null;
}

/** An APP1 "Exif" segment with the given TIFF block. */
function exifApp1(tiff: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

/**
 * JPEG: replaces EXIF with the cleaned version (mode), removes XMP, APP3-APP13 (incl. IPTC), APP15, comments and APP2 other than
 * the ICC profile (e.g. MPF with extra images), and everything after the end-of-image marker (EOI), where
 * phones append previews and "motion photo" videos with their own metadata.
 * What stays: APP0 (JFIF), the ICC colour profile, APP14 (Adobe), tables and image data.
 */
async function stripJpeg(src: Source, dst: R2Writer, mode: MetadataMode): Promise<void> {
  const size = src.size;
  let pos = 2;
  // only positions, not contents: segments can take up almost the whole file
  const kept: { marker: number; from: number; to: number }[] = [];
  let blocks = 0;
  let exifTiff: Buffer | null = null;
  let sosPos = -1;

  while (pos + 4 <= size) {
    checkBlockCount(++blocks);                                    // padding bytes too
    const h = await src.read(pos, 4);
    if (h[0] !== 0xff) throw new Error("JPEG: expected a marker");
    if (h[1] === 0xff) { pos += 1; continue; }                    // padding bytes
    const m = h[1]!;
    if (m === 0xda) { sosPos = pos; break; }                      // start of the image data
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { pos += 2; continue; }
    const len = h.readUInt16BE(2);
    const data = m === 0xe1 || m === 0xe2 ? await src.read(pos + 4, Math.max(0, len - 2)) : null;
    let keep: boolean;
    if (m === 0xe0 || m === 0xee) keep = true;                    // JFIF, Adobe
    else if (m === 0xe1) {
      if (exifTiff === null && data!.toString("binary", 0, 6) === "Exif\0\0") exifTiff = data!.subarray(6);
      keep = false;
    }
    else if (m === 0xe2) keep = data!.toString("binary", 0, 12) === "ICC_PROFILE\0";
    else if (m >= 0xe3 && m <= 0xef) keep = false;
    else if (m === 0xfe) keep = false;                            // comment
    else keep = true;                                             // DQT, SOF, DHT, DRI...
    if (keep) kept.push({ marker: m, from: pos, to: Math.min(size, pos + 2 + len) });
    pos += 2 + len;
  }
  if (sosPos < 0) throw new Error("JPEG: no image data");

  // Looking for the end of the image (EOI): segments with a length are skipped, and in compressed data
  // 0xFF is always followed by 0x00 or an RSTn marker.
  let end = size;
  {
    let state = 0;          // 0 data, 1 after 0xFF, 2 length (hi), 3 length (lo)
    let hi = 0;
    let skip = 0;
    let p = sosPos;
    outer: while (p < size) {
      const chunk = await src.read(p, Math.min(CHUNK, size - p));
      if (chunk.length === 0) break;
      let i = 0;
      while (i < chunk.length) {
        if (skip > 0) {
          const n = Math.min(skip, chunk.length - i);
          skip -= n; i += n;
          continue;
        }
        const b = chunk[i]!;
        if (state === 0) { if (b === 0xff) state = 1; }
        else if (state === 1) {
          if (b === 0xd9) { end = p + i + 1; break outer; }
          if (b === 0x00 || (b >= 0xd0 && b <= 0xd7)) state = 0;
          else if (b !== 0xff) state = 2;
        } else if (state === 2) { hi = b; state = 3; }
        else { skip = ((hi << 8) | b) - 2; state = 0; }
        i++;
      }
      p += chunk.length;
    }
  }

  // SOI, APP0 (if it comes first), the cleaned EXIF, the other kept segments, image data.
  await dst.write(Buffer.from([0xff, 0xd8]));
  let rest = kept;
  if (kept[0]?.marker === 0xe0) { await copyRange(src, dst, kept[0].from, kept[0].to); rest = kept.slice(1); }
  let cleaned = exifTiff ? cleanTiff(exifTiff, mode) : null;
  if (cleaned && cleaned.length > 65000) cleaned = exifTiff ? cleanTiff(exifTiff, "orientation") : null;
  if (cleaned) await dst.write(exifApp1(cleaned));
  for (const seg of rest) await copyRange(src, dst, seg.from, seg.to);
  await copyRange(src, dst, sosPos, end);
}

const PNG_DROP = new Set(["tEXt", "iTXt", "zTXt", "tIME"]);

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[n] = c >>> 0;
  }
  return tbl;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** PNG: removes text and time (tEXt, iTXt, zTXt, tIME), cleans eXIf (mode), removes data after IEND. */
async function stripPng(src: Source, dst: R2Writer, mode: MetadataMode): Promise<void> {
  const size = src.size;
  await dst.write(await src.read(0, 8));
  let pos = 8;
  let blocks = 0;
  while (pos + 8 <= size) {
    checkBlockCount(++blocks);
    const h = await src.read(pos, 8);
    const len = h.readUInt32BE(0);
    const type = h.toString("ascii", 4, 8);
    const total = 12 + len;
    if (type === "eXIf") {
      const data = len <= 1024 * 1024 ? await src.read(pos + 8, len) : null;
      const cleaned = data ? cleanTiff(data, mode) : null;
      if (cleaned) {
        const typeAndData = Buffer.concat([Buffer.from("eXIf", "ascii"), cleaned]);
        const out = Buffer.alloc(12 + cleaned.length);
        out.writeUInt32BE(cleaned.length, 0);
        typeAndData.copy(out, 4);
        out.writeUInt32BE(crc32(typeAndData), 8 + cleaned.length);
        await dst.write(out);
      }
    } else if (!PNG_DROP.has(type)) await copyRange(src, dst, pos, Math.min(size, pos + total));
    pos += total;
    if (type === "IEND") break;
  }
}

/** WebP: removes XMP, cleans EXIF (mode), corrects the VP8X flags and the RIFF size. */
async function stripWebp(src: Source, dst: R2Writer, mode: MetadataMode): Promise<void> {
  const size = src.size;
  const riffEnd = Math.min(size, 8 + (await src.read(4, 4)).readUInt32LE(0));
  const chunks: { pos: number; total: number; fourcc: string }[] = [];
  let pos = 12;
  while (pos + 8 <= riffEnd) {
    const h = await src.read(pos, 8);
    const fourcc = h.toString("ascii", 0, 4);
    const len = h.readUInt32LE(4);
    const total = 8 + len + (len % 2);
    chunks.push({ pos, total, fourcc });
    checkBlockCount(chunks.length);
    pos += total;
  }
  // The new EXIF chunk (or none). Some programs save it with an "Exif\0\0" prefix.
  let exifChunk: Buffer | null = null;
  const exifSrc = chunks.find((c) => c.fourcc === "EXIF");
  if (exifSrc && exifSrc.total <= 1024 * 1024 + 9) {
    let tiff = (await src.read(exifSrc.pos + 8, exifSrc.total - 8));
    tiff = tiff.subarray(0, (await src.read(exifSrc.pos + 4, 4)).readUInt32LE(0));
    if (tiff.toString("binary", 0, 6) === "Exif\0\0") tiff = tiff.subarray(6);
    const cleaned = cleanTiff(Buffer.from(tiff), mode);
    if (cleaned) {
      const pad = cleaned.length % 2;
      const chunk = Buffer.alloc(8 + cleaned.length + pad);
      chunk.write("EXIF", 0, "ascii");
      chunk.writeUInt32LE(cleaned.length, 4);
      cleaned.copy(chunk, 8);
      exifChunk = chunk;
    }
  }
  const hasVp8x = chunks.some((c) => c.fourcc === "VP8X");
  if (!hasVp8x) exifChunk = null; // a simple WebP without VP8X can't have EXIF
  const keep = chunks.filter((c) => c.fourcc !== "EXIF" && c.fourcc !== "XMP ");
  const riffSize = 4 + keep.reduce((s, c) => s + c.total, 0) + (exifChunk?.length ?? 0);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(riffSize, 4);
  head.write("WEBP", 8, "ascii");
  await dst.write(head);
  for (const c of keep) {
    if (c.fourcc === "VP8X") {
      const vp8x = Buffer.from(await src.read(c.pos, c.total));
      vp8x[8] = (vp8x[8]! & ~0x0c) | (exifChunk ? 0x08 : 0); // the EXIF (0x08) and XMP (0x04) flags
      await dst.write(vp8x);
    } else {
      await copyRange(src, dst, c.pos, Math.min(size, c.pos + c.total));
    }
  }
  if (exifChunk) await dst.write(exifChunk); // EXIF at the end, as the container specification requires
}

/**
 * Saves a copy of the image without metadata (lossless) to R2 under `key`. By default it keeps the camera data ("camera").
 * An unsupported format (GIF has no EXIF; HEIC and AVIF) or a damaged file is copied unchanged; the result is then false.
 */
export async function storeStripped(src: Source, key: string, ext: string, mode: MetadataMode = "camera"): Promise<boolean> {
  const strip = ext === "jpg" ? stripJpeg : ext === "png" ? stripPng : ext === "webp" ? stripWebp : null;
  if (strip) {
    const dst = new R2Writer(key);
    try {
      await strip(src, dst, mode);
      if (dst.size === 0) throw new Error("empty output");
      await dst.finish();
      return true;
    } catch (err) {
      await dst.abort();
      console.error("[images] metadata strip failed:", err);
    }
  }
  const dst = new R2Writer(key);
  try {
    await copyRange(src, dst, 0, src.size);
    await dst.finish();
  } catch (err) {
    await dst.abort();
    throw err;
  }
  return false;
}

// ════════════════════════════════════════════════════════════════════════════
// Dimensions
// ════════════════════════════════════════════════════════════════════════════

export type Dimensions = { width: number; height: number };

/** Image dimensions with the EXIF orientation applied; null when unknown (HEIC, AVIF, damaged file). */
export async function readDimensions(src: Source, ext: string): Promise<Dimensions | null> {
  try {
    const d = ext === "jpg" ? await jpegSize(src) : ext === "png" ? await pngSize(src)
      : ext === "webp" ? await webpSize(src) : ext === "gif" ? await gifSize(src) : null;
    if (!d || !d.width || !d.height) return null;
    return (d.orientation ?? 1) >= 5 ? { width: d.height, height: d.width } : { width: d.width, height: d.height };
  } catch {
    return null;
  }
}

type RawSize = Dimensions & { orientation?: number | null };

async function gifSize(src: Source): Promise<RawSize> {
  const b = await src.read(6, 4);
  return { width: b.readUInt16LE(0), height: b.readUInt16LE(2) };
}

async function pngSize(src: Source): Promise<RawSize> {
  const b = await src.read(16, 8);
  return { width: b.readUInt32BE(0), height: b.readUInt32BE(4) };
}

async function jpegSize(src: Source): Promise<RawSize | null> {
  let orientation: number | null = null;
  for (let pos = 2, n = 0; n < MAX_BLOCKS; n++) {
    const h = await src.read(pos, 4);
    if (h.length < 4 || h[0] !== 0xff) return null;
    const m = h[1]!;
    if (m === 0xff) { pos += 1; continue; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { pos += 2; continue; }
    const len = h.readUInt16BE(2);
    if (m === 0xe1 && orientation === null) {
      const data = await src.read(pos + 4, len - 2);
      if (data.toString("binary", 0, 6) === "Exif\0\0") orientation = tiffOrientation(data.subarray(6));
    }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const sof = await src.read(pos + 4, 5);
      return { width: sof.readUInt16BE(3), height: sof.readUInt16BE(1), orientation };
    }
    pos += 2 + len;
  }
  return null;
}

async function webpSize(src: Source): Promise<RawSize | null> {
  const b = await src.read(12, 18);
  const first = b.toString("latin1", 0, 4);
  if (first === "VP8 ") return { width: b.readUInt16LE(14) & 0x3fff, height: b.readUInt16LE(16) & 0x3fff };
  if (first === "VP8L") {
    const bits = b.readUInt32LE(9);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (first !== "VP8X") return null;
  let orientation: number | null = null;
  for (let pos = 12, n = 0; pos + 8 <= src.size && n < MAX_BLOCKS; n++) {
    const h = await src.read(pos, 8);
    const len = h.readUInt32LE(4);
    if (h.toString("latin1", 0, 4) === "EXIF" && len <= 1024 * 1024) {
      const data = await src.read(pos + 8, len);
      orientation = tiffOrientation(data.toString("binary", 0, 6) === "Exif\0\0" ? data.subarray(6) : data);
      break;
    }
    pos += 8 + len + (len % 2);
  }
  return { width: b.readUIntLE(12, 3) + 1, height: b.readUIntLE(15, 3) + 1, orientation };
}
