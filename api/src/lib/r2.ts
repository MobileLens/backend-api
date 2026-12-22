import { env } from "cloudflare:workers";

// Czytanie i pisanie dużych plików kawałkami: Worker ma 128 MB pamięci na wszystkie żądania naraz, a zdjęcie do 60 MB.

/** Tyle danych jednego pliku trzymamy w pamięci. R2 wymaga części co najmniej 5 MiB, wszystkich (oprócz ostatniej) równych. */
export const PART_BYTES = 5 * 1024 * 1024;

/** Plik do odczytu w dowolnym miejscu. Zwróconego bufora nie wolno zmieniać. */
export type Source = { size: number; read(pos: number, length: number): Promise<Buffer> };

export const bufferSource = (data: Buffer): Source => ({
  size: data.length,
  read: async (pos, length) => data.subarray(pos, pos + length),
});

/** Obiekt R2 czytany oknami po PART_BYTES; kolejne małe odczyty obok siebie nie robią nowych żądań. */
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

/** Zapisuje obiekt R2 z kawałków dowolnej wielkości. Obiekt powstaje dopiero w finish(). */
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

  /** Cała treść, jeśli nic jeszcze nie trafiło do R2 (mały plik); wtedy finish() nie jest potrzebne. */
  inMemory(): Buffer | null {
    return this.#upload ? null : this.#part.subarray(0, this.#used);
  }

  async finish(): Promise<void> {
    if (!this.#upload) { await env.MEDIA.put(this.key, this.#part.subarray(0, this.#used)); return; }
    if (this.#used > 0) await this.#sendPart();
    await this.#upload.complete(this.#parts);
  }

  /** Porzuca niedokończony zapis. */
  async abort(): Promise<void> {
    await this.#upload?.abort().catch((err: unknown) => console.error("[r2] could not abort upload:", err));
  }
}

/** Kopiuje zakres [from, to) pliku na koniec zapisywanego obiektu. */
export async function copyRange(src: Source, dst: R2Writer, from: number, to: number): Promise<void> {
  for (let pos = from; pos < to;) {
    const part = await src.read(pos, Math.min(1024 * 1024, to - pos));
    if (part.length === 0) return;
    await dst.write(part);
    pos += part.length;
  }
}
