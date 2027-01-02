import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui";
import { confirmBazonWriteOff } from "@/app/actions/bazon";
import { listPendingWriteOffs } from "@/lib/stock/holds";
import { formatDateTime } from "@/lib/i18n/format";
import { tenantLocale } from "@/lib/i18n/server";
import { tenantDb } from "@/lib/tenant/scoped-db";

/** Отданные детали, которые ещё не списаны в Bazon. Пусто — блока нет. */
export async function ExternalWriteOffs({ canConfirm }: { canConfirm: boolean }): Promise<React.ReactElement | null> {
  const db = await tenantDb();
  const pending = await listPendingWriteOffs(db);
  if (!pending.length) return null;
  const locale = await tenantLocale();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Нужно списать в Bazon ({pending.length})</CardTitle>
        <CardDescription>
          Детали уже отданы, но в Bazon ещё числятся. На сайте они не продаются. После продажи в Bazon строка исчезнет сама за несколько
          минут; если не исчезла — нажмите «Уже списано».
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="space-y-2">
          {pending.map((p) => (
            <li key={p.id} className="flex flex-wrap items-start justify-between gap-3 border-t border-[var(--border)] pt-2 text-sm">
              <div>
                <Link href={`/admin/parts/${p.partId}`} className="font-medium hover:underline">
                  {p.name}
                </Link>
                <div className="text-[var(--foreground-muted)]">
                  {p.article} · {p.qty} шт. ·{" "}
                  {p.href ? (
                    <Link href={p.href} className="text-[var(--color-accent)] hover:underline">
                      {p.document}
                    </Link>
                  ) : (
                    p.document
                  )}{" "}
                  · {formatDateTime(p.since, locale, { dateStyle: "short", timeStyle: "short" })}
                </div>
              </div>
              {p.sale !== null ? (
                <span className="text-xs text-[var(--foreground-muted)]">{p.sale ? `Выдайте сделку № ${p.sale} в Bazon` : "Сделка в Bazon создаётся — сами не списывайте"}</span>
              ) : canConfirm ? (
                <form action={confirmBazonWriteOff}>
                  <input type="hidden" name="holdId" value={p.id} />
                  <button type="submit" className="btn btn-ghost text-xs">
                    Уже списано
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
