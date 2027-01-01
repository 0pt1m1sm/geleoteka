/**
 * Остаток и брони деталей — всё, что сайту нужно от учёта.
 *
 * Сайт не ведёт склад. Сколько штук есть, говорит Bazon (`Part.onHand` пишет
 * синхронизация), а сайт помнит, что он уже пообещал: одна строка `PartHold` на
 * заказ с сайта или строку сметы. Доступно = onHand − незакрытые брони.
 *
 * ## Путь брони
 *
 *   HELD ──────────────► RELEASED            заказ отменён, смета отклонена
 *     │
 *     ├─ остаток ведёт Bazon ► AWAITING_WRITE_OFF ─► CLOSED
 *     │      деталь отдана, в Bazon её должен списать человек; пока не списал,
 *     │      держим — иначе она в ту же секунду вернулась бы в продажу
 *     │
 *     └─ остаток ведём мы ───► CLOSED         остаток уменьшаем сами
 *
 * Уменьшить остаток товара Bazon у себя нельзя: ближайшая синхронизация вернула
 * бы его, и отданную деталь купил бы другой.
 *
 * ## Заказ, ставший сделкой в Bazon
 *
 * Bazon сам держит деталь резервом и отдаёт остаток уже без неё. Такую часть
 * брони помечает `externalQty`, и синхронизация прибавляет её к остатку
 * (`externallyReserved`): бронь вычитается один раз, а при отказе от Bazon
 * остаётся обычной бронью. Закрывает её выдача сделки (`closeExternallyReserved`),
 * а не кнопка и не догадка по уменьшению остатка.
 *
 * ## Кто ведёт остаток
 *
 * Решает РЕЖИМ подключения, а не наличие связи: связь с Bazon хранится и после
 * отключения (чтобы повторное подключение не завело дубли).
 *
 * ## Порядок замков
 *
 * Строка подключения (`lockStockOwner`) → заказ (`lockOrders`) → товары и
 * брони. Иначе deadlock со сменой режима (lib/integrations/bazon/mode.ts) и
 * между менеджером и воркером сделок.
 */

import { OPEN_HOLD_STATUSES } from "./available";
import { requestSaleCancel } from "@/lib/integrations/bazon/sale-queue";
import { syncSoldOutUsedPart } from "./sold-out";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

// ── Кто ведёт остаток ────────────────────────────────────────────────────────

/**
 * Режимы, в которых остаток ведёт Bazon. PAUSED — тоже: пауза временная, и
 * после неё остаток снова приведут к Bazon. В SHADOW синхронизация ничего не
 * применяет, значит, остатком распоряжаемся мы.
 */
const OWNING_MODES = ["READ_APPLY", "PAUSED"] as const;

export function modeOwnsStock(mode: string): boolean {
  return (OWNING_MODES as readonly string[]).includes(mode);
}

/** Ответ на попытку изменить у нас то, что ведёт Bazon. */
export const EXTERNAL_STOCK_MESSAGE =
  "Цена, остаток и показ на витрине этого товара ведутся в Bazon — измените их там, сайт подтянет изменения за несколько минут";

/** Товары из списка, остаток которых сейчас ведёт Bazon. */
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

/** Удержать владельца остатка до конца транзакции: смена режима берёт ту же строку на запись. */
export async function lockStockOwner(tx: Db): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "IntegrationConnection" ORDER BY id FOR SHARE`;
}

/** Захватить заказы до конца транзакции: их статус меняют и менеджер, и сделка Bazon. */
export async function lockOrders(tx: Db, where: { orderId: string } | { dealIds: string[] }): Promise<string[]> {
  const rows = (await ("orderId" in where
    ? tx.$queryRaw`SELECT id FROM "PartOrder" WHERE id = ${where.orderId} FOR UPDATE`
    : tx.$queryRaw`SELECT id FROM "PartOrder" WHERE "dealId" = ANY(${where.dealIds}) ORDER BY id FOR UPDATE`)) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

// ── Остаток ──────────────────────────────────────────────────────────────────

/**
 * Захватить товар до конца транзакции и узнать его остаток. Оформление заказа,
 * синхронизация и выдача одного товара идут строго по очереди.
 */
export async function lockOnHand(tx: Db, partId: string): Promise<number> {
  const rows = (await tx.$queryRaw`
    SELECT "onHand" FROM "Part" WHERE id = ${partId} FOR NO KEY UPDATE
  `) as Array<{ onHand: number }>;
  return rows[0]?.onHand ?? 0;
}

/** Остаток и доступное под замком — для проверки перед бронью. */
export async function lockAvailable(tx: Db, partId: string): Promise<number> {
  const onHand = await lockOnHand(tx, partId);
  const held = (await tx.partHold.aggregate({
    where: { partId, status: { in: [...OPEN_HOLD_STATUSES] } },
    _sum: { qty: true },
  })) as { _sum: { qty: number | null } };
  return onHand - (held._sum.qty ?? 0);
}

/**
 * Поставить товару остаток. Возвращает изменение. Для б/у экземпляра, ушедшего
 * в ноль, снимает карточку с витрины.
 */
export async function setOnHand(tx: Db, partId: string, target: number): Promise<number> {
  const current = await lockOnHand(tx, partId);
  if (target !== current) await tx.part.update({ where: { id: partId }, data: { onHand: target } });
  // Безусловно: у проданного экземпляра остаток уже ноль, и правка карточки
  // иначе молча возвращала бы его на витрину.
  await syncSoldOutUsedPart(tx, partId);
  return target - current;
}

/** Остаток товара по данным Bazon. Уменьшение гасит «отдано, ждёт списания». */
export async function applyBazonStock(tx: Db, partId: string, target: number): Promise<number> {
  const current = await lockOnHand(tx, partId);
  if (target === current) return 0;
  await tx.part.update({ where: { id: partId }, data: { onHand: target } });
  if (target < current) {
    // Сделка могла зарезервировать деталь, а мы об этом ещё не знаем, либо заказ
    // уже отменён, а сделка нет. Такое уменьшение — резерв, а не списание.
    const hidden = await reservedBySalesUnmarked(tx, partId);
    const decrease = current - target - hidden;
    if (decrease > 0) await settleWriteOffs(tx, { partId, decrease, onHand: target + hidden });
  }
  return target - current;
}

/** Сколько штук могут держать незакрытые сделки Bazon сверх отмеченного в бронях. */
async function reservedBySalesUnmarked(tx: Db, partId: string): Promise<number> {
  const open = (await tx.externalSale.findMany({
    where: {
      status: { in: ["QUEUED", "OPEN", "ATTENTION"] },
      sentAt: { not: null },
      // Черновик, который ждёт человека, деталь точно не держит.
      NOT: { status: "ATTENTION", externalState: "draft", cancelRequested: false },
    },
    select: { orderId: true },
  })) as Array<{ orderId: string }>;
  if (!open.length) return 0;
  // Снятая бронь тоже считается: заказ отменён, но сделка ещё держит деталь.
  const holds = (await tx.partHold.findMany({
    where: { partId, sourceType: "ORDER", sourceId: { in: open.map((s) => s.orderId) }, status: { not: "CLOSED" } },
    select: { qty: true, externalQty: true },
  })) as Array<{ qty: number; externalQty: number }>;
  return holds.reduce((sum, h) => sum + h.qty - h.externalQty, 0);
}

// ── Брони ────────────────────────────────────────────────────────────────────

type HoldSource = "ORDER" | "ESTIMATE_LINE";
type HoldStatus = "HELD" | "AWAITING_WRITE_OFF" | "CLOSED" | "RELEASED";

interface HoldRow {
  id: string;
  partId: string;
  qty: number;
  externalQty: number;
  status: HoldStatus;
  sourceId: string;
}

const HOLD_ROW = { id: true, partId: true, qty: true, externalQty: true, status: true, sourceId: true };

/**
 * Забронировать. Повтор безопасен; изменилось количество — правит ту же бронь.
 * Уже отданную деталь заново не бронирует.
 */
async function hold(
  tx: Db,
  input: { sourceType: HoldSource; sourceId: string; partId: string; qty: number; actorId?: string },
): Promise<void> {
  const { sourceType, sourceId, partId, qty } = input;
  if (qty <= 0) {
    await releaseWhere(tx, { sourceType, sourceId, partId, status: "HELD" });
    return;
  }
  const existing = (await tx.partHold.findFirst({ where: { sourceType, sourceId, partId }, select: HOLD_ROW })) as HoldRow | null;
  if (!existing) {
    await tx.partHold.create({ data: { sourceType, sourceId, partId, qty, actorUserId: input.actorId ?? null } });
    return;
  }
  await tx.partHold.updateMany({
    where: { id: existing.id, status: { in: ["HELD", "RELEASED"] } },
    data: { qty, status: "HELD", closedAt: null },
  });
}

async function releaseWhere(tx: Db, where: Record<string, unknown>): Promise<number> {
  const res = (await tx.partHold.updateMany({ where, data: { status: "RELEASED", externalQty: 0, closedAt: new Date() } })) as { count: number };
  return res.count;
}

/** Бронь под заказ с сайта. */
export async function holdForOrder(tx: Db, input: { orderId: string; partId: string; qty: number; actorId?: string }): Promise<void> {
  await hold(tx, { sourceType: "ORDER", sourceId: input.orderId, partId: input.partId, qty: input.qty, actorId: input.actorId });
}

/** Бронь под строку сметы; зовётся и при изменении количества. */
export async function holdForLine(tx: Db, input: { lineId: string; partId: string; qty: number; actorId?: string }): Promise<void> {
  await hold(tx, { sourceType: "ESTIMATE_LINE", sourceId: input.lineId, partId: input.partId, qty: Math.round(input.qty), actorId: input.actorId });
}

/** Снять бронь строки сметы. Уже отданную деталь не возвращает. */
export async function releaseLineHold(tx: Db, lineId: string): Promise<void> {
  await releaseWhere(tx, { sourceType: "ESTIMATE_LINE", sourceId: lineId, status: "HELD" });
}

interface PartLineRow {
  id: string;
  partId: string;
  qty: number;
}

async function partLines(tx: Db, estimateId: string): Promise<PartLineRow[]> {
  return (await tx.estimateLine.findMany({
    where: { estimateId, type: "PART", partId: { not: null } },
    select: { id: true, partId: true, qty: true },
    orderBy: { partId: "asc" },
  })) as PartLineRow[];
}

/** Забронировать все детали сметы (копия отклонённой или истёкшей). */
export async function holdEstimateParts(tx: Db, estimateId: string, actorId?: string): Promise<void> {
  for (const line of await partLines(tx, estimateId)) await holdForLine(tx, { lineId: line.id, partId: line.partId, qty: line.qty, actorId });
}

/** Снять все брони сметы (отклонена, заменена, удалена). Отданное остаётся отданным. */
export async function releaseEstimateParts(tx: Db, estimateId: string): Promise<void> {
  const ids = (await partLines(tx, estimateId)).map((l) => l.id);
  if (ids.length) await releaseWhere(tx, { sourceType: "ESTIMATE_LINE", sourceId: { in: ids }, status: "HELD" });
}

/**
 * Сделки удаляют целиком: снять всё, что они обещали, — и по сметам, и по
 * неотправленным заказам. Звать ДО удаления: бронь ссылается на документ
 * простым id, каскад её не снимет, и деталь осталась бы занятой навсегда.
 * Отданное не трогаем: оно уже у клиента.
 */
export async function releaseDeals(tx: Db, dealIds: string[]): Promise<void> {
  if (!dealIds.length) return;
  await lockStockOwner(tx);
  const orderIds = await lockOrders(tx, { dealIds });
  const estimates = (await tx.estimate.findMany({ where: { dealId: { in: dealIds } }, select: { id: true } })) as Array<{ id: string }>;
  for (const e of estimates) await releaseEstimateParts(tx, e.id);
  if (!orderIds.length) return;
  await releaseWhere(tx, { sourceType: "ORDER", sourceId: { in: orderIds }, status: "HELD" });
  await requestSaleCancel(tx, orderIds);
}

/** Заказ отменён: деталь никуда не ушла — снимаем и брони, и ожидания списания. */
export async function releaseOrder(tx: Db, orderId: string): Promise<number> {
  await requestSaleCancel(tx, [orderId]);
  return releaseWhere(tx, {
    status: { in: [...OPEN_HOLD_STATUSES] },
    OR: [
      { sourceType: "ORDER", sourceId: orderId },
      { status: "AWAITING_WRITE_OFF", documentType: "PartShipment", documentId: orderId },
    ],
  });
}

// ── Выдача ───────────────────────────────────────────────────────────────────

type DocumentType = "RepairOrder" | "PartShipment";

interface IssueDocument {
  type: DocumentType;
  id: string;
}

/** Деталь отдана, но списать её должен человек в Bazon. */
export interface IssuedExternally {
  partId: string;
  qty: number;
}

/**
 * Отдать деталь по брони. Каждая бронь отдаётся один раз, у нас ИЛИ в Bazon,
 * даже если между двумя закрытиями документа сменился владелец остатка.
 */
async function issue(tx: Db, h: HoldRow, doc: IssueDocument, external: boolean): Promise<IssuedExternally | null> {
  const onHand = await lockOnHand(tx, h.partId);
  const now = new Date();
  // Остатка уже меньше, чем отдали, — в Bazon списали раньше нас, ждать нечего.
  // Зарезервированное сделкой ждёт её выдачи при любом остатке.
  const awaiting = external && (h.externalQty > 0 || onHand >= h.qty);
  const moved = (await tx.partHold.updateMany({
    where: { id: h.id, status: "HELD" },
    data: {
      status: awaiting ? "AWAITING_WRITE_OFF" : "CLOSED",
      documentType: doc.type,
      documentId: doc.id,
      issuedAt: now,
      ...(awaiting ? {} : { closedAt: now }),
    },
  })) as { count: number };
  if (!moved.count) return null;
  if (external) return awaiting ? { partId: h.partId, qty: h.qty } : null;
  await takeFromOnHand(tx, h.partId, h.qty, onHand);
  return null;
}

/**
 * Уменьшить остаток, который ведём мы. Ниже нуля не уводим и не падаем: деталь
 * уже отдана, и разошедшийся счётчик — не повод не дать закрыть наряд.
 */
async function takeFromOnHand(tx: Db, partId: string, qty: number, onHand: number): Promise<void> {
  await tx.part.update({ where: { id: partId }, data: { onHand: Math.max(0, onHand - qty) } });
  await syncSoldOutUsedPart(tx, partId);
}

/** Отдать забронированное заказом с сайта. */
async function issueOrderHolds(tx: Db, orderId: string): Promise<IssuedExternally[]> {
  const rows = (await tx.partHold.findMany({
    where: { sourceType: "ORDER", sourceId: orderId, status: "HELD" },
    select: HOLD_ROW,
    orderBy: { partId: "asc" },
  })) as HoldRow[];
  return issueAll(tx, rows, { type: "PartShipment", id: orderId });
}

async function issueAll(tx: Db, rows: HoldRow[], doc: IssueDocument): Promise<IssuedExternally[]> {
  const external = await externallyManagedPartIds(tx, rows.map((r) => r.partId));
  const issued: IssuedExternally[] = [];
  for (const row of rows) {
    const r = await issue(tx, row, doc, external.has(row.partId));
    if (r) issued.push(r);
  }
  return issued;
}

/**
 * Отдать детали согласованной сметы сделки: наряд закрыт или заказ отправлен.
 * Нет согласованной сметы (розничный заказ) — нечего отдавать. Возвращает то,
 * что человеку нужно списать в Bazon.
 */
export async function issueApprovedEstimateParts(
  tx: Db,
  input: { dealId: string; documentType: DocumentType; documentId: string; actorId?: string },
): Promise<IssuedExternally[]> {
  await lockStockOwner(tx);
  const estimate = (await tx.estimate.findFirst({
    where: { dealId: input.dealId, stage: "APPROVED" },
    orderBy: { approvedAt: "desc" },
    select: { id: true },
  })) as { id: string } | null;
  if (!estimate) return [];
  // Позиции заказа с сайта отдаёт сам заказ (issueOrderHolds). Они повторены в
  // смете розничной сделки, и, согласуй её кто-нибудь, деталь ушла бы дважды.
  const retail = (await tx.partOrderItem.findMany({
    where: { order: { dealId: input.dealId, status: { not: "CANCELLED" } } },
    select: { partId: true },
  })) as Array<{ partId: string }>;
  const soldByOrder = new Set(retail.map((i) => i.partId));
  const lines = (await partLines(tx, estimate.id)).filter((l) => !soldByOrder.has(l.partId));
  // Строка без живой брони (заведена до учёта броней, снята раньше) всё равно
  // отдана: заводим бронь и тут же её расходуем. Отданную hold() не тронет.
  for (const l of lines) await holdForLine(tx, { lineId: l.id, partId: l.partId, qty: l.qty, actorId: input.actorId });
  const rows = (await tx.partHold.findMany({
    where: { sourceType: "ESTIMATE_LINE", sourceId: { in: lines.map((l) => l.id) }, status: "HELD" },
    select: HOLD_ROW,
    orderBy: { partId: "asc" },
  })) as HoldRow[];
  return issueAll(tx, rows, { type: input.documentType, id: input.documentId });
}

/** Заказ впервые отправлен или выполнен: отдаём и розничные позиции, и детали сметы. */
export async function dispatchOrder(tx: Db, input: { orderId: string; dealId: string; actorId?: string }): Promise<IssuedExternally[]> {
  await lockStockOwner(tx);
  const retail = await issueOrderHolds(tx, input.orderId);
  const estimate = await issueApprovedEstimateParts(tx, {
    dealId: input.dealId,
    documentType: "PartShipment",
    documentId: input.orderId,
    actorId: input.actorId,
  });
  return [...retail, ...estimate];
}

// ── Ожидание списания в Bazon ────────────────────────────────────────────────

const OLDEST_FIRST = [{ issuedAt: "asc" }, { id: "asc" }];

async function close(tx: Db, id: string): Promise<boolean> {
  const res = (await tx.partHold.updateMany({
    where: { id, status: "AWAITING_WRITE_OFF" },
    data: { status: "CLOSED", externalQty: 0, closedAt: new Date() },
  })) as { count: number };
  return res.count > 0;
}

/**
 * Остаток в Bazon уменьшился на `decrease` — гасим ожидания, начиная со старых.
 *
 * Чья именно это продажа, Bazon не сообщает: при нескольких штуках продажа
 * постороннему погасит чужое ожидание. Обратная ошибка (держать лишнее) видна в
 * списке и снимается кнопкой.
 */
async function settleWriteOffs(tx: Db, input: { partId: string; decrease: number; onHand: number }): Promise<void> {
  let left = input.decrease;
  const rows = (await tx.partHold.findMany({
    where: { partId: input.partId, status: "AWAITING_WRITE_OFF", externalQty: 0 },
    select: HOLD_ROW,
    orderBy: OLDEST_FIRST,
  })) as HoldRow[];
  for (const row of rows) {
    // Второе условие — списание двух штук двумя продажами: ни одна не покрывает
    // ожидание целиком, но держать уже нечего.
    if (row.qty > left && row.qty <= input.onHand) continue;
    await close(tx, row.id);
    left = Math.max(0, left - row.qty);
    if (left === 0 && input.onHand > 0) break;
  }
}

/** Человек подтвердил, что в Bazon деталь уже списана. Сделку сайт видит сам. */
export async function confirmWriteOff(tx: Db, holdId: string): Promise<boolean> {
  const byHand = (await tx.partHold.count({ where: { id: holdId, externalQty: 0 } })) as number;
  return byHand > 0 && close(tx, holdId);
}

// ── Резерв сделкой в Bazon ───────────────────────────────────────────────────

/** Сколько штук каждого товара Bazon держит под наши заказы. */
export async function externallyReserved(client: Db, partIds: readonly string[]): Promise<Map<string, number>> {
  if (!partIds.length) return new Map();
  const rows = (await client.partHold.groupBy({
    by: ["partId"],
    where: { partId: { in: [...partIds] }, status: { in: [...OPEN_HOLD_STATUSES] }, externalQty: { gt: 0 } },
    _sum: { externalQty: true },
  })) as Array<{ partId: string; _sum: { externalQty: number | null } }>;
  return new Map(rows.map((r) => [r.partId, r._sum.externalQty ?? 0]));
}

/** Записать, сколько каждой детали заказа держит сделка. Чего нет в списке, того Bazon не держит. */
export async function setExternallyReserved(tx: Db, orderId: string, byPart: ReadonlyMap<string, number>): Promise<void> {
  const rows = (await tx.partHold.findMany({
    where: { sourceType: "ORDER", sourceId: orderId, status: { in: [...OPEN_HOLD_STATUSES] } },
    select: HOLD_ROW,
  })) as HoldRow[];
  for (const row of rows) {
    const externalQty = Math.max(0, Math.min(row.qty, Math.floor(byPart.get(row.partId) ?? 0)));
    if (externalQty !== row.externalQty) await tx.partHold.update({ where: { id: row.id }, data: { externalQty } });
  }
}

/**
 * Сделку выдали в Bazon. Остаток уменьшаем сразу, а не ждём прохода: бронь уже
 * не держит деталь, и до прохода её купили бы второй раз. Чего в сделке не
 * хватило, остаётся ждать списания.
 */
export async function closeExternallyReserved(tx: Db, orderId: string): Promise<void> {
  const rows = (await tx.partHold.findMany({
    where: { sourceType: "ORDER", sourceId: orderId, status: { in: [...OPEN_HOLD_STATUSES] }, externalQty: { gt: 0 } },
    select: HOLD_ROW,
    orderBy: { partId: "asc" },
  })) as HoldRow[];
  for (const row of rows) {
    const onHand = await lockOnHand(tx, row.partId);
    const rest = row.qty - row.externalQty;
    await tx.partHold.update({
      where: { id: row.id },
      data: rest > 0 ? { qty: rest, externalQty: 0 } : { status: "CLOSED", externalQty: 0, closedAt: new Date() },
    });
    await takeFromOnHand(tx, row.partId, row.externalQty, onHand);
  }
}

/**
 * Остаток переходит к нам: вызывать в одной транзакции со сменой режима, когда
 * строка подключения захвачена на запись. Отданное, но не списанное в Bazon
 * списываем у себя — снаружи этого уже никто не сделает. Брони незакрытых
 * документов остаются.
 */
export async function takeOverStock(tx: Db): Promise<{ consumed: number; released: number }> {
  const rows = (await tx.partHold.findMany({
    where: { status: "AWAITING_WRITE_OFF" },
    select: HOLD_ROW,
    orderBy: [{ partId: "asc" }, ...OLDEST_FIRST],
  })) as HoldRow[];
  const result = { consumed: 0, released: 0 };
  for (const row of rows) {
    const onHand = await lockOnHand(tx, row.partId);
    if (!(await close(tx, row.id))) continue;
    // Не хватает — Bazon успел уменьшить остаток сам.
    if (onHand < row.qty) {
      result.released += 1;
      continue;
    }
    await takeFromOnHand(tx, row.partId, row.qty, onHand);
    result.consumed += 1;
  }
  return result;
}

// ── Показ человеку ───────────────────────────────────────────────────────────

export interface OpenHold {
  id: string;
  partId: string;
  name: string;
  article: string;
  qty: number;
  status: "HELD" | "AWAITING_WRITE_OFF";
  since: Date;
  /** «Заказ-наряд RO-12», «Заказ PO-7», «Смета EST-3». */
  document: string;
  href: string | null;
  /** Деталь держит сделка Bazon: её номер. Выдадут сделку — бронь закроется сама. */
  sale: string | null;
}

interface OpenHoldRow extends HoldRow {
  status: "HELD" | "AWAITING_WRITE_OFF";
  sourceType: HoldSource;
  documentType: DocumentType | null;
  documentId: string | null;
  issuedAt: Date | null;
  createdAt: Date;
  part: { name: string; article: string };
}

async function describeOpen(client: Db, where: Record<string, unknown>): Promise<OpenHold[]> {
  const rows = (await client.partHold.findMany({
    where,
    orderBy: [...OLDEST_FIRST],
    select: {
      ...HOLD_ROW,
      sourceType: true,
      documentType: true,
      documentId: true,
      issuedAt: true,
      createdAt: true,
      part: { select: { name: true, article: true } },
    },
  })) as OpenHoldRow[];
  if (!rows.length) return [];

  const orderIdOf = (r: OpenHoldRow): string | null =>
    r.documentType === "PartShipment" ? r.documentId : !r.documentType && r.sourceType === "ORDER" ? r.sourceId : null;
  const roIdOf = (r: OpenHoldRow): string | null => (r.documentType === "RepairOrder" ? r.documentId : null);
  const lineIdOf = (r: OpenHoldRow): string | null => (!r.documentType && r.sourceType === "ESTIMATE_LINE" ? r.sourceId : null);
  const ids = (f: (r: OpenHoldRow) => string | null): string[] => [...new Set(rows.map(f).filter((x): x is string => x !== null))];

  const [orders, ros, lines, sales] = (await Promise.all([
    client.partShipment.findMany({ where: { id: { in: ids(orderIdOf) } }, select: { id: true, orderNumber: true } }),
    client.repairOrder.findMany({ where: { id: { in: ids(roIdOf) } }, select: { id: true, roNumber: true } }),
    client.estimateLine.findMany({
      where: { id: { in: ids(lineIdOf) } },
      select: { id: true, estimate: { select: { id: true, number: true } } },
    }),
    client.externalSale.findMany({
      where: { orderId: { in: rows.filter((r) => r.externalQty > 0).map((r) => r.sourceId) } },
      select: { orderId: true, externalNumber: true, externalId: true },
    }),
  ])) as [
    Array<{ id: string; orderNumber: string | null }>,
    Array<{ id: string; roNumber: string | null }>,
    Array<{ id: string; estimate: { id: string; number: string | null } }>,
    Array<{ orderId: string; externalNumber: string | null; externalId: string | null }>,
  ];
  const saleNo = new Map(sales.map((s) => [s.orderId, s.externalNumber ?? s.externalId]));
  const orderNo = new Map(orders.map((o) => [o.id, o.orderNumber]));
  const roNo = new Map(ros.map((r) => [r.id, r.roNumber]));
  const estimateOf = new Map(lines.map((l) => [l.id, l.estimate]));

  return rows.map((r) => {
    const orderId = orderIdOf(r);
    const roId = roIdOf(r);
    const estimate = estimateOf.get(lineIdOf(r) ?? "");
    let kind = "Смета";
    let number: string | null | undefined = estimate?.number;
    let href = estimate ? `/admin/crm/estimates/${estimate.id}` : null;
    if (orderId) {
      kind = "Заказ";
      number = orderNo.get(orderId);
      href = orderNo.has(orderId) ? `/admin/orders#order-${orderId}` : null;
    } else if (roId) {
      kind = "Заказ-наряд";
      number = roNo.get(roId);
      href = roNo.has(roId) ? `/admin/repair-orders/${roId}` : null;
    }
    return {
      id: r.id,
      partId: r.partId,
      name: r.part.name,
      article: r.part.article,
      qty: r.qty,
      status: r.status,
      since: r.issuedAt ?? r.createdAt,
      document: `${kind} ${number ?? ""}`.trim() + (href ? "" : " (удалён)"),
      href,
      sale: r.externalQty > 0 ? (saleNo.get(r.sourceId) ?? "") : null,
    };
  });
}

/** Что человеку осталось списать в Bazon. */
export async function listPendingWriteOffs(client: Db): Promise<OpenHold[]> {
  return describeOpen(client, { status: "AWAITING_WRITE_OFF" });
}

/** Кто держит этот товар. */
export async function listOpenHolds(client: Db, partId: string): Promise<OpenHold[]> {
  return describeOpen(client, { partId, status: { in: [...OPEN_HOLD_STATUSES] } });
}
