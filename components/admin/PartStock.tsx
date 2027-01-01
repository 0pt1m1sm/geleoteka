import Link from "next/link";
import { formatDate } from "@/lib/utils";
import { listOpenHolds } from "@/lib/stock/holds";
import { tenantDb } from "@/lib/tenant/scoped-db";

/** Остаток товара: сколько есть, сколько обещано и кому. */
export async function PartStock({
  partId,
  onHand,
  inBazon,
}: {
  partId: string;
  onHand: number;
  inBazon: boolean;
}): Promise<React.ReactElement> {
  const holds = await listOpenHolds(await tenantDb(), partId);
  const reserved = holds.reduce((sum, h) => sum + h.qty, 0);

  return (
    <section className="mt-8">
      <h2 className="text-lg font-semibold mb-3">Остаток</h2>

      <div className="grid grid-cols-3 gap-3 mb-4">
        {[
          { label: inBazon ? "Есть в Bazon" : "Есть", value: onHand },
          { label: "В броне", value: reserved },
          { label: "Свободно", value: Math.max(0, onHand - reserved) },
        ].map((c) => (
          <div key={c.label} className="card text-center py-3">
            <div className="text-xs text-[var(--foreground-muted)] break-words leading-tight">{c.label}</div>
            <div className="text-xl font-bold tabular-nums text-[var(--color-accent)]">{c.value}</div>
          </div>
        ))}
      </div>

      {holds.length === 0 ? (
        <p className="text-sm text-[var(--foreground-muted)]">Никому не обещан.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {holds.map((h) => (
            <li key={h.id} className="flex flex-wrap justify-between gap-2 border-t border-[var(--border)] pt-2">
              {h.href ? (
                <Link href={h.href} className="text-[var(--color-accent)] hover:underline">
                  {h.document}
                </Link>
              ) : (
                <span>{h.document}</span>
              )}
              <span className="text-[var(--foreground-muted)]">
                {h.qty} шт. · {h.status === "HELD" ? "забронировано" : "отдано, ждёт списания в Bazon"} · {formatDate(h.since)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
