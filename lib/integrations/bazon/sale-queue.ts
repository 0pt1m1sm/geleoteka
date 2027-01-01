/**
 * Поручения воркеру сделок, которые дают из транзакций заказа. Отдельно от
 * sales.ts, чтобы остаток и брони (lib/stock/holds.ts) не тянули за собой
 * клиента Bazon.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

/** Заказ отменён или удалён: сделку в Bazon тоже нужно отменить. */
export async function requestSaleCancel(tx: Db, orderIds: readonly string[]): Promise<void> {
  if (!orderIds.length) return;
  await tx.externalSale.updateMany({
    where: { orderId: { in: [...orderIds] }, status: { notIn: ["DONE", "CANCELED"] } },
    data: { cancelRequested: true, attempts: 0, nextAttemptAt: null },
  });
}

/**
 * Заказ с сайта — в очередь на сделку. Вызывать в транзакции оформления: заказ
 * без поручения менеджер переносил бы руками, не зная об этом.
 */
export async function queueSale(tx: Db, order: { id: string; number: string | null; partIds: readonly string[] }): Promise<boolean> {
  const conn = (await tx.integrationConnection.findFirst({
    where: { provider: "BAZON", mode: { in: ["READ_APPLY", "PAUSED"] }, salesEnabled: true },
    select: { id: true },
  })) as { id: string } | null;
  if (!conn) return false;
  const fromBazon = (await tx.externalLink.count({
    where: { connectionId: conn.id, entityType: "PART", localId: { in: [...order.partIds] } },
  })) as number;
  if (!fromBazon) return false;
  await tx.externalSale.create({ data: { connectionId: conn.id, orderId: order.id, orderNumber: order.number } });
  return true;
}

/** Человек устранил причину, по которой сделка остановилась: пробуем ещё раз. */
export async function retrySale(db: Db, id: string): Promise<void> {
  const sale = (await db.externalSale.findUnique({ where: { id }, select: { externalId: true, orderId: true } })) as {
    externalId: string | null;
    orderId: string;
  } | null;
  if (!sale) return;
  const order = (await db.partShipment.findUnique({ where: { id: sale.orderId }, select: { status: true } })) as { status: string } | null;
  // Заказа уже нет — повторяем отмену, а не резервируем деталь заново.
  const cancel = !order || order.status === "CANCELLED";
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
