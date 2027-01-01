"use server";

import { tenantDb } from "@/lib/tenant/scoped-db";
import { requireRole } from "@/lib/auth";
import { dispatchOrder, releaseOrder } from "@/lib/stock/holds";

const DISPATCHED = new Set(["SHIPPED", "COMPLETED"]);
const PART_ORDER_STATUSES: ReadonlyArray<string> = ["PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED"];

export async function updatePartOrderStatus(
  orderId: string,
  newStatus: string
): Promise<void> {
  if (!PART_ORDER_STATUSES.includes(newStatus)) {
    throw new Error(`Недопустимый статус заказа: ${newStatus}`);
  }

  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const session = await requireRole(["ADMIN", "MANAGER"]);

  // Детали уходят, когда заказ впервые отправлен: до этого они только
  // забронированы (lib/stock/holds.ts).
  const prior = (await db.partShipment.findUnique({
    where: { id: orderId },
    select: { status: true, dealId: true, userId: true },
  })) as { status: string; dealId: string; userId: string | null } | null;
  // CANCELLED is excluded as a source status: a cancelled order that is later
  // re-marked SHIPPED must NOT auto-consume stock (it was intentionally voided).
  // Consumption belongs to the normal PROCESSING → dispatched flow only.
  const enteringDispatched =
    DISPATCHED.has(newStatus) &&
    prior !== null &&
    !DISPATCHED.has(prior.status) &&
    prior.status !== "CANCELLED";

  await db.$transaction(async (tx) => {
    // Каждая бронь отдаётся один раз, повтор безопасен.
    if (enteringDispatched && prior) {
      await dispatchOrder(tx, { orderId, dealId: prior.dealId, actorId: session.id });
    }
    if (prior && newStatus === "CANCELLED") {
      await releaseOrder(tx, orderId);
    }
    await tx.partShipment.update({
      where: { id: orderId },
      data: {
        status: newStatus as "PROCESSING" | "SHIPPED" | "COMPLETED" | "CANCELLED",
      },
    });
  });

  // Notify customer if order has an associated user
  if (prior && prior.userId) {
    const statusLabels: Record<string, string> = {
      PROCESSING: "В обработке",
      SHIPPED: "Отправлен",
      COMPLETED: "Завершён",
      CANCELLED: "Отменён",
    };

    await db.notification.create({
      data: {
        userId: prior.userId,
        type: "STATUS_CHANGE",
        message: `Статус вашего заказа запчастей изменён: ${statusLabels[newStatus] ?? newStatus}`,
        metadata: { orderId: orderId },
      },
    });
  }
}
