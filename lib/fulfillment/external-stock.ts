/**
 * Товары, чьим остатком владеет внешняя учётная система (сейчас — Bazon).
 *
 * Модуль — единственная граница между складом платформы и интеграцией. Склад
 * спрашивает здесь «чей это остаток?» и больше ничего о Bazon не знает; когда
 * интеграции нет или она выключена, ответ всегда «наш», и всё работает как без
 * неё.
 *
 * ## Кто владелец
 *
 * Решает РЕЖИМ подключения, а не наличие связи: связь с внешней записью
 * хранится и после отключения (чтобы повторное подключение не завело дубли),
 * и по ней одной склад остался бы заблокирован навсегда.
 *
 * ## Как расходуется чужой остаток
 *
 * Сайт во внешнюю систему не пишет: продажу или списание там проводит человек.
 * Списать у себя нельзя — ближайшая синхронизация вернула бы остаток, и уже
 * отданную деталь купил бы другой. Поэтому:
 *
 *   заказ сайта / строка сметы  → бронь (`reserved`), наличие не трогаем;
 *   заказ отправлен / наряд закрыт → бронь становится «ждёт списания»;
 *   внешний остаток уменьшился   → «ждёт списания» погашено.
 *
 * Снимать бронь прямо при закрытии нельзя: если в Bazon деталь ещё не
 * списали, она в ту же секунду вернулась бы в продажу.
 *
 * Все состояния живут в журнале склада (StockMovement), отдельной таблицы нет:
 * ожидание — это RESERVATION с источником ExternalWriteOff, погашение —
 * RELEASE либо CONSUMPTION с тем же источником.
 *
 * ## Отказ от внешней системы
 *
 * `takeOverStock` при смене владельца на нас превращает «ждёт списания» в
 * обычное списание: детали уже отданы, а снаружи их теперь никто не спишет.
 * Брони незакрытых заказов остаются и закрываются обычным расходом нашего
 * склада (`dispatchOrderHolds`, `consumeApprovedEstimateParts`).
 */

import { consumeStock, recordMovement, type DbClientPort } from "@/lib/wms/public";
import { syncSoldOutUsedPart, type SoldOutClient } from "@/lib/parts/sold-out";
import { TENANT_KEY } from "@/lib/wms-host";

export const HOLD_SOURCE_TYPE = "PartShipmentHold";
export const WRITE_OFF_SOURCE_TYPE = "ExternalWriteOff";

/**
 * Режимы, в которых остаток ведёт внешняя система. PAUSED — тоже: пауза
 * временная, и после неё остаток снова приведут к внешнему. В SHADOW
 * синхронизация ничего не применяет, значит, складом распоряжаемся мы.
 */
const OWNING_MODES = ["READ_APPLY", "PAUSED"] as const;

export function modeOwnsStock(mode: string): boolean {
  return (OWNING_MODES as readonly string[]).includes(mode);
}

/** Ответ на попытку изменить у нас то, чем владеет внешняя система. */
export const EXTERNAL_STOCK_MESSAGE =
  "Цена, остаток и показ на витрине этого товара ведутся в Bazon — измените их там, сайт подтянет изменения за несколько минут";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

/** Товары из списка, остатком которых сейчас владеет внешняя система. */
export async function externallyManagedPartIds(client: Db, partIds: readonly string[]): Promise<Set<string>> {
  if (!partIds.length) return new Set();
  const rows = (await client.externalLink.findMany({
    where: {
      entityType: "PART",
      localId: { in: [...new Set(partIds)] },
      connection: { mode: { in: [...OWNING_MODES] } },
    },
    select: { localId: true },
  })) as Array<{ localId: string }>;
  return new Set(rows.map((r) => r.localId));
}

export async function isExternallyManaged(client: Db, partId: string): Promise<boolean> {
  return (await externallyManagedPartIds(client, [partId])).has(partId);
}

/**
 * Удержать владельца остатка до конца транзакции. Смена режима берёт ту же
 * строку на запись, поэтому расход и передача склада не пересекаются: бронь не
 * запишется по старым правилам после того, как склад уже перешёл.
 *
 * Зовётся ДО замков StockItem — порядок замков везде один, иначе deadlock.
 */
export async function lockStockOwner(tx: Db): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "IntegrationConnection" ORDER BY id FOR SHARE`;
}

async function lockedQuantity(tx: Db, partId: string, warehouseId: string): Promise<number> {
  const rows = (await tx.$queryRaw`
    SELECT quantity FROM "StockItem"
    WHERE "partId" = ${partId} AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `) as Array<{ quantity: number }>;
  return rows[0]?.quantity ?? 0;
}

interface OpenEntry {
  sourceId: string;
  partId: string;
  warehouseId: string;
  qty: number;
  createdAt: Date;
}

/**
 * Незакрытые удержания данного вида. Закрывает RELEASE с тем же источником,
 * а также CONSUMPTION: списание само уменьшает `reserved`. У брони заказа
 * списание пишется с источником продажи (`PartShipment`, тот же id).
 */
async function openEntries(tx: Db, sourceType: string, where: Record<string, unknown>): Promise<OpenEntry[]> {
  const holds = (await tx.stockMovement.findMany({
    where: { tenantKey: TENANT_KEY, sourceType, reason: "RESERVATION", ...where },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { sourceId: true, reservedDelta: true, warehouseId: true, createdAt: true, item: { select: { partId: true } } },
  })) as Array<{ sourceId: string; reservedDelta: number; warehouseId: string; createdAt: Date; item: { partId: string } }>;
  if (!holds.length) return [];
  const closed = (await tx.stockMovement.findMany({
    where: {
      tenantKey: TENANT_KEY,
      sourceId: { in: holds.map((h) => h.sourceId) },
      OR: [
        { sourceType, reason: { in: ["RELEASE", "CONSUMPTION"] } },
        ...(sourceType === HOLD_SOURCE_TYPE ? [{ sourceType: "PartShipment", reason: "CONSUMPTION" }] : []),
      ],
    },
    select: { sourceId: true },
  })) as Array<{ sourceId: string }>;
  const done = new Set(closed.map((c) => c.sourceId));
  return holds
    .filter((h) => h.reservedDelta > 0 && !done.has(h.sourceId))
    .map((h) => ({ sourceId: h.sourceId, partId: h.item.partId, warehouseId: h.warehouseId, qty: h.reservedDelta, createdAt: h.createdAt }));
}

async function release(tx: Db, sourceType: string, e: OpenEntry, note: string, actorId?: string): Promise<void> {
  await recordMovement(tx as DbClientPort, {
    item: { itemId: e.partId, warehouseId: e.warehouseId },
    reason: "RELEASE",
    qty: e.qty,
    source: { type: sourceType, id: e.sourceId },
    actorId,
    note,
    tenantKey: TENANT_KEY,
  });
}

/**
 * Списать у нас то, что было удержано. Если наличия уже не хватает, значит,
 * внешняя система успела его уменьшить сама — тогда только снимаем бронь.
 */
async function consumeOrRelease(
  tx: Db,
  holdType: string,
  consumeType: string,
  e: OpenEntry,
  note: string,
  actorId?: string,
): Promise<"consumed" | "released"> {
  if ((await lockedQuantity(tx, e.partId, e.warehouseId)) < e.qty) {
    await release(tx, holdType, e, note, actorId);
    return "released";
  }
  await consumeStock(tx as DbClientPort, {
    item: { itemId: e.partId, warehouseId: e.warehouseId },
    qty: e.qty,
    source: { type: consumeType, id: e.sourceId },
    actorId,
    note,
    tenantKey: TENANT_KEY,
  });
  await syncSoldOutUsedPart(tx as unknown as SoldOutClient, e.partId);
  return "consumed";
}

// ── Брони заказов сайта ──────────────────────────────────────────────────────

/** Забронировать товар под заказ. */
export async function holdForOrder(
  tx: Db,
  input: { orderId: string; partId: string; qty: number; warehouseId: string; actorId?: string },
): Promise<void> {
  await recordMovement(tx as DbClientPort, {
    item: { itemId: input.partId, warehouseId: input.warehouseId },
    reason: "RESERVATION",
    qty: input.qty,
    source: { type: HOLD_SOURCE_TYPE, id: `${input.orderId}:${input.partId}` },
    actorId: input.actorId,
    note: "Бронь заказа с сайта до оформления в Bazon",
    tenantKey: TENANT_KEY,
  });
}

/** Заказ отменён: деталь никуда не ушла, снимаем и брони, и ожидания списания. */
export async function releaseOrderHolds(tx: Db, input: { orderId: string; actorId?: string }): Promise<number> {
  const holds = await openEntries(tx, HOLD_SOURCE_TYPE, { sourceId: { startsWith: `${input.orderId}:` } });
  for (const h of holds) await release(tx, HOLD_SOURCE_TYPE, h, "Снятие брони: заказ отменён", input.actorId);
  const pending = await openEntries(tx, WRITE_OFF_SOURCE_TYPE, { sourceId: { startsWith: `PartShipment:${input.orderId}:` } });
  for (const p of pending) await release(tx, WRITE_OFF_SOURCE_TYPE, p, "Списание не нужно: заказ отменён", input.actorId);
  return holds.length + pending.length;
}

/**
 * Заказ отправлен или выполнен: детали уходят со склада. Чужой остаток ждёт
 * списания во внешней системе; если за время заказа склад перешёл к нам —
 * списываем у себя, как обычную розничную продажу.
 */
export async function dispatchOrderHolds(tx: Db, input: { orderId: string; actorId?: string }): Promise<void> {
  const holds = await openEntries(tx, HOLD_SOURCE_TYPE, { sourceId: { startsWith: `${input.orderId}:` } });
  if (!holds.length) return;
  const external = await externallyManagedPartIds(tx, holds.map((h) => h.partId));
  for (const h of holds) {
    if (external.has(h.partId)) {
      await openWriteOff(tx, {
        partId: h.partId,
        qty: h.qty,
        warehouseId: h.warehouseId,
        sourceType: "PartShipment",
        sourceId: input.orderId,
        lineKey: h.partId,
        actorId: input.actorId,
      });
      await release(tx, HOLD_SOURCE_TYPE, h, "Заказ отправлен: бронь перешла в ожидание списания", input.actorId);
    } else {
      await consumeOrRelease(tx, HOLD_SOURCE_TYPE, "PartShipment", h, "Отправка заказа с сайта", input.actorId);
    }
  }
}

// ── Ожидание списания во внешней системе ─────────────────────────────────────

/**
 * Источник ожидания. Хвост `:out` обязателен: `outstandingHolds` в
 * reservations.ts ищет движения строки сметы по окончанию `:<lineId>`, и без
 * хвоста удаление сделки сняло бы ожидание как бронь сметы.
 */
function writeOffId(sourceType: string, sourceId: string, lineKey: string): string {
  return `${sourceType}:${sourceId}:${lineKey}:out`;
}

/** Строки, уже переданные на внешнее списание этим документом (в любом состоянии). */
export async function writeOffLineKeys(client: Db, sourceType: string, sourceId: string): Promise<Set<string>> {
  const prefix = `${sourceType}:${sourceId}:`;
  const rows = (await client.stockMovement.findMany({
    where: { tenantKey: TENANT_KEY, sourceType: WRITE_OFF_SOURCE_TYPE, reason: "RESERVATION", sourceId: { startsWith: prefix } },
    select: { sourceId: true },
  })) as Array<{ sourceId: string }>;
  return new Set(rows.map((r) => r.sourceId.slice(prefix.length, -":out".length)));
}

/**
 * Деталь отдана, внешнюю систему должен обновить человек. Удерживаем её до
 * этого момента. Вызывающий сам снимает свою прежнюю бронь — ПОСЛЕ этого
 * вызова, чтобы деталь ни на миг не стала доступной.
 *
 * Если наличия уже меньше, чем отдали, внешнюю систему обновили раньше нас —
 * ожидание открывается и тут же гасится (в журнале остаются оба движения).
 */
export async function openWriteOff(
  tx: Db,
  input: { partId: string; qty: number; warehouseId: string; sourceType: string; sourceId: string; lineKey: string; actorId?: string },
): Promise<void> {
  const quantity = await lockedQuantity(tx, input.partId, input.warehouseId);
  const entry: OpenEntry = {
    sourceId: writeOffId(input.sourceType, input.sourceId, input.lineKey),
    partId: input.partId,
    warehouseId: input.warehouseId,
    qty: input.qty,
    createdAt: new Date(),
  };
  await recordMovement(tx as DbClientPort, {
    item: { itemId: input.partId, warehouseId: input.warehouseId },
    reason: "RESERVATION",
    qty: input.qty,
    source: { type: WRITE_OFF_SOURCE_TYPE, id: entry.sourceId },
    actorId: input.actorId,
    note: "Деталь отдана, ждёт списания в Bazon",
    tenantKey: TENANT_KEY,
  });
  if (quantity < input.qty) await release(tx, WRITE_OFF_SOURCE_TYPE, entry, "Уже списано в Bazon", input.actorId);
}

/**
 * Внешний остаток товара уменьшился на `decrease` — гасим ожидания, начиная со
 * старых. Зовётся синхронизацией после записи нового наличия.
 *
 * Чья именно это продажа, внешняя система не сообщает: при нескольких штуках
 * продажа постороннему погасит чужое ожидание. Обратная ошибка (держать лишнее)
 * видна в списке и снимается кнопкой.
 */
export async function settleWriteOffs(
  tx: Db,
  input: { partId: string; warehouseId: string; decrease: number; quantity: number },
): Promise<void> {
  let left = input.decrease;
  if (left <= 0) return;
  for (const p of await openEntries(tx, WRITE_OFF_SOURCE_TYPE, { warehouseId: input.warehouseId, item: { partId: input.partId } })) {
    // Второе условие — списание двух штук двумя продажами: ни одна не покрывает
    // ожидание целиком, но держать уже нечего.
    if (p.qty > left && p.qty <= input.quantity) continue;
    await release(tx, WRITE_OFF_SOURCE_TYPE, p, "Списано в Bazon");
    left = Math.max(0, left - p.qty);
    if (left === 0 && input.quantity > 0) break;
  }
}

/** Человек подтвердил, что во внешней системе деталь уже списана. */
export async function confirmWriteOff(tx: Db, input: { sourceId: string; actorId?: string }): Promise<boolean> {
  const [entry] = await openEntries(tx, WRITE_OFF_SOURCE_TYPE, { sourceId: input.sourceId });
  if (!entry) return false;
  await lockedQuantity(tx, entry.partId, entry.warehouseId);
  // Перечитываем под замком: синхронизация могла погасить, пока мы ждали.
  const [still] = await openEntries(tx, WRITE_OFF_SOURCE_TYPE, { sourceId: input.sourceId });
  if (!still) return false;
  await release(tx, WRITE_OFF_SOURCE_TYPE, still, "Списание в Bazon подтверждено вручную", input.actorId);
  return true;
}

export interface PendingWriteOff {
  sourceId: string;
  partId: string;
  name: string;
  article: string;
  qty: number;
  since: Date;
  /** «Заказ-наряд RO-12» / «Заказ PO-7». */
  document: string;
  href: string | null;
}

/** Что человеку осталось списать во внешней системе. */
export async function listPendingWriteOffs(client: Db): Promise<PendingWriteOff[]> {
  const open = await openEntries(client, WRITE_OFF_SOURCE_TYPE, {});
  if (!open.length) return [];
  const docs = open.map((e) => e.sourceId.split(":"));
  const idsOf = (type: string): string[] => [...new Set(docs.filter((d) => d[0] === type).map((d) => d[1]))];
  const [parts, ros, orders] = await Promise.all([
    client.part.findMany({ where: { id: { in: open.map((e) => e.partId) } }, select: { id: true, name: true, article: true } }) as Promise<
      Array<{ id: string; name: string; article: string }>
    >,
    client.repairOrder.findMany({ where: { id: { in: idsOf("RepairOrder") } }, select: { id: true, roNumber: true } }) as Promise<
      Array<{ id: string; roNumber: string | null }>
    >,
    client.partShipment.findMany({ where: { id: { in: idsOf("PartShipment") } }, select: { id: true, orderNumber: true } }) as Promise<
      Array<{ id: string; orderNumber: string | null }>
    >,
  ]);
  const part = new Map(parts.map((p) => [p.id, p]));
  const ro = new Map(ros.map((r) => [r.id, r.roNumber]));
  const order = new Map(orders.map((o) => [o.id, o.orderNumber]));
  return open.map((e, i) => {
    const [type, id] = docs[i];
    const isRo = type === "RepairOrder";
    const known = isRo ? ro.has(id) : order.has(id);
    const number = (isRo ? ro.get(id) : order.get(id)) ?? "";
    return {
      sourceId: e.sourceId,
      partId: e.partId,
      name: part.get(e.partId)?.name ?? "—",
      article: part.get(e.partId)?.article ?? "",
      qty: e.qty,
      since: e.createdAt,
      document: `${isRo ? "Заказ-наряд" : "Заказ"} ${number}`.trim() + (known ? "" : " (удалён)"),
      href: known ? (isRo ? `/admin/repair-orders/${id}` : "/admin/orders") : null,
    };
  });
}

// ── Смена владельца склада ───────────────────────────────────────────────────

/**
 * Склад переходит к нам. Вызывать в той же транзакции, что и смену режима,
 * когда строка подключения уже захвачена на запись.
 *
 * Наличие остаётся последним известным, ожидания списания проводятся как
 * обычный расход. Связи с внешними записями не трогаем.
 */
export async function takeOverStock(tx: Db, input: { actorId?: string }): Promise<{ consumed: number; released: number }> {
  const result = { consumed: 0, released: 0 };
  for (const p of await openEntries(tx, WRITE_OFF_SOURCE_TYPE, {})) {
    const r = await consumeOrRelease(tx, WRITE_OFF_SOURCE_TYPE, WRITE_OFF_SOURCE_TYPE, p, "Списание при переходе на склад сайта", input.actorId);
    result[r] += 1;
  }
  return result;
}
