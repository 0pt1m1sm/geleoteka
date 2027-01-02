"use server";

import { revalidatePath } from "next/cache";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { requireRole } from "@/lib/auth";
import { requirePermission } from "@/lib/authz";
import { retrySale } from "@/lib/integrations/bazon/sale-queue";
import { PART_ORDER_STATUSES, changeOrderStatus, type PartOrderStatus } from "@/lib/orders/order-status";

export async function updatePartOrderStatus(orderId: string, newStatus: string): Promise<void> {
  if (!(PART_ORDER_STATUSES as readonly string[]).includes(newStatus)) {
    throw new Error(`Недопустимый статус заказа: ${newStatus}`);
  }
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const session = await requireRole(["ADMIN", "MANAGER"]);
  await db.$transaction((tx) => changeOrderStatus(tx, { orderId, to: newStatus as PartOrderStatus, actorId: session.id }));
}

/** «Попробовать ещё раз» у сделки, которой нужен человек. */
export async function retryBazonSale(formData: FormData): Promise<void> {
  await requirePermission("parts.manage");
  await retrySale(await tenantDb(), String(formData.get("saleId") ?? ""));
  revalidatePath("/admin", "layout");
}
