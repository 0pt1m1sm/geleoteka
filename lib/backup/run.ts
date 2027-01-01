import { Client } from "pg";
import { dumpDatabase, type DumpManifest } from "./dump";
import { seal, unseal } from "./seal";
import type { BackupStore } from "./storage";

export const KEEP_COPIES = 3;
/** Только проверенные копии. */
export const READY_PREFIX = "daily/";
/** Загруженное, но ещё не проверенное: в ротации не участвует. */
export const PENDING_PREFIX = "pending/";
const SUFFIX = ".sql.gz.enc";
const LOCK_KEY = 727_200_31;

export type BackupResult =
  | { status: "skipped"; reason: "already-done-today" | "already-running"; copies: number }
  | { status: "done"; key: string; bytes: number; plainBytes: number; rows: number; tables: number; copies: number; removed: number };

interface Deps {
  store: BackupStore;
  key: Buffer;
  databaseUrl: string;
  now?: Date;
  /** Подмена для тестов. */
  dump?: (client: Client, now: Date) => AsyncGenerator<Buffer, DumpManifest>;
}

const isReady = (key: string): boolean => key.startsWith(READY_PREFIX) && key.endsWith(SUFFIX);

/**
 * Одна копия в сутки (UTC). Порядок — главное в этой функции: старые копии
 * удаляются ПОСЛЕ того, как новая загружена, скачана обратно и расшифрована до
 * тех же байт. Любой сбой раньше оставляет прежние копии нетронутыми.
 */
export async function runBackup({ store, key, databaseUrl, now = new Date(), dump = dumpDatabase }: Deps): Promise<BackupResult> {
  const client = new Client({ connectionString: databaseUrl, application_name: "geleoteka-backup", connectionTimeoutMillis: 15_000 });
  // Без обработчика обрыв соединения уронил бы весь процесс сайта.
  client.on("error", () => {});
  await client.connect();
  try {
    const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    const ready = (await store.list(READY_PREFIX)).filter(isReady);
    if (!lock.rows[0]?.ok) return { status: "skipped", reason: "already-running", copies: ready.length };

    const stamp = now.toISOString().slice(0, 19).replace(/:/g, "-") + "Z";
    const day = stamp.slice(0, 10);
    if (ready.some((k) => k.startsWith(`${READY_PREFIX}${day}`))) {
      return { status: "skipped", reason: "already-done-today", copies: ready.length };
    }

    // Хвосты прошлых оборванных попыток.
    for (const stale of await store.list(PENDING_PREFIX)) await store.remove(stale);

    let manifest: DumpManifest | null = null;
    async function* source(): AsyncGenerator<Buffer> {
      manifest = yield* dump(client, now);
    }
    const sealed = await seal(source(), key);
    const info = manifest as DumpManifest | null;
    if (!info || info.totalRows === 0 || !info.tables.User) {
      throw new Error("backup: выгрузка пуста — копия не сохранена");
    }

    const pending = `${PENDING_PREFIX}${stamp}${SUFFIX}`;
    const final = `${READY_PREFIX}${stamp}${SUFFIX}`;
    await store.put(pending, sealed.data);
    await verify(store, pending, key, sealed.sha256);
    await store.copy(pending, final);
    await verify(store, final, key, sealed.sha256);
    await store.remove(pending);

    const all = (await store.list(READY_PREFIX)).filter(isReady).sort();
    if (!all.includes(final)) throw new Error("backup: новой копии нет в списке — старые не удаляю");
    const extra = all.slice(0, Math.max(0, all.length - KEEP_COPIES)).filter((k) => k !== final);
    for (const old of extra) await store.remove(old);

    return {
      status: "done",
      key: final,
      bytes: sealed.data.length,
      plainBytes: sealed.plainBytes,
      rows: info.totalRows,
      tables: Object.keys(info.tables).length,
      copies: all.length - extra.length,
      removed: extra.length,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function verify(store: BackupStore, objectKey: string, key: Buffer, sha256: string): Promise<void> {
  const back = await unseal(await store.get(objectKey), key);
  if (back.sha256 !== sha256) throw new Error("backup: скачанная копия не совпала с исходной");
}
