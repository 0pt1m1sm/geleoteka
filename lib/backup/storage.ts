import { AwsClient } from "aws4fetch";

export interface BackupStore {
  list(prefix: string): Promise<string[]>;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  copy(from: string, to: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** null — копии не настроены (локальная разработка, другая установка). */
export function loadS3Config(env: Record<string, string | undefined> = process.env): S3Config | null {
  const bucket = env.BACKUP_S3_BUCKET;
  const accessKeyId = env.BACKUP_S3_ACCESS_KEY;
  const secretAccessKey = env.BACKUP_S3_SECRET_KEY;
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint: (env.BACKUP_S3_ENDPOINT || "https://s3.twcstorage.ru").replace(/\/+$/, ""),
    region: env.BACKUP_S3_REGION || "ru-1",
  };
}

const TIMEOUT_MS = 60_000;

export function s3Store(cfg: S3Config): BackupStore {
  const aws = new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: "s3",
    region: cfg.region,
    retries: 2,
  });
  const urlOf = (key: string): string =>
    `${cfg.endpoint}/${cfg.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;

  async function call(what: string, url: string, init: RequestInit): Promise<Response> {
    const res = await aws.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`backup: хранилище ответило ${res.status} на ${what}`);
    return res;
  }

  return {
    async list(prefix) {
      const res = await call("list", `${cfg.endpoint}/${cfg.bucket}?list-type=2&max-keys=1000&prefix=${encodeURIComponent(prefix)}`, { method: "GET" });
      const xml = await res.text();
      // Обрезанный список означал бы ротацию вслепую — лучше отказаться.
      if (/<IsTruncated>true</.test(xml)) throw new Error("backup: список копий не поместился в один ответ");
      return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]).sort();
    },
    async put(key, data) {
      await call("put", urlOf(key), {
        method: "PUT",
        body: new Uint8Array(data),
        headers: { "content-type": "application/octet-stream" },
      });
    },
    async get(key) {
      return Buffer.from(await (await call("get", urlOf(key), { method: "GET" })).arrayBuffer());
    },
    async copy(from, to) {
      const res = await call("copy", urlOf(to), {
        method: "PUT",
        headers: { "x-amz-copy-source": `/${cfg.bucket}/${from.split("/").map(encodeURIComponent).join("/")}` },
      });
      // S3 может вернуть 200 с ошибкой в теле.
      if ((await res.text()).includes("<Error>")) throw new Error("backup: хранилище не скопировало файл");
    },
    async remove(key) {
      await call("delete", urlOf(key), { method: "DELETE" });
    },
  };
}
