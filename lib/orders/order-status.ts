/**
 * Смена статуса заказа запчастей. Одна на всех: её зовут и менеджер в админке,
 * и сделка, которую выдали или отменили в Bazon.
 */

import { dispatchOrder, lockOrders, lockStockOwner, releaseOrder } from "@/lib/stock/holds";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

export const PART_ORDER_STATUSES = ["PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED"] as const;
export type PartOrderStatus = (typeof PART_ORDER_STATUSES)[number];

const DISPATCHED: ReadonlySet<string> = new Set(["SHIPPED", "COMPLETED"]);

const LABELS: Record<PartOrderStatus, string> = {
  PROCESSING: "В обработке",
  SHIPPED: "Отправлен",
  COMPLETED: "Завершён",
  CANCELLED: "Отменён",
};

export async function changeOrderStatus(
  tx: Db,
  input: { orderId: string; to: PartOrderStatus; actorId?: string },
): Promise<void> {
  const { orderId, to } = input;
  // Статус читаем под замком: менеджер и сделка Bazon могут менять его разом.
  await lockStockOwner(tx);
  await lockOrders(tx, { orderId });
  const prior = (await tx.partShipment.findUnique({
    where: { id: orderId },
    select: { status: true, dealId: true, userId: true },
  })) as { status: string; dealId: string; userId: string | null } | null;

  // Детали уходят, когда заказ впервые отправлен: до этого они только
  // забронированы (lib/stock/holds.ts). Из «Отменён» — не уходят: отмена была
  // намеренной, и брони по ней уже сняты.
  if (prior && DISPATCHED.has(to) && !DISPATCHED.has(prior.status) && prior.status !== "CANCELLED") {
    // Каждая бронь отдаётся один раз, повтор безопасен.
    await dispatchOrder(tx, { orderId, dealId: prior.dealId, actorId: input.actorId });
  }
  if (prior && to === "CANCELLED") await releaseOrder(tx, { orderId, dealId: prior.dealId });

  await tx.partShipment.update({ where: { id: orderId }, data: { status: to } });
  if (prior?.userId) {
    await tx.notification.create({
      data: {
        userId: prior.userId,
        type: "STATUS_CHANGE",
        message: `Статус вашего заказа запчастей изменён: ${LABELS[to]}`,
        metadata: { orderId },
      },
    });
  }
}
