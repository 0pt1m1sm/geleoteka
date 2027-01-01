/**
 * Сколько штук можно обещать: есть минус уже обещано.
 *
 * Чистый модуль без базы — его берут и страницы, и клиентские компоненты.
 * Пишет в остаток и брони только lib/stock/holds.ts.
 */

/** Обещание ещё держит деталь: она на месте либо отдана, но не списана в Bazon. */
export const OPEN_HOLD_STATUSES = ["HELD", "AWAITING_WRITE_OFF"] as const;

/** Что выбрать у товара, чтобы посчитать доступное. */
export const STOCK_SELECT = {
  onHand: true,
  holds: { where: { status: { in: [...OPEN_HOLD_STATUSES] } }, select: { qty: true } },
};

export interface StockFields {
  onHand: number;
  holds: Array<{ qty: number }>;
}

export function reservedStock(part: StockFields): number {
  return part.holds.reduce((sum, h) => sum + h.qty, 0);
}

export function availableStock(part: StockFields): number {
  return Math.max(0, part.onHand - reservedStock(part));
}
