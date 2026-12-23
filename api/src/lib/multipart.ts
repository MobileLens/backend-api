import { env } from "cloudflare:workers";
import Busboy from "busboy";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bufferSource, R2Writer, r2Source, type Source } from "./r2.js";

export class UploadError extends Error {
  constructor(
    public readonly status: 400 | 413,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type ParsedUpload = {
  fields: Record<string, string>;
  file: Source;
  /** Deletes the temporary file. Always call it in `finally`. */
  cleanup: () => Promise<void>;
};

/**
 * Parses multipart/form-data as a stream: a file larger than PART_BYTES goes to R2 (tmp/) rather than memory,
 * so memory use doesn't depend on file size. A whole request over `maxBodyBytes`
 * is cut off while being received (a request without Content-Length doesn't reveal its size earlier).
 * `onReceived` gets the number of bytes received, also when receiving failed.
 *
 * Fields listed in `required` must be sent BEFORE the `file` field.
 * The other (optional) fields may come before or after the file.
 */
export async function parseMultipartUpload(
  req: Request,
  opts: {
    maxFileBytes: number; maxBodyBytes: number; required: string[];
    onReceived?: (bytes: number) => void;
  },
): Promise<ParsedUpload> {
  const contentType = req.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data/i.test(contentType) || !req.body) {
    throw new UploadError(400, "INVALID_CONTENT_TYPE", "Expected a multipart/form-data body");
  }

  const tmpKey = `tmp/${randomUUID()}`;
  const writer = new R2Writer(tmpKey);
  let inR2 = false;
  const cleanup = async () => {
    if (inR2) await env.MEDIA.delete(tmpKey).catch((err: unknown) => console.error("[upload] could not delete temp file:", err));
  };

  const discard = async () => { if (inR2) await cleanup(); else await writer.abort(); };

  const state: {
    file?: Source;
    failure?: UploadError;
    filePromise?: Promise<void>;
  } = {};
  const fields: Record<string, string> = {};

  const tooLarge = () => {
    const mb = Math.round(opts.maxFileBytes / 1024 / 1024);
    return new UploadError(413, "FILE_TOO_LARGE", `File is too large (max ${mb} MB)`);
  };

  let bb: ReturnType<typeof Busboy>;
  try {
    bb = Busboy({
      headers: { "content-type": contentType },
      // busboy reports the limit as exceeded already at a size equal to it, hence + 1
      limits: { files: 1, fields: 30, fieldSize: 4096, fileSize: opts.maxFileBytes + 1 },
    });
  } catch {
    throw new UploadError(400, "INVALID_CONTENT_TYPE", "Malformed multipart header");
  }

  bb.on("field", (name, value, info) => {
    if (info.valueTruncated) {
      state.failure ??= new UploadError(400, "FIELD_TOO_LONG", `Field ${name} is too long`);
      return;
    }
    fields[name] = value;
  });

  bb.on("filesLimit", () => {
    state.failure ??= new UploadError(400, "TOO_MANY_FILES", "Send exactly one file");
  });

  bb.on("file", (name, stream) => {
    // Extra or wrongly named files are ignored (the stream is drained).
    if (name !== "file" || state.file || state.filePromise || state.failure) {
      stream.resume();
      return;
    }

    const missing = opts.required.filter((k) => !(k in fields));
    if (missing.length > 0) {
      state.failure = new UploadError(
        400,
        "FIELDS_AFTER_FILE",
        `Send these fields before the file: ${missing.join(", ")}`,
      );
      stream.resume();
      return;
    }

    let truncated = false;
    stream.on("limit", () => { truncated = true; });

    state.filePromise = (async () => {
      for await (const chunk of stream) await writer.write(chunk as Buffer);
      if (truncated) {
        state.failure ??= tooLarge();
        return;
      }
      const small = writer.inMemory();
      if (small) { state.file = bufferSource(small); return; }
      await writer.finish();
      inR2 = true;
      state.file = (await r2Source(tmpKey))!;
    })()
      .catch((err: unknown) => {
        console.error("[upload] could not read or store the file:", err);
        state.failure ??= new UploadError(400, "UPLOAD_FAILED", "Could not read the uploaded file");
      });
  });

  const closed = new Promise<void>((resolve) => bb.once("close", () => resolve()));
  const source = Readable.fromWeb(req.body as any);
  let received = 0;
  async function* counted(chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      received += chunk.length;
      if (received > opts.maxBodyBytes) throw tooLarge();
      yield chunk;
    }
  }

  try {
    await pipeline(source, counted, bb);
    await closed;
    await state.filePromise;
  } catch (err) {
    await state.filePromise; // the write must finish before we abandon it
    await discard();
    throw err instanceof UploadError ? err : new UploadError(400, "INVALID_BODY", "Malformed or interrupted multipart body");
  } finally {
    opts.onReceived?.(received);
  }

  if (state.failure) {
    await discard();
    throw state.failure;
  }
  if (!state.file || state.file.size === 0) {
    await discard();
    throw new UploadError(400, "FILE_REQUIRED", "file is required");
  }

  return { fields, file: state.file, cleanup };
}
