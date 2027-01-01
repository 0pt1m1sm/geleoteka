import { NextResponse } from "next/server";

import { loadS3Config, s3Store } from "@/lib/backup/storage";
import { archivePhotos } from "@/lib/integrations/bazon/photo-archive";
import { constantTimeSecretEqual } from "@/lib/security/constant-time";
import { tenantDb } from "@/lib/tenant/scoped-db";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Дописать в хранилище фото из Bazon, которых там ещё нет
 * (.github/workflows/bazon-photos-cron.yml). `left > 0` — позвать ещё раз.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const secret = process.env.MAIL_SYNC_CRON_SECRET ?? "";
  const config = loadS3Config();
  if (!secret || !config) return NextResponse.json({ error: "not configured" }, { status: 503 });
  const authorization = request.headers.get("authorization") ?? "";
  const presented = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  if (!presented || !constantTimeSecretEqual(presented, secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const db = await tenantDb();
    const parts = (await db.part.findMany({
      where: { photos: { isEmpty: false } },
      select: { photos: true },
    })) as Array<{ photos: string[] }>;
    const result = await archivePhotos({ urls: parts.flatMap((p) => p.photos), store: s3Store(config), budgetMs: 200_000 });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    console.error("[bazon-photos] failed", e);
    // Свои сообщения безопасны; ошибки базы и сети наружу не отдаём.
    const message = e instanceof Error && e.message.startsWith("backup:") ? e.message : "photo archive failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
