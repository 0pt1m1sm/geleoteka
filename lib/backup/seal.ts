import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Readable, Transform, Writable, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

/**
 * Формат файла: "GLBK1" + 12 байт IV + AES-256-GCM(gzip(SQL)) + 16 байт метки.
 * Метка GCM ловит любую порчу и обрезку: битый файл не расшифруется.
 */
const MAGIC = Buffer.from("GLBK1");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function parseBackupKey(raw: string | undefined): Buffer {
  const key = Buffer.from(raw ?? "", "base64");
  if (key.length !== 32) throw new Error("backup: BACKUP_ENCRYPTION_KEY должен быть 32 байта в base64");
  return key;
}

class Tap extends Transform {
  readonly hash = createHash("sha256");
  bytes = 0;
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    cb(null, chunk);
  }
}

export interface Sealed {
  data: Buffer;
  sha256: string;
  plainBytes: number;
}

export async function seal(source: AsyncIterable<Buffer>, key: Buffer): Promise<Sealed> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const tap = new Tap();
  const out: Buffer[] = [MAGIC, iv];
  await pipeline(
    Readable.from(source, { objectMode: false }),
    tap,
    createGzip(),
    cipher,
    new Writable({ write: (c: Buffer, _e, cb) => { out.push(c); cb(); } }),
  );
  out.push(cipher.getAuthTag());
  return { data: Buffer.concat(out), sha256: tap.hash.digest("hex"), plainBytes: tap.bytes };
}

/** Расшифровать и распаковать в sink; вернуть хеш исходного SQL. Порча — исключение. */
export async function unseal(data: Buffer, key: Buffer, sink?: Writable): Promise<{ sha256: string; plainBytes: number }> {
  const head = MAGIC.length + IV_BYTES;
  if (data.length < head + TAG_BYTES || !data.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("backup: это не файл резервной копии");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(MAGIC.length, head));
  decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
  const tap = new Tap();
  await pipeline(
    Readable.from([data.subarray(head, data.length - TAG_BYTES)], { objectMode: false }),
    decipher,
    createGunzip(),
    tap,
    sink ?? new Writable({ write: (_c, _e, cb) => cb() }),
  );
  return { sha256: tap.hash.digest("hex"), plainBytes: tap.bytes };
}
