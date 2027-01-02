import { Card } from "@/components/ui";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { BAZON_SALE_SELECT, BazonSaleLine, type BazonSaleView } from "./BazonSaleLine";

/** Сделки Bazon с деталями этих смет. Нет сделок — блока нет. */
export async function EstimateSales({ where }: { where: { id: string } | { dealId: string } }): Promise<React.ReactElement | null> {
  const db = await tenantDb();
  const estimates = (await db.estimate.findMany({ where, select: { id: true } })) as Array<{ id: string }>;
  const sales = (await db.externalSale.findMany({
    where: {
      sourceType: "ESTIMATE",
      sourceId: { in: estimates.map((e) => e.id) },
      // Отправлять было нечего — говорить не о чем.
      NOT: { status: { in: ["DONE", "CANCELED"] }, externalId: null },
    },
    select: BAZON_SALE_SELECT,
    orderBy: { createdAt: "asc" },
  })) as BazonSaleView[];
  if (!sales.length) return null;
  return (
    <Card>
      <h3 className="font-semibold">Детали в Bazon</h3>
      {sales.map((s) => (
        <BazonSaleLine key={s.id} sale={s} />
      ))}
    </Card>
  );
}
