"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { duplicateNewPartWhere, newPartSku } from "@/lib/part-sku";
import { slugify } from "@/lib/slug";
import { isReceivingStatus, receiveOrderLine, undoReceiveOrderLine, type ReceiveResult } from "@/lib/suppliers/receive";
import {
  allocateLandedCost,
  isWithinLandedCostBounds,
  validateOrderLines,
  costResultWithinBounds,
  type CustomsMode,
} from "@/lib/suppliers/landed-cost";
import { resolveLandedCost } from "@/lib/suppliers/resolve-landed-cost";
import {
  canDeleteOrder,
  canForceDeleteOrder,
  canFullyEditOrder,
  isOrphanDraftPart,
} from "@/lib/suppliers/order-lifecycle";
import { extractModelCodes, normalizeOem } from "@/lib/part-reference";
import { ensurePartReference, resolveGenerationIds } from "@/lib/part-reference-lookup";

const CUSTOMS_MODES: readonly CustomsMode[] = ["PERCENT_CIF", "CARGO_PER_KG"];

/** A validation failure with a user-facing message, thrown inside the order tx. */
class OrderValidationError extends Error {}

type DbItemType = "PART" | "CUSTOM" | "FEE" | "SERVICE";

interface OrderItemInput {
  // NEW_PART is UI-only: the action creates a draft Part and stores the line as PART.
  type: DbItemType | "NEW_PART";
  partId?: string | null;
  description: string;
  /** For NEW_PART: the new product's catalog article. */
  article?: string;
  quantity: number;
  unitCost: number;
}

interface CreateOrderInput {
  supplierId: string; // User.id where isSupplier=true
  orderNumber?: string;
  orderDate: string;
  items: OrderItemInput[];
  // Landed-cost inputs (structured). The client sends NO ₽ totals and NO auto
  // weight — shipping/customs/total are recomputed server-side, with the auto
  // weight derived from DB Part.weightGrams (see resolveLandedCost).
  manualWeightOverrideGrams?: number | null;
  shippingRateUsdCents?: number | null;
  usdRateKopecks?: number | null;
  customsMode?: CustomsMode;
  customsPercentBps?: number | null;
  cargoRateUsdCents?: number | null;
  /** Deprecated — expected-revenue tracking was removed from the form; kept optional, defaults 0. */
  sellingPrice?: number;
  trackingNumber?: string;
  estimatedArrival?: string;
  notes?: string;
}

interface OrderResult {
  success: boolean;
  orderId?: string;
  error?: string;
}

// Тип транзакции берётся у самого клиента: шов возвращает тот же клиент, но
// его тип выводится обобщённо и до делегатов не раскрывается.
type PrismaTx = Parameters<Parameters<(typeof import("@/lib/db"))["db"]["$transaction"]>[0]>[0];
type TxClient = PrismaTx;

interface ResolvedOrderLine {
  type: DbItemType;
  partId: string | null;
  description: string;
  quantity: number;
  unitCost: number;
  totalCost: number;
  /** Себестоимость с учётом ввоза; проставляется разнесением после расчёта
   *  доставки и таможни. Только у PART-строк: услуги товаром не являются. */
  landedUnitCost?: number;
  landedTotalCost?: number;
}

/** Pre-transaction validation shared by create and full-edit. Returns a
 *  user-facing error or null. */
function validateOrderInput(input: CreateOrderInput): string | null {
  if (!input.supplierId || !input.orderDate || input.items.length === 0) {
    return "Поставщик, дата и позиции обязательны";
  }
  // Validate NEW_PART lines up front (clear messages before touching the DB).
  for (const i of input.items) {
    if (i.type === "NEW_PART" && (!i.article?.trim() || !i.description?.trim())) {
      return "Новый товар: укажите артикул и название";
    }
  }
  // Server-authoritative line validation — a direct action call (bypassing the
  // form) must not persist a negative quantity / out-of-range amount.
  const lineError = validateOrderLines(input.items);
  if (lineError) return lineError;
  // Landed-cost input validation — reject negatives / out-of-range before any write.
  const customsMode: CustomsMode = input.customsMode ?? "PERCENT_CIF";
  if (!CUSTOMS_MODES.includes(customsMode)) return "Некорректный режим таможни";
  if (
    !isWithinLandedCostBounds({
      manualWeightOverrideGrams: input.manualWeightOverrideGrams,
      shippingRateUsdCents: input.shippingRateUsdCents,
      usdRateKopecks: input.usdRateKopecks,
      customsPercentBps: input.customsPercentBps,
      cargoRateUsdCents: input.cargoRateUsdCents,
    })
  ) {
    return "Некорректные параметры доставки/таможни";
  }
  return null;
}

/**
 * Resolve input lines (a NEW_PART line creates a DRAFT catalog Part — hidden in
 * the shop: isActive=false, price=0 — then stores as a PART
 * line) and the server-authoritative landed cost (auto weight derived from DB
 * Part.weightGrams, NOT from the client). Throws OrderValidationError inside
 * the caller's transaction. Shared by create and full-edit.
 */
async function resolveLinesAndCost(
  tx: TxClient,
  input: CreateOrderInput,
): Promise<{ lines: ResolvedOrderLine[]; itemsCost: number; cost: Awaited<ReturnType<typeof resolveLandedCost>> }> {
  const itemsCost = input.items.reduce((sum, i) => sum + i.unitCost * i.quantity, 0);
  const customsMode: CustomsMode = input.customsMode ?? "PERCENT_CIF";

  const lines: ResolvedOrderLine[] = [];
  for (const i of input.items) {
    let type: DbItemType = i.type === "NEW_PART" ? "PART" : i.type;
    let partId = i.partId || null;
    let description = i.description;

    if (i.type === "NEW_PART") {
      const article = i.article!.trim();
      const name = i.description.trim();
      // По article + condition, а не по sku: артикул перестал быть уникальным,
      // а sku у старых строк залит дословно и с нормализованным ключом не
      // совпадает (артикулы с пунктуацией — 15 из 70 позиций каталога).
      if (!normalizeOem(article)) throw new OrderValidationError(`Артикул ${article} должен содержать буквы или цифры`);
      const sku = newPartSku(article);
      // Оба ключа: article — потому что sku у старых строк залит дословно,
      // sku — потому что уникальный индекс стоит на нём (см. parts.ts).
      const existing = (await tx.part.findFirst({ where: duplicateNewPartWhere(article, sku), select: { id: true } })) as { id: string } | null;
      if (existing) throw new OrderValidationError(`Артикул ${article} уже есть в каталоге — выберите его из списка`);
      const slug = slugify(`${article}-${name}`).slice(0, 80);
      // Draft-товар рождается уже связанным с номенклатурой — иначе позиция,
      // заказанная у поставщика, выпадает из справочника до ручной правки.
      const referenceId = await ensurePartReference(tx, {
        article,
        name,
        generationIds: (await resolveGenerationIds(extractModelCodes(name))).ids,
      });
      const part = (await tx.part.create({
        data: { slug, article, sku, name, price: 0, isActive: false, referenceId },
        select: { id: true },
      })) as { id: string };
      type = "PART";
      partId = part.id;
      description = name;
    }

    lines.push({ type, partId, description, quantity: i.quantity, unitCost: i.unitCost, totalCost: i.unitCost * i.quantity });
  }

  const partLines = lines
    .filter((l) => l.type === "PART" && l.partId)
    .map((l) => ({ partId: l.partId as string, quantity: l.quantity }));
  const cost = await resolveLandedCost(tx, {
    partLines,
    itemsCostRub: itemsCost,
    manualWeightOverrideGrams: input.manualWeightOverrideGrams ?? null,
    shippingRateUsdCents: input.shippingRateUsdCents ?? null,
    usdRateKopecks: input.usdRateKopecks ?? null,
    customsMode,
    customsPercentBps: input.customsPercentBps ?? null,
    cargoRateUsdCents: input.cargoRateUsdCents ?? null,
  });
  // Guard the DB-derived weight + computed ₽ totals against the Int4 / weight
  // ceilings (a large catalog weight × quantity can exceed limits even after
  // the per-input bounds check passed).
  if (!costResultWithinBounds(cost)) {
    throw new OrderValidationError("Итоговая стоимость или вес вне допустимых пределов");
  }

  // Разносим доставку и таможню НА ПОЗИЦИИ. Без этого себестоимостью строки
  // остаётся голая цена закупки, а оценка запасов берёт именно её: склад
  // числится дешевле, чем стоил, и наценка выглядит больше, чем есть.
  // Разносим только по PART-строкам: услуги и прочие типы товаром не являются
  // и ввозных затрат не несут.
  const allocatable = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.type === "PART");
  const allocated = allocateLandedCost({
    lines: allocatable.map(({ l, i }) => ({
      key: String(i),
      quantity: l.quantity,
      unitCost: l.unitCost,
      weightGrams: l.partId ? (cost.weightById.get(l.partId) ?? null) : null,
    })),
    shippingCost: cost.shippingCost,
    customsCost: cost.customsCost,
    customsMode,
  });
  for (const a of allocated) {
    const line = lines[Number(a.key)];
    line.landedUnitCost = a.landedUnitCost;
    line.landedTotalCost = a.landedTotalCost;
  }

  return { lines, itemsCost, cost };
}

/** The landed-cost + meta columns shared by create and full-edit. */
function orderDataFields(
  input: CreateOrderInput,
  itemsCost: number,
  cost: Awaited<ReturnType<typeof resolveLandedCost>>,
) {
  return {
    userId: input.supplierId,
    orderNumber: input.orderNumber || null,
    orderDate: new Date(input.orderDate),
    itemsCost,
    shippingCost: cost.shippingCost,
    customsCost: cost.customsCost,
    totalCost: cost.totalCost,
    shippingWeightGrams: cost.shippingWeightGrams,
    manualWeightOverrideGrams: input.manualWeightOverrideGrams ?? null,
    shippingRateUsdCents: input.shippingRateUsdCents ?? null,
    usdRateKopecks: input.usdRateKopecks ?? null,
    customsMode: input.customsMode ?? "PERCENT_CIF",
    customsPercentBps: input.customsPercentBps ?? null,
    cargoRateUsdCents: input.cargoRateUsdCents ?? null,
    trackingNumber: input.trackingNumber || null,
    estimatedArrival: input.estimatedArrival ? new Date(input.estimatedArrival) : null,
    notes: input.notes || null,
  };
}

/**
 * GC catalog drafts created by NEW_PART lines that just lost their last
 * reference (critic m1). Conservative: delete only untouched drafts
 * (isOrphanDraftPart) — accumulation is acceptable, a wrong delete is not.
 * Runs inside the caller's transaction; PartTrim cascades.
 */
async function gcOrphanDraftParts(tx: TxClient, partIds: Array<string | null>): Promise<void> {
  for (const partId of partIds) {
    if (!partId) continue;
    const part = (await tx.part.findUnique({
      where: { id: partId },
      select: { isActive: true, price: true, onHand: true },
    })) as { isActive: boolean; price: number; onHand: number } | null;
    if (!part) continue;
    const [holdCount, otherSupplierLineCount, estimateLineCount, partLineCount, partOrderItemCount] =
      await Promise.all([
        tx.partHold.count({ where: { partId } }),
        tx.supplierOrderItem.count({ where: { partId } }),
        tx.estimateLine.count({ where: { partId } }),
        tx.partLine.count({ where: { partId } }),
        tx.partOrderItem.count({ where: { partId } }),
      ]);
    const orphan = isOrphanDraftPart({
      isActive: part.isActive,
      price: part.price,
      onHand: part.onHand,
      holdCount: holdCount as number,
      otherSupplierLineCount: otherSupplierLineCount as number,
      estimateLineCount: estimateLineCount as number,
      partLineCount: partLineCount as number,
      partOrderItemCount: partOrderItemCount as number,
    });
    if (orphan) await tx.part.delete({ where: { id: partId } });
  }
}

export async function createSupplierOrder(input: CreateOrderInput): Promise<OrderResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);

  const inputError = validateOrderInput(input);
  if (inputError) return { success: false, error: inputError };

  try {
    const orderId = await db.$transaction(async (tx) => {
      const { lines, itemsCost, cost } = await resolveLinesAndCost(tx, input);
      const estimatedProfit = (input.sellingPrice || 0) - cost.totalCost;

      const order = (await tx.supplierOrder.create({
        data: {
          ...orderDataFields(input, itemsCost, cost),
          sellingPrice: input.sellingPrice || 0,
          estimatedProfit,
          items: { create: lines },
        },
        select: { id: true },
      })) as { id: string };
      return order.id;
    });

    return { success: true, orderId };
  } catch (err) {
    if (err instanceof OrderValidationError) return { success: false, error: err.message };
    if (err && typeof err === "object" && (err as { code?: string }).code === "P2002") {
      return { success: false, error: "Товар с таким артикулом или slug уже существует" };
    }
    console.error("Supplier order error:", err);
    return { success: false, error: "Произошла ошибка. Попробуйте позже." };
  }
}

/**
 * Full edit of a DRAFT order: wholesale line replace + complete server-side
 * landed-cost recompute, one transaction. Guards: DRAFT-only AND zero receipts
 * on every line (belt-and-suspenders — a DRAFT cannot be received since the
 * Story-2 OPEN guard, but a legacy row might carry receipts). Draft catalog
 * parts orphaned by removed NEW_PART lines are garbage-collected.
 */
export async function updateSupplierOrder(orderId: string, input: CreateOrderInput): Promise<OrderResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);

  const inputError = validateOrderInput(input);
  if (inputError) return { success: false, error: inputError };

  try {
    await db.$transaction(async (tx) => {
      const order = (await tx.supplierOrder.findUnique({
        where: { id: orderId },
        select: {
          status: true,
          sellingPrice: true,
          items: { select: { partId: true, receivedQuantity: true } },
        },
      })) as {
        status: string;
        sellingPrice: number;
        items: Array<{ partId: string | null; receivedQuantity: number }>;
      } | null;
      if (!order) throw new OrderValidationError("Заказ не найден");
      if (!canFullyEditOrder(order.status)) throw new OrderValidationError("Редактировать можно только черновик");
      if (!order.items.every((i) => i.receivedQuantity === 0)) {
        throw new OrderValidationError("По заказу уже были приёмки — редактирование строк недоступно");
      }

      const removedPartIds = order.items.map((i) => i.partId);
      await tx.supplierOrderItem.deleteMany({ where: { orderId } });

      const { lines, itemsCost, cost } = await resolveLinesAndCost(tx, input);
      await tx.supplierOrder.update({
        where: { id: orderId },
        data: {
          ...orderDataFields(input, itemsCost, cost),
          estimatedProfit: (order.sellingPrice || 0) - cost.totalCost,
          items: { create: lines },
        },
      });

      const keptIds = new Set(lines.map((l) => l.partId).filter(Boolean));
      await gcOrphanDraftParts(tx, removedPartIds.filter((id) => !keptIds.has(id)));
    });

    return { success: true, orderId };
  } catch (err) {
    if (err instanceof OrderValidationError) return { success: false, error: err.message };
    if (err && typeof err === "object" && (err as { code?: string }).code === "P2002") {
      return { success: false, error: "Товар с таким артикулом или slug уже существует" };
    }
    console.error("Supplier order update error:", err);
    return { success: false, error: "Произошла ошибка. Попробуйте позже." };
  }
}

/**
 * Meta-only edit (orderNumber / tracking / ETA / notes) — allowed while the
 * order is alive (everything except COMPLETED/CANCELLED). Never touches lines,
 * costs or status.
 */
export async function updateSupplierOrderMeta(
  orderId: string,
  meta: { orderNumber?: string; trackingNumber?: string; estimatedArrival?: string; notes?: string }
): Promise<OrderResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);
  try {
    // Atomic guard: the status condition lives in the WHERE (canEditOrderMeta's
    // predicate inlined), so a concurrent transition to a terminal status can't
    // slip between a read and a write (review LOW: TOCTOU).
    const res = (await db.supplierOrder.updateMany({
      where: { id: orderId, status: { notIn: ["COMPLETED", "CANCELLED"] } },
      data: {
        orderNumber: meta.orderNumber?.trim() || null,
        trackingNumber: meta.trackingNumber?.trim() || null,
        estimatedArrival: meta.estimatedArrival ? new Date(meta.estimatedArrival) : null,
        notes: meta.notes?.trim() || null,
      },
    })) as { count: number };
    if (res.count === 0) return { success: false, error: "Заказ не найден или закрыт для изменений" };
    return { success: true, orderId };
  } catch (err) {
    console.error("Supplier order meta update error:", err);
    return { success: false, error: "Произошла ошибка. Попробуйте позже." };
  }
}

/**
 * Delete a DRAFT order (confirm-gated in the UI). Guards: DRAFT-only + zero
 * receipts on every line. Lines cascade; orphaned NEW_PART drafts are GC'd.
 */
export async function deleteSupplierOrder(orderId: string): Promise<OrderResult> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const session = await requireRole(["ADMIN", "MANAGER"]);
  try {
    await db.$transaction(async (tx) => {
      const order = (await tx.supplierOrder.findUnique({
        where: { id: orderId },
        select: { status: true, items: { select: { partId: true, receivedQuantity: true } } },
      })) as { status: string; items: Array<{ partId: string | null; receivedQuantity: number }> } | null;
      if (!order) throw new OrderValidationError("Заказ не найден");
      if (!canDeleteOrder(order.status, order.items)) {
        // По заказу принимали: это учётный документ, объясняющий происхождение
        // товара на складе. Удалять такой может только ADMIN — см.
        // canForceDeleteOrder.
        if (!canForceDeleteOrder(session.permissionRole)) {
          throw new OrderValidationError(
            "По заказу были приёмки — удалить его может только администратор",
          );
        }
      }
      const partIds = order.items.map((i) => i.partId);
      await tx.supplierOrder.delete({ where: { id: orderId } });
      await gcOrphanDraftParts(tx, partIds);
    });
    return { success: true };
  } catch (err) {
    if (err instanceof OrderValidationError) return { success: false, error: err.message };
    console.error("Supplier order delete error:", err);
    return { success: false, error: "Произошла ошибка. Попробуйте позже." };
  }
}

export async function updateSupplierOrderStatus(
  orderId: string,
  newStatus: string
): Promise<void> {
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);

  // RECEIVED / PARTIALLY_RECEIVED are owned exclusively by receiving (receiveLine):
  // they are set automatically as lines are received and must NOT be settable by
  // hand.
  if (isReceivingStatus(newStatus)) return;

  await db.supplierOrder.update({
    where: { id: orderId },
    data: {
      status: newStatus as
        | "DRAFT"
        | "ORDERED"
        | "IN_TRANSIT"
        | "CUSTOMS"
        | "COMPLETED"
        | "CANCELLED",
    },
  });
}

/** «Пришло qty штук» по строке заказа. Что при этом с остатком — lib/suppliers/receive.ts. */
export async function receiveLine(
  orderId: string,
  lineId: string,
  qty: number,
  expectedReceived: number,
): Promise<ReceiveResult> {
  return changeReceived(receiveOrderLine, { orderId, lineId, qty, expectedReceived });
}

/** Отменить ошибочную отметку о приёмке. */
export async function undoReceiveLine(
  orderId: string,
  lineId: string,
  qty: number,
  expectedReceived: number,
): Promise<ReceiveResult> {
  return changeReceived(undoReceiveOrderLine, { orderId, lineId, qty, expectedReceived });
}

async function changeReceived(
  apply: typeof receiveOrderLine,
  input: Parameters<typeof receiveOrderLine>[1],
): Promise<ReceiveResult> {
  await requireRole(["ADMIN", "MANAGER"]);
  if (!Number.isInteger(input.qty) || input.qty <= 0) return { error: "Количество должно быть положительным" };
  if (!Number.isInteger(input.expectedReceived) || input.expectedReceived < 0) return { error: "Некорректное состояние позиции" };
  // Через шов изоляции: арендатор проставляется в данные и в условие.
  const db = await tenantDb();
  const result = await db.$transaction((tx) => apply(tx, input));
  // Свежая страница приходит вместе с ответом — без второго запроса с клиента.
  revalidatePath(`/admin/suppliers/orders/${input.orderId}`);
  return result;
}
