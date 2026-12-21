/**
 * Брони заказов сайта на товары, остатком которых владеет Bazon.
 *
 * Сайт в Bazon не пишет (решение владельца 2026-12-21): заказ с сайта менеджер
 * оформляет в Bazon руками. Списывать остаток у себя при заказе нельзя —
 * следующий проход синхронизации вернул бы его к значению Bazon, и деталь
 * купил бы второй покупатель; а когда продажу внесут в Bazon, остаток
 * уменьшился бы второй раз.
 *
 * Поэтому заказ на такой товар не списывает, а БРОНИРУЕТ (RESERVATION:
 * растёт `reserved`, `quantity` не трогается). Синхронизация меняет только
 * `quantity`, так что бронь переживает любые проходы. Снимается бронь, когда
 * менеджер переводит заказ в «Отправлен», «Выполнен» или «Отменён» — к этому
 * моменту продажа уже внесена в Bazon (или заказ отменён).
 *
 * Окно, пока продажа уже в Bazon, а бронь ещё не снята, учитывает деталь
 * дважды — витрина показывает меньше, чем есть. Это безопасная сторона:
 * перепродажи нет.
 */

import { recordMovement, type DbClientPort } from "@/lib/wms/public";
import { TENANT_KEY } from "@/lib/wms-host";

export const HOLD_SOURCE_TYPE = "PartShipmentHold";

/** Ответ на попытку изменить у нас то, чем владеет Bazon. */
export const EXTERNAL_STOCK_MESSAGE =
  "Цена, остаток и показ на витрине этого товара ведутся в Bazon — измените их там, сайт подтянет изменения за несколько минут";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

/** Товары из списка, остатком которых владеет внешняя система. */
export async function externallyManagedPartIds(client: Db, partIds: readonly string[]): Promise<Set<string>> {
  if (!partIds.length) return new Set();
  const rows = (await client.externalLink.findMany({
    where: { entityType: "PART", localId: { in: [...partIds] } },
    select: { localId: true },
  })) as Array<{ localId: string }>;
  return new Set(rows.map((r) => r.localId));
}

export async function isExternallyManaged(client: Db, partId: string): Promise<boolean> {
  return (await externallyManagedPartIds(client, [partId])).has(partId);
}

function holdSourceId(orderId: string, partId: string): string {
  return `${orderId}:${partId}`;
}

/** Забронировать товар под заказ. Повтор с тем же заказом и товаром — no-op. */
export async function holdForOrder(
  tx: Db,
  input: { orderId: string; partId: string; qty: number; warehouseId: string; actorId?: string },
): Promise<void> {
  await recordMovement(tx as DbClientPort, {
    item: { itemId: input.partId, warehouseId: input.warehouseId },
    reason: "RESERVATION",
    qty: input.qty,
    source: { type: HOLD_SOURCE_TYPE, id: holdSourceId(input.orderId, input.partId) },
    actorId: input.actorId,
    note: "Бронь заказа с сайта до оформления в Bazon",
    tenantKey: TENANT_KEY,
  });
}

/**
 * Снять все брони заказа. Идемпотентно: RELEASE с тем же источником второй раз
 * не применится (уникальный индекс журнала), повторная смена статуса безопасна.
 * Возвращает число снятых броней.
 */
export async function releaseOrderHolds(tx: Db, input: { orderId: string; actorId?: string }): Promise<number> {
  const rows = (await tx.stockMovement.findMany({
    where: {
      tenantKey: TENANT_KEY,
      sourceType: HOLD_SOURCE_TYPE,
      reason: { in: ["RESERVATION", "RELEASE"] },
      sourceId: { startsWith: `${input.orderId}:` },
    },
    select: { sourceId: true, reason: true, reservedDelta: true, warehouseId: true, item: { select: { partId: true } } },
  })) as Array<{ sourceId: string; reason: string; reservedDelta: number; warehouseId: string; item: { partId: string } }>;
  // Уже снятые пропускаем ДО записи: повторная вставка упала бы на уникальном
  // индексе журнала, а ошибка внутри транзакции Postgres обрывает её целиком.
  const done = new Set(rows.filter((r) => r.reason === "RELEASE").map((r) => `${r.warehouseId}|${r.sourceId}`));
  let released = 0;
  for (const h of rows) {
    if (h.reason !== "RESERVATION" || h.reservedDelta <= 0) continue;
    if (done.has(`${h.warehouseId}|${h.sourceId}`)) continue;
    const r = await recordMovement(tx as DbClientPort, {
      item: { itemId: h.item.partId, warehouseId: h.warehouseId },
      reason: "RELEASE",
      qty: h.reservedDelta,
      source: { type: HOLD_SOURCE_TYPE, id: h.sourceId },
      actorId: input.actorId,
      note: "Снятие брони заказа с сайта",
      tenantKey: TENANT_KEY,
    });
    if (r.applied) released += 1;
  }
  return released;
}
