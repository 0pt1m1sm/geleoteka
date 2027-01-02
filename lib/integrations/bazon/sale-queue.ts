/**
 * Поручения воркеру сделок, которые дают из транзакций заказа и сметы. Отдельно
 * от sales.ts, чтобы действия с заказом не тянули за собой клиента Bazon. Отмену
 * поручают сами брони, когда их снимают (lib/stock/holds.ts).
 */

import { assignToSale } from "@/lib/stock/holds";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

export type SaleSource = "ORDER" | "ESTIMATE";

/** Подключение, которое принимает сделки; null — отправка выключена. */
async function salesConnection(tx: Db): Promise<string | null> {
  const conn = (await tx.integrationConnection.findFirst({
    where: { provider: "BAZON", mode: { in: ["READ_APPLY", "PAUSED"] }, salesEnabled: true },
    select: { id: true },
  })) as { id: string } | null;
  return conn?.id ?? null;
}

/** Из этих броней — те, чей товар есть в Bazon. */
async function fromBazon<T extends { partId: string }>(tx: Db, connectionId: string, holds: T[]): Promise<T[]> {
  const links = (await tx.externalLink.findMany({
    where: { connectionId, entityType: "PART", localId: { in: holds.map((h) => h.partId) } },
    select: { localId: true },
  })) as Array<{ localId: string }>;
  const known = new Set(links.map((l) => l.localId));
  return holds.filter((h) => known.has(h.partId));
}

/** Завести поручение и отдать ему брони. */
export async function openSale(
  tx: Db,
  input: { connectionId: string; sourceType: SaleSource; sourceId: string; sourceNumber: string | null; holdIds: string[]; nextAttemptAt?: Date; message?: string },
): Promise<string> {
  const { holdIds, ...data } = input;
  const sale = (await tx.externalSale.create({ data, select: { id: true } })) as { id: string };
  await assignToSale(tx, sale.id, holdIds);
  return sale.id;
}

/**
 * Заказ с сайта — в очередь на сделку. Вызывать в транзакции оформления, после
 * брони: заказ без поручения менеджер переносил бы руками, не зная об этом.
 */
export async function queueSale(tx: Db, order: { id: string; number: string | null }): Promise<boolean> {
  const connectionId = await salesConnection(tx);
  if (!connectionId) return false;
  const holds = (await tx.partHold.findMany({
    where: { sourceType: "ORDER", sourceId: order.id, status: "HELD" },
    select: { id: true, partId: true },
  })) as Array<{ id: string; partId: string }>;
  const ours = await fromBazon(tx, connectionId, holds);
  if (!ours.length) return false;
  await openSale(tx, { connectionId, sourceType: "ORDER", sourceId: order.id, sourceNumber: order.number, holdIds: ours.map((h) => h.id) });
  return true;
}

/**
 * Согласованная смета — в очередь на сделку. Повтор безопасен: деталь, которая
 * уже в живой сделке, во вторую не попадёт. Вызывать в транзакции согласования,
 * когда строка подключения уже захвачена (lockStockOwner).
 */
export async function queueEstimateSale(tx: Db, estimateId: string): Promise<boolean> {
  const connectionId = await salesConnection(tx);
  if (!connectionId) return false;
  const estimate = (await tx.estimate.findUnique({
    where: { id: estimateId },
    select: { number: true, dealId: true, estimateLines: { where: { type: "PART", partId: { not: null } }, select: { id: true } } },
  })) as { number: string | null; dealId: string; estimateLines: Array<{ id: string }> } | null;
  if (!estimate) return false;
  // Позиции заказа с сайта повторены в смете розничной сделки; у них своя сделка в Bazon.
  const retail = (await tx.partOrderItem.findMany({
    where: { order: { dealId: estimate.dealId, status: { not: "CANCELLED" } } },
    select: { partId: true },
  })) as Array<{ partId: string }>;
  const holds = (await tx.partHold.findMany({
    where: {
      sourceType: "ESTIMATE_LINE",
      sourceId: { in: estimate.estimateLines.map((l) => l.id) },
      status: "HELD",
      partId: { notIn: retail.map((i) => i.partId) },
    },
    select: { id: true, partId: true, saleId: true },
  })) as Array<{ id: string; partId: string; saleId: string | null }>;
  const live = { id: { in: holds.flatMap((h) => h.saleId ?? []) }, status: { notIn: ["DONE", "CANCELED"] } };
  // Отмену, до которой ещё не дошли, отзываем: детали снова нужны.
  await tx.externalSale.updateMany({ where: live, data: { cancelRequested: false } });
  const busy = new Set(((await tx.externalSale.findMany({ where: live, select: { id: true } })) as Array<{ id: string }>).map((s) => s.id));
  const ours = await fromBazon(tx, connectionId, holds.filter((h) => !h.saleId || !busy.has(h.saleId)));
  if (!ours.length) return false;
  await openSale(tx, { connectionId, sourceType: "ESTIMATE", sourceId: estimateId, sourceNumber: estimate.number, holdIds: ours.map((h) => h.id) });
  return true;
}

/** Сделка ещё нужна: заказ не отменён, у сметы остались незакрытые брони. */
export async function saleWanted(db: Db, sale: { id: string; sourceType: SaleSource; sourceId: string }): Promise<boolean> {
  if (sale.sourceType === "ESTIMATE") {
    return ((await db.partHold.count({ where: { saleId: sale.id, status: { in: ["HELD", "AWAITING_WRITE_OFF"] } } })) as number) > 0;
  }
  const order = (await db.partShipment.findUnique({ where: { id: sale.sourceId }, select: { status: true } })) as { status: string } | null;
  return order !== null && order.status !== "CANCELLED";
}

/** Человек устранил причину, по которой сделка остановилась: пробуем ещё раз. */
export async function retrySale(db: Db, id: string): Promise<void> {
  const sale = (await db.externalSale.findUnique({
    where: { id },
    select: { id: true, externalId: true, sourceType: true, sourceId: true },
  })) as { id: string; externalId: string | null; sourceType: SaleSource; sourceId: string } | null;
  if (!sale) return;
  // Держать уже нечего — повторяем отмену, а не резервируем деталь заново.
  const cancel = !(await saleWanted(db, sale));
  await db.externalSale.updateMany({
    where: { id, status: "ATTENTION" },
    data: {
      // Сделка уже есть — зарезервируем её ещё раз, а не создадим вторую.
      status: sale.externalId ? "OPEN" : "QUEUED",
      cancelRequested: cancel,
      ...(cancel ? {} : { reservedAt: null }),
      message: null,
      attempts: 0,
      nextAttemptAt: null,
    },
  });
}
