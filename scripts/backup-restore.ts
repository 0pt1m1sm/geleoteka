/**
 * Достать резервную копию: список, скачивание и расшифровка в SQL-файл.
 * В базу сам ничего не пишет — восстановление делает psql (docs/runbooks/backup.md).
 *
 *   npx tsx scripts/backup-restore.ts list
 *   npx tsx scripts/backup-restore.ts fetch latest ./restore.sql
 *   npx tsx scripts/backup-restore.ts open ./скачанная-копия.sql.gz.enc ./restore.sql
 */
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";

import { READY_PREFIX } from "../lib/backup/run";
import { parseBackupKey, unseal } from "../lib/backup/seal";
import { loadS3Config, s3Store } from "../lib/backup/storage";

function store(): ReturnType<typeof s3Store> {
  const config = loadS3Config();
  if (!config) throw new Error("Нужны BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY и BACKUP_S3_SECRET_KEY");
  return s3Store(config);
}

async function main(): Promise<void> {
  const [command, source, out] = process.argv.slice(2);
  if (command === "list") {
    console.log((await store().list(READY_PREFIX)).join("\n") || "Копий нет");
    return;
  }
  if ((command !== "fetch" && command !== "open") || !source || !out) {
    throw new Error("Использование: list | fetch <latest|имя> <файл.sql> | open <файл.enc> <файл.sql>");
  }
  let data: Buffer;
  if (command === "open") {
    data = await readFile(source);
  } else {
    const s = store();
    const key = source === "latest" ? (await s.list(READY_PREFIX)).at(-1) : source;
    if (!key) throw new Error("Копий нет");
    console.log(`Копия: ${key}`);
    data = await s.get(key);
  }
  // 0600 и wx: внутри данные клиентов, существующий файл не затираем.
  const result = await unseal(data, parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY), createWriteStream(out, { flags: "wx", mode: 0o600 }));
  console.log(`Готово: ${out}, ${result.plainBytes} байт`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
