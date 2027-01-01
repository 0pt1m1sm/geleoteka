/**
 * Приёмка заказа поставщику: сколько пришло и что стало со статусом заказа.
 *
 * Остаток на сайте меняется только у товаров, которые ведём мы. Товар из Bazon
 * приходуют в Bazon — здесь отмечаем, что он приехал, а штуки придут
 * синхронизацией. Отказать в отметке нельзя: заказ завис бы «в пути» навсегда.
 */

import { isExternallyManaged, lockAvailable, lockOnHand, lockStockOwner, setOnHand } from "@/lib/stock/holds";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

export type SupplierOrderStatus =
  | "DRAFT"
  | "ORDERED"
  | "IN_TRANSIT"
  | "CUSTOMS"
  | "PARTIALLY_RECEIVED"
  | "RECEIVED"
  | "COMPLETED"
  | "CANCELLED";

/** Заказ размещён и ещё не закрыт — по нему можно принимать. */
const OPEN_STATUSES: readonly string[] = ["ORDERED", "IN_TRANSIT", "CUSTOMS", "PARTIALLY_RECEIVED"];

export interface ReceiveResult {
  error: string | null;
  /** Страница показывала устаревшее «принято» — ничего не применено. */
  stale?: boolean;
  received?: number;
  /** Товар ведёт Bazon: остаток появится оттуда. */
  stockInBazon?: boolean;
}

export interface ReceiveInput {
  orderId: string;
  lineId: string;
  qty: number;
  /** Сколько «принято» видел человек: защита от двойного нажатия и гонок. */
  expectedReceived: number;
}

/** Эти два статуса ставит только приёмка, руками их выбрать нельзя. */
export function isReceivingStatus(status: string): boolean {
  return status === "PARTIALLY_RECEIVED" || status === "RECEIVED";
}

/** Статус заказа по его строкам. Ручные конечные статусы не трогает. */
export function computeReceivingStatus(
  lines: Array<{ quantity: number; receivedQuantity: number }>,
  current: SupplierOrderStatus,
): SupplierOrderStatus {
  if (current === "COMPLETED" || current === "CANCELLED" || lines.length === 0) return current;
  if (lines.every((l) => l.receivedQuantity >= l.quantity)) return "RECEIVED";
  if (lines.some((l) => l.receivedQuantity > 0)) return "PARTIALLY_RECEIVED";
  // Всё отменили: какой статус был до приёмки, уже не узнать.
  return isReceivingStatus(current) ? "ORDERED" : current;
}

interface LoadedLine {
  partId: string;
  status: SupplierOrderStatus;
}

async function loadLine(tx: Db, input: ReceiveInput): Promise<LoadedLine | { error: string }> {
  const line = (await tx.supplierOrderItem.findUnique({
    where: { id: input.lineId },
    select: { orderId: true, partId: true, type: true, order: { select: { status: true } } },
  })) as { orderId: string; partId: string | null; type: string; order: { status: SupplierOrderStatus } } | null;
  if (!line || line.orderId !== input.orderId) return { error: "Позиция не найдена" };
  if (line.type !== "PART" || !line.partId) return { error: "Принимаются только запчасти" };
  return { partId: line.partId, status: line.order.status };
}

/** Сдвинуть «принято», только если его никто не успел изменить. */
async function moveReceived(tx: Db, input: ReceiveInput, delta: number): Promise<boolean> {
  const res = (await tx.supplierOrderItem.updateMany({
    where: { id: input.lineId, orderId: input.orderId, receivedQuantity: input.expectedReceived },
    data: { receivedQuantity: input.expectedReceived + delta },
  })) as { count: number };
  return res.count > 0;
}

async function refreshStatus(tx: Db, orderId: string, current: SupplierOrderStatus): Promise<void> {
  const lines = (await tx.supplierOrderItem.findMany({
    where: { orderId, type: "PART" },
    select: { quantity: true, receivedQuantity: true },
  })) as Array<{ quantity: number; receivedQuantity: number }>;
  const next = computeReceivingStatus(lines, current);
  if (next === current) return;
  await tx.supplierOrder.update({
    where: { id: orderId },
    data: { status: next, receivedAt: next === "RECEIVED" ? new Date() : null },
  });
}

const STALE: ReceiveResult = { error: "Позиция изменилась — обновите страницу", stale: true };

/** Отметить, что по строке пришло `qty`. Передавать транзакцию. */
export async function receiveOrderLine(tx: Db, input: ReceiveInput): Promise<ReceiveResult> {
  const line = await loadLine(tx, input);
  if ("error" in line) return { error: line.error };
  if (!OPEN_STATUSES.includes(line.status)) return { error: "Заказ недоступен для приёмки" };

  await lockStockOwner(tx);
  const stockInBazon = await isExternallyManaged(tx, line.partId);
  if (!(await moveReceived(tx, input, input.qty))) return STALE;
  if (!stockInBazon) await setOnHand(tx, line.partId, (await lockOnHand(tx, line.partId)) + input.qty);
  await refreshStatus(tx, input.orderId, line.status);
  return { error: null, received: input.expectedReceived + input.qty, stockInBazon };
}

/** Отменить ошибочную отметку. Завершённые и отменённые заказы закрыты. */
export async function undoReceiveOrderLine(tx: Db, input: ReceiveInput): Promise<ReceiveResult> {
  const line = await loadLine(tx, input);
  if ("error" in line) return { error: line.error };
  if (line.status === "COMPLETED" || line.status === "CANCELLED") return { error: "Заказ закрыт для изменений" };
  if (input.qty > input.expectedReceived) return { error: "Нельзя отменить больше, чем принято" };

  await lockStockOwner(tx);
  const stockInBazon = await isExternallyManaged(tx, line.partId);
  if (!stockInBazon && (await lockAvailable(tx, line.partId)) < input.qty) {
    return { error: "Нельзя отменить приёмку: деталь уже отдана или забронирована" };
  }
  if (!(await moveReceived(tx, input, -input.qty))) return STALE;
  if (!stockInBazon) await setOnHand(tx, line.partId, (await lockOnHand(tx, line.partId)) - input.qty);
  await refreshStatus(tx, input.orderId, line.status);
  return { error: null, received: input.expectedReceived - input.qty, stockInBazon };
}
