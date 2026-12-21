"use server";

import { tenantDb } from "@/lib/tenant/scoped-db";
import { requireRole } from "@/lib/auth";
import { consumeApprovedEstimateParts } from "@/lib/fulfillment/consume-parts";
import { isFullyPacked } from "@/lib/warehouse/pack";
import { actorId } from "@/lib/wms-host";
import { releaseOrderHolds } from "@/lib/integrations/bazon/holds";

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

  // Consume parts when a shipment first enters a dispatched state. Retail orders
  // (DRAFT estimate) consumed at sale time → no APPROVED estimate → safe no-op.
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

  // Skip re-consuming on dispatch ONLY when the order is FULLY fulfilled already
  // — retail sales consume at create time (source orderId:partId), and Phase 4b
  // packing consumes each picked CRM line (source orderId:estimateLineId). A
  // coarse "any CONSUMPTION movement exists" guard would wrongly skip the dispatch
  // top-up for a PARTIALLY-packed CRM order, leaving its remaining lines
  // un-consumed while marking it shipped. isFullyPacked is line-precise (unified:
  // retail by partId, CRM by estimate-line id), so a partially-packed order still
  // tops up its remaining APPROVED-estimate lines here. Each already-consumed line
  // is an idempotent per-line no-op (consumeStock → recordMovement's
  // (tenant, source, reason) unique index), which is the real correctness backstop.
  const fullyConsumed = enteringDispatched && (await isFullyPacked(db, orderId));

  await db.$transaction(async (tx) => {
    await tx.partShipment.update({
      where: { id: orderId },
      data: {
        status: newStatus as "PROCESSING" | "SHIPPED" | "COMPLETED" | "CANCELLED",
      },
    });
    // Брони заказа на товары Bazon снимаются, когда заказ закрыт: отправлен,
    // выполнен (продажа уже внесена в Bazon) или отменён. Повтор безопасен.
    if (prior && (DISPATCHED.has(newStatus) || newStatus === "CANCELLED")) {
      await releaseOrderHolds(tx, { orderId, actorId: actorId(session) });
    }
    if (enteringDispatched && !fullyConsumed && prior) {
      await consumeApprovedEstimateParts(tx, {
        dealId: prior.dealId,
        sourceType: "PartShipment",
        sourceId: orderId,
        actorId: actorId(session),
      });
    }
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
