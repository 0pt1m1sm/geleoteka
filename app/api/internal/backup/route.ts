import { NextResponse } from "next/server";

import { runBackup } from "@/lib/backup/run";
import { parseBackupKey } from "@/lib/backup/seal";
import { loadS3Config, s3Store } from "@/lib/backup/storage";
import { constantTimeSecretEqual } from "@/lib/security/constant-time";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Ежедневная резервная копия (.github/workflows/backup-cron.yml). Повторный
 * вызов в тот же день ничего не делает. Отдаёт только размеры и счётчики.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const secret = process.env.MAIL_SYNC_CRON_SECRET ?? "";
  const config = loadS3Config();
  const databaseUrl = process.env.DATABASE_URL;
  if (!secret || !config || !databaseUrl) {
    return NextResponse.json({ error: "not configured" }, { status: 503 });
  }
  const authorization = request.headers.get("authorization") ?? "";
  const presented = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  if (!presented || !constantTimeSecretEqual(presented, secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  try {
    const result = await runBackup({
      store: s3Store(config),
      key: parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY),
      databaseUrl,
    });
    return NextResponse.json({ ok: true, ...result, ms: Date.now() - started });
  } catch (e) {
    console.error("[backup] failed", e);
    // Свои сообщения безопасны; ошибки драйвера и сети наружу не отдаём.
    const message = e instanceof Error && e.message.startsWith("backup:") ? e.message : "backup failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
