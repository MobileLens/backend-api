import { env } from "cloudflare:workers";

// Reading and writing large files in pieces: a Worker has 128 MB of memory for all requests at once, and a photo up to 60 MB.

/** How much of one file we keep in memory. R2 needs parts of at least 5 MiB, all equal (except the last). */
export const PART_BYTES = 5 * 1024 * 1024;

/** A file that can be read at any position. The returned buffer must not be modified. */
export type Source = { size: number; read(pos: number, length: number): Promise<Buffer> };

export const bufferSource = (data: Buffer): Source => ({
  size: data.length,
  read: async (pos, length) => data.subarray(pos, pos + length),
});

/** An R2 object read in windows of PART_BYTES; small reads next to each other make no new requests. */
export async function r2Source(key: string): Promise<Source | null> {
  const head = await env.MEDIA.head(key);
  if (!head) return null;
  const { size } = head;
  let start = 0, window: Buffer = Buffer.alloc(0);
  return {
    size,
    async read(pos, length) {
      const end = Math.min(size, pos + length);
      if (end <= pos) return Buffer.alloc(0);
      if (pos < start || end > start + window.length) {
        const part = await env.MEDIA.get(key, { range: { offset: pos, length: Math.min(size - pos, Math.max(length, PART_BYTES)) } });
        if (!part) throw new Error(`R2 object disappeared: ${key}`);
        window = Buffer.from(await part.arrayBuffer());
        start = pos;
      }
      return window.subarray(pos - start, end - start);
    },
  };
}

/** Writes an R2 object from pieces of any size. The object comes into being only in finish(). */
export class R2Writer {
  size = 0;
  #part = Buffer.allocUnsafe(256 * 1024);
  #used = 0;
  #upload: R2MultipartUpload | null = null;
  #parts: R2UploadedPart[] = [];

  constructor(private readonly key: string) {}

  async write(data: Uint8Array): Promise<void> {
    this.size += data.length;
    for (let pos = 0; pos < data.length;) {
      const n = Math.min(data.length - pos, PART_BYTES - this.#used);
      this.#reserve(this.#used + n);
      this.#part.set(data.subarray(pos, pos + n), this.#used);
      this.#used += n;
      pos += n;
      if (this.#used === PART_BYTES) await this.#sendPart();
    }
  }

  #reserve(bytes: number): void {
    if (bytes <= this.#part.length) return;
    const bigger = Buffer.allocUnsafe(Math.min(PART_BYTES, Math.max(bytes, this.#part.length * 2)));
    this.#part.copy(bigger, 0, 0, this.#used);
    this.#part = bigger;
  }

  async #sendPart(): Promise<void> {
    this.#upload ??= await env.MEDIA.createMultipartUpload(this.key);
    this.#parts.push(await this.#upload.uploadPart(this.#parts.length + 1, this.#part.subarray(0, this.#used)));
    this.#used = 0;
  }

  /** The whole content, if nothing has gone to R2 yet (a small file); finish() is then not needed. */
  inMemory(): Buffer | null {
    return this.#upload ? null : this.#part.subarray(0, this.#used);
  }

  async finish(): Promise<void> {
    if (!this.#upload) { await env.MEDIA.put(this.key, this.#part.subarray(0, this.#used)); return; }
    if (this.#used > 0) await this.#sendPart();
    await this.#upload.complete(this.#parts);
  }

  /** Abandons an unfinished write. */
  async abort(): Promise<void> {
    await this.#upload?.abort().catch((err: unknown) => console.error("[r2] could not abort upload:", err));
  }
}

/** Copies the range [from, to) of the file to the end of the object being written. */
export async function copyRange(src: Source, dst: R2Writer, from: number, to: number): Promise<void> {
  for (let pos = from; pos < to;) {
    const part = await src.read(pos, Math.min(1024 * 1024, to - pos));
    if (part.length === 0) return;
    await dst.write(part);
    pos += part.length;
  }
}
