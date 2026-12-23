// Host orchestration: translate a fulfillment close into stock CONSUMPTION
// movements. Bridges CRM (the deal's APPROVED estimate PART lines) and the WMS
// core (recordMovement). NOT part of lib/wms — it knows about Estimate/Deal.
import { consumeStock, type DbClientPort } from "@/lib/wms/public";
import { syncSoldOutUsedPart, type SoldOutClient } from "@/lib/parts/sold-out";
import { TENANT_KEY, defaultWarehouseId } from "@/lib/wms-host";
import { externallyManagedPartIds, lockStockOwner, openWriteOff, writeOffLineKeys } from "./external-stock";
import { releaseIssuedLineHold } from "./reservations";

interface ConsumeInput {
  /** The deal whose APPROVED estimate names the consumed parts. */
  dealId: string;
  /** Opaque source type stored on each movement (e.g. "RepairOrder", "PartShipment"). */
  sourceType: string;
  /** Source id base — the movement source id is `${sourceId}:${estimateLineId}`. */
  sourceId: string;
  actorId?: string;
  /** Обработать только товары с внешним остатком: наши строки документа уже
   *  списаны раньше (упаковка по скану). */
  externalOnly?: boolean;
}

/** Деталь отдана, но списать её должен человек во внешней системе. */
export interface IssuedExternally {
  partId: string;
  qty: number;
}

/**
 * Consume the parts named on the deal's APPROVED estimate (canonical source).
 * One CONSUMPTION movement per PART line with a partId, keyed idempotently by
 * `${sourceId}:${lineId}` so a re-close is a no-op. If the deal has no APPROVED
 * estimate (e.g. a retail order whose estimate stays DRAFT — those consume at
 * sale time instead), this is a safe no-op.
 *
 * Товары, чьим остатком владеет внешняя система, у нас не списываются: бронь
 * сметы переходит в «ждёт списания» и держит деталь, пока её не спишут там
 * (lib/fulfillment/external-stock.ts). Они и возвращаются — чтобы сказать об
 * этом человеку, который закрывает документ.
 *
 * Runs inside the caller's `$transaction` (pass the tx as `client`).
 */
export async function consumeApprovedEstimateParts(
  client: DbClientPort,
  input: ConsumeInput,
): Promise<IssuedExternally[]> {
  await lockStockOwner(client);
  const estimate = (await client.estimate.findFirst({
    where: { dealId: input.dealId, stage: "APPROVED" },
    orderBy: { approvedAt: "desc" },
    select: {
      estimateLines: {
        where: { type: "PART", partId: { not: null } },
        select: { id: true, partId: true, qty: true },
      },
    },
  })) as { estimateLines: Array<{ id: string; partId: string | null; qty: number }> } | null;
  if (!estimate) return [];

  const warehouseId = await defaultWarehouseId(client);
  const external = await externallyManagedPartIds(
    client,
    estimate.estimateLines.map((l) => l.partId).filter((id): id is string => Boolean(id)),
  );
  // Повторное закрытие — no-op, даже если между закрытиями сменился владелец
  // остатка: строка расходуется один раз, у нас ИЛИ снаружи.
  const writtenOff = await writeOffLineKeys(client, input.sourceType, input.sourceId);
  const consumed = external.size ? await consumedLineIds(client, input) : new Set<string>();
  const issued: IssuedExternally[] = [];
  for (const line of estimate.estimateLines) {
    if (!line.partId) continue;
    const qty = Math.round(line.qty);
    if (qty <= 0 || writtenOff.has(line.id)) continue;
    if (external.has(line.partId)) {
      if (consumed.has(line.id)) continue;
      await openWriteOff(client, {
        partId: line.partId,
        qty,
        warehouseId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        lineKey: line.id,
        actorId: input.actorId,
      });
      await releaseIssuedLineHold(client, { id: line.id, partId: line.partId }, input.actorId);
      issued.push({ partId: line.partId, qty });
      continue;
    }
    if (input.externalOnly) continue;
    // consumeStock = CONSUMPTION movement + bin deduction (unplaced-first, then
    // oldest bins) so Σbins tracks on-hand. Runs in the caller's tx (composed).
    await consumeStock(client, {
      item: { itemId: line.partId, warehouseId },
      qty,
      source: { type: input.sourceType, id: `${input.sourceId}:${line.id}` },
      actorId: input.actorId,
      tenantKey: TENANT_KEY,
    });
    // Главный путь расхода для сервиса: б/у узел ставят клиенту по ремонт-
    // ордеру. Без снятия с витрины следующий покупатель кладёт проданную
    // деталь в корзину и упирается в «недостаточно на складе» на оформлении.
    await syncSoldOutUsedPart(client as unknown as SoldOutClient, line.partId);
  }
  return issued;
}

async function consumedLineIds(client: DbClientPort, input: ConsumeInput): Promise<Set<string>> {
  const prefix = `${input.sourceId}:`;
  const rows = (await client.stockMovement.findMany({
    where: { tenantKey: TENANT_KEY, sourceType: input.sourceType, reason: "CONSUMPTION", sourceId: { startsWith: prefix } },
    select: { sourceId: true },
  })) as Array<{ sourceId: string | null }>;
  return new Set(rows.map((r) => (r.sourceId ?? "").slice(prefix.length)));
}
