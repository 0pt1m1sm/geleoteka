/**
 * Заказ с сайта или согласованная смета → сделка в Bazon с резервом, и обратно:
 * состояние сделки → заказ и брони.
 *
 * Покупатель Bazon не ждёт: заказ и бронь сохраняются у нас, а поручение
 * создать сделку ложится в той же транзакции (sale-queue.ts). Этот модуль
 * выполняет поручения в фоновом цикле, под lease подключения, строго по одному
 * и до прохода каталога: проход прибавляет к остатку то, что Bazon держит под
 * наши заказы, и должен знать об этом свежее.
 *
 * ## Без дублей
 *
 * `saleCreate` от повтора не защищён. Перед запросом запоминаем `sentAt`; если
 * ответа не было, в следующий раз сначала ищем сделку по `source_id` и создаём
 * новую, только когда Bazon успел бы её показать.
 *
 * ## Смета
 *
 * Детали для ремонта часто ещё едут. Что есть — уходит в сделку сразу, а на
 * остальное заводится отдельная: она создастся, когда деталь появится в Bazon.
 * Статус наряда сделка не меняет: ремонт заканчивает мастер, а не склад.
 *
 * ## Чего здесь нет
 *
 * Оплаты, выдачи и возврата: их проводит человек в Bazon, сайт только узнаёт.
 */

import "server-only";

import { isPlausibleEmail } from "@/lib/email/send";
import { formatPrice, normalizePhone } from "@/lib/utils";
import { changeOrderStatus } from "@/lib/orders/order-status";
import { OPEN_HOLD_STATUSES } from "@/lib/stock/available";
import { closeExternallyReserved, lockEstimate, lockOrders, lockStockOwner, setExternallyReserved } from "@/lib/stock/holds";
import { freeStock, parseProductsPage, parseSettings, type BazonSettings } from "./catalog";
import { bazonTime } from "./capabilities";
import { BazonError, type BazonTransport, type BazonWriteMethod } from "./client";
import { openSale, queueEstimateSale, saleWanted, type SaleSource } from "./sale-queue";
import { BazonSession, type SessionStore } from "./session";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

/** Код нашей системы в сделке Bazon; по нему сделку находят после обрыва. */
export const SALE_SOURCE = "site";
const TRIAL_SOURCE = "site-trial";
/** Заказ может ждать клиента долго; без срока Bazon снял бы резерв по сроку компании. */
const RESERVE_DAYS = 30;
/** Через сколько после запроса без ответа считаем, что Bazon сделку не создал. */
const SETTLE_MS = 2 * 60_000;
/** Как часто смотреть, не приехала ли деталь для сметы. */
const RESTOCK_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const LEASE_MS = 10 * 60_000;
/** Сколько поручений за один шаг: остальное — через 15 секунд. */
const BATCH = 20;
const POLL_CHUNK = 100;

export interface BazonApi {
  get(path: string, params?: Record<string, string | number | boolean | ReadonlyArray<string | number>>): Promise<unknown>;
  post(path: BazonWriteMethod, body: Record<string, unknown>): Promise<unknown>;
}

/** Bazon понял запрос и отказал: он точно ничего не сделал, и повтор не поможет. */
function isRefusal(err: unknown): err is BazonError {
  return err instanceof BazonError && (err.kind === "INVALID" || err.kind === "FORBIDDEN") && err.status !== null && err.status >= 400;
}

// ── Сделка Bazon ─────────────────────────────────────────────────────────────

export interface BazonSale {
  id: string;
  number: string | null;
  state: string;
  sum: number | null;
  paid: number | null;
  sourceId: string | null;
  /** Сколько каждого товара в сделке, без удалённых позиций; null — состав не пришёл. */
  items: Map<string, number> | null;
}

const GONE_ITEM = new Set(["removed", "canceled", "removed_to_other_income", "removed_to_other_sale"]);

export function parseSale(raw: unknown): BazonSale | null {
  const d = raw as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || typeof d.id !== "number" || typeof d.state !== "string") return null;
  let items: Map<string, number> | null = null;
  if (Array.isArray(d.items)) {
    items = new Map();
    for (const i of d.items as Array<Record<string, unknown>>) {
      if (typeof i?.product_id !== "number" || typeof i.amount !== "number" || GONE_ITEM.has(String(i.state))) continue;
      const key = String(i.product_id);
      items.set(key, (items.get(key) ?? 0) + i.amount);
    }
  }
  return {
    id: String(d.id),
    number: d.number === undefined || d.number === null ? null : String(d.number),
    state: d.state,
    sum: typeof d.sum === "number" ? d.sum : null,
    paid: typeof d.paid === "number" ? d.paid : null,
    sourceId: d.source_id === undefined || d.source_id === null ? null : String(d.source_id),
    items,
  };
}

function salesOf(body: unknown): BazonSale[] {
  const docs = (body as { documents?: unknown } | null)?.documents;
  if (!Array.isArray(docs)) throw new BazonError("INVALID", 200, "DOCUMENTS_MISSING", "Bazon не вернул сделки");
  return docs.map(parseSale).filter((s): s is BazonSale => s !== null);
}

/** Что состояние сделки значит для заказа. */
export function saleStage(state: string): "DRAFT" | "HELD" | "SHIPPED" | "DONE" | "CANCELED" | "UNKNOWN" {
  switch (state) {
    case "draft":
      return "DRAFT";
    case "reserve":
    case "readytoissue":
    case "packed":
    case "goingtotc":
      return "HELD";
    case "issuedtotc":
      return "SHIPPED";
    case "issued":
    case "complete":
      return "DONE";
    case "canceled":
      return "CANCELED";
    default:
      return "UNKNOWN";
  }
}

async function findBySource(api: BazonApi, source: string, sourceId: string, since: Date): Promise<BazonSale[]> {
  const found: BazonSale[] = [];
  // Час запаса: часы Bazon и наши могут расходиться.
  const min = bazonTime(new Date(since.getTime() - 60 * 60_000));
  for (let offset = 0; offset < 5000; offset += 500) {
    const page = salesOf(await api.get("/getSales", { source, min_created_at: min, with: ["items"], limit: 500, offset }));
    found.push(...page.filter((s) => s.sourceId === sourceId));
    if (page.length < 500) break;
  }
  return found;
}

async function getSale(api: BazonApi, id: string): Promise<BazonSale | null> {
  return salesOf(await api.get("/getSales", { ids: [Number(id)], with: ["items"], limit: 1 }))[0] ?? null;
}

// ── Строки сделки и покупатель ───────────────────────────────────────────────

export interface SaleLine {
  product_id: number;
  amount: number;
  storage_id: number;
  /** Согласованная с клиентом цена, если в Bazon она другая. */
  cost?: number;
}

/** Разложить потребность по складам, которые видит витрина. null — не хватает. */
export function allocate(
  productId: number,
  qty: number,
  byStorages: ReadonlyArray<{ storageId: number; amount: number; reserved: number }>,
  storageIds: readonly number[] | null,
): SaleLine[] | null {
  const open = byStorages
    .filter((s) => !storageIds || storageIds.includes(s.storageId))
    .map((s) => ({ id: s.storageId, free: Math.floor(Math.max(0, s.amount - s.reserved)) }))
    .filter((s) => s.free > 0)
    .sort((a, b) => b.free - a.free || a.id - b.id);
  const lines: SaleLine[] = [];
  let left = qty;
  for (const s of open) {
    if (left <= 0) break;
    const amount = Math.min(left, s.free);
    lines.push({ product_id: productId, amount, storage_id: s.id });
    left -= amount;
  }
  return left > 0 ? null : lines;
}

/** В каком виде телефон могли записать в Bazon: поиск там — по подстроке. */
function phoneForms(e164: string): string[] {
  const d = e164.replace(/\D/g, "").slice(-10);
  const [a, b, c, e] = [d.slice(0, 3), d.slice(3, 6), d.slice(6, 8), d.slice(8)];
  return [d, `(${a}) ${b}-${c}-${e}`, `${a} ${b}-${c}-${e}`, `${a}-${b}-${c}-${e}`, `${a} ${b} ${c} ${e}`];
}

/**
 * Найти покупателя по телефону или завести. null — не вышло: сделку всё равно
 * создаём, имя и телефон уйдут в комментарий.
 */
async function ensureContractor(api: BazonApi, c: { name: string; phone: string; email: string }): Promise<number | null> {
  try {
    return await findOrCreateContractor(api, c);
  } catch (err) {
    if (isRefusal(err)) return null;
    throw err;
  }
}

async function findOrCreateContractor(api: BazonApi, c: { name: string; phone: string; email: string }): Promise<number | null> {
  const phone = normalizePhone(c.phone);
  const find = async (form: string): Promise<number | null> => {
    const body = (await api.get("/getContractors", { phone: form, limit: 50 })) as { contractors?: Array<Record<string, unknown>> } | null;
    const same = (body?.contractors ?? []).filter((x) => typeof x.id === "number" && typeof x.phone === "string" && normalizePhone(x.phone) === phone);
    return same.length ? Math.min(...same.map((x) => x.id as number)) : null;
  };
  const known = await find(phoneForms(phone)[0]);
  if (known) return known;
  try {
    const body = (await api.post("/setContractor", { name: c.name.slice(0, 255), type: "person", phone, ...(isPlausibleEmail(c.email) ? { email: c.email } : {}) })) as {
      contractor?: { id?: unknown };
    } | null;
    return typeof body?.contractor?.id === "number" ? body.contractor.id : null;
  } catch (err) {
    if (!isRefusal(err)) throw err;
    // Телефон занят, но записан иначе, — ищем в других видах.
    for (const form of phoneForms(phone).slice(1)) {
      const id = await find(form);
      if (id) return id;
    }
    return null;
  }
}

// ── Поручения ────────────────────────────────────────────────────────────────

interface SaleRow {
  id: string;
  connectionId: string;
  sourceType: SaleSource;
  sourceId: string;
  sourceNumber: string | null;
  status: "QUEUED" | "OPEN" | "ATTENTION";
  cancelRequested: boolean;
  externalId: string | null;
  sentAt: Date | null;
  reservedAt: Date | null;
  attempts: number;
}

/** Чем сделка помечена в Bazon. У сметы сделок бывает несколько, поэтому у каждой свой номер. */
const sourceKey = (row: SaleRow): string => (row.sourceType === "ORDER" ? row.sourceId : row.id);

interface Ctx {
  db: Db;
  api: BazonApi;
  settings: BazonSettings;
  connectionId: string;
  now: () => Date;
}

/** Нужен человек: повторять без него бессмысленно. */
class NeedsHuman extends Error {}
/** Bazon отключили или подключение перехватил другой процесс: больше ничего не отправляем. */
class Stopped extends Error {}
/** Рано: попробовать ещё раз в срок. */
class TryLater extends Error {
  constructor(
    readonly delayMs: number,
    message = "Проверяем, создалась ли сделка в Bazon",
  ) {
    super(message);
  }
}

function explainRefusal(err: BazonError, action: string): string {
  if (err.kind === "FORBIDDEN") return `${action}: у API-пользователя Bazon нет прав`;
  return `${action}: Bazon отказал${err.detail ? ` — ${err.detail}` : ` (${err.publicCode})`}`;
}

const BACKOFF_MAX_MS = 30 * 60_000;
const backoff = (attempts: number): number => Math.min(BACKOFF_MAX_MS, 30_000 * 2 ** Math.min(attempts, 6));

const patch = (ctx: Ctx, row: SaleRow, data: Record<string, unknown>): Promise<unknown> =>
  ctx.db.externalSale.update({ where: { id: row.id }, data });

/** Товар у нас → товар Bazon для деталей заказа. */
async function productIds(db: Db, connectionId: string, partIds: string[]): Promise<Map<string, number>> {
  const links = (await db.externalLink.findMany({
    where: { connectionId, entityType: "PART", localId: { in: partIds } },
    select: { localId: true, externalId: true },
  })) as Array<{ localId: string; externalId: string }>;
  return new Map(links.map((l) => [l.localId, Number(l.externalId)]));
}

/** Захватить то, из чего родилась сделка: его меняют и люди. */
async function lockSource(tx: Db, row: SaleRow): Promise<void> {
  await lockStockOwner(tx);
  if (row.sourceType === "ORDER") await lockOrders(tx, { orderId: row.sourceId });
  else await lockEstimate(tx, row.sourceId);
}

/** Отмену довели до конца, а смету тем временем вернули в работу: деталям нужна новая сделка. */
async function requeueIfWanted(tx: Db, row: SaleRow): Promise<void> {
  if (row.sourceType === "ESTIMATE" && (await saleWanted(tx, row))) await queueEstimateSale(tx, row.sourceId);
}

/** Привести заказ и брони к состоянию сделки. */
async function applySale(ctx: Ctx, row: SaleRow, sale: BazonSale): Promise<void> {
  const stage = saleStage(sale.state);
  const reservedAt = stage === "HELD" || stage === "SHIPPED" ? (row.reservedAt ?? ctx.now()) : row.reservedAt;
  const isOrder = row.sourceType === "ORDER";
  const common = {
    externalId: sale.id,
    externalNumber: sale.number,
    externalState: sale.state,
    sum: sale.sum,
    paid: sale.paid,
    reservedAt,
    attempts: 0,
    nextAttemptAt: null,
  };
  await ctx.db.$transaction(
    async (tx: Db) => {
      await lockSource(tx, row);
      const mode = (await tx.integrationConnection.findUnique({ where: { id: ctx.connectionId }, select: { mode: true } })) as { mode: string } | null;
      // Bazon отключили, пока мы ждали ответа: остаток уже наш.
      if (mode?.mode !== "READ_APPLY") return;
      const save = (data: Record<string, unknown>): Promise<unknown> => tx.externalSale.update({ where: { id: row.id }, data: { ...common, ...data } });
      const order = isOrder
        ? ((await tx.partShipment.findUnique({ where: { id: row.sourceId }, select: { status: true } })) as { status: string } | null)
        : null;
      const wanted = await saleWanted(tx, row);

      if (stage === "CANCELED") {
        await setExternallyReserved(tx, row.id, new Map());
        const shipped = wanted && order !== null && order.status !== "PROCESSING";
        const message = shipped
          ? "Сделку отменили в Bazon, а заказ на сайте уже отправлен — проверьте остаток"
          : wanted && !isOrder && !row.cancelRequested
            ? "Сделку отменили в Bazon, а детали по смете ещё нужны. Их держит только сайт: продажу проведите в Bazon сами"
            : null;
        // Сначала закрываем поручение: отмена заказа иначе попросила бы отменить сделку ещё раз.
        await save({ status: "CANCELED", message });
        if (row.cancelRequested) await requeueIfWanted(tx, row);
        // Отмену просили мы, а заказ с тех пор вернули в работу — решение человека не трогаем.
        else if (isOrder && wanted && !shipped) await changeOrderStatus(tx, { orderId: row.sourceId, to: "CANCELLED" });
        return;
      }

      if (stage === "SHIPPED" || stage === "DONE") {
        if (wanted) await markReserved(ctx, tx, row, sale);
        if (wanted && order) {
          const to = stage === "DONE" ? "COMPLETED" : "SHIPPED";
          const back = order.status === "COMPLETED" && to === "SHIPPED";
          if (order.status !== to && !back) await changeOrderStatus(tx, { orderId: row.sourceId, to });
        }
        // Брони сметы закрывает и первая «сдана в транспортную», поэтому отмену
        // узнаём по тому, что все они сняты.
        const dropped = isOrder ? !wanted : !(await tx.partHold.count({ where: { saleId: row.id, status: { not: "RELEASED" } } }));
        // И без заказа: его могли удалить уже отправленным, а бронь осталась.
        await closeExternallyReserved(tx, row.id);
        await save({
          status: stage === "DONE" ? "DONE" : "OPEN",
          cancelRequested: false,
          message: dropped ? `${isOrder ? "Заказ на сайте отменён" : "Детали по смете больше не нужны"}, но сделку в Bazon уже выдали` : null,
        });
        return;
      }

      if (stage === "HELD" && wanted) {
        const missing = await markReserved(ctx, tx, row, sale);
        await save({
          status: missing ? "ATTENTION" : "OPEN",
          message: missing ? `Состав сделки в Bazon отличается от ${isOrder ? "заказа" : "сметы"}: не хватает позиций — ${missing}` : null,
        });
        return;
      }

      // Черновик или незнакомое состояние: Bazon деталь не держит, держим мы.
      await setExternallyReserved(tx, row.id, new Map());
      const lostReserve = stage === "DRAFT" && row.reservedAt !== null && wanted && !row.cancelRequested;
      // Детали уже не нужны, а сделка осталась. В отмене Bazon мог и отказать —
      // тогда ждём человека и сами не повторяем.
      const orphan = !wanted && stage !== "UNKNOWN" && row.status !== "ATTENTION";
      await save({
        ...(orphan ? { cancelRequested: true } : {}),
        status: lostReserve || stage === "UNKNOWN" ? "ATTENTION" : row.status === "QUEUED" ? "OPEN" : row.status,
        ...(lostReserve
          ? {
              message: isOrder
                ? "Резерв в Bazon снят, а заказ ещё открыт: зарезервируйте сделку снова или отмените заказ"
                : "Резерв в Bazon снят, а детали по смете ещё нужны: зарезервируйте сделку снова",
            }
          : stage === "UNKNOWN"
            ? { message: `Незнакомое состояние сделки в Bazon: ${sale.state.slice(0, 40)}` }
            : {}),
      });
    },
    { timeout: 20_000 },
  );
}

/** Незакрытые брони сделки. */
async function openHolds(db: Db, saleId: string): Promise<Array<{ id: string; partId: string; qty: number; externalQty: number; sourceId: string }>> {
  return db.partHold.findMany({
    where: { saleId, status: { in: [...OPEN_HOLD_STATUSES] } },
    select: { id: true, partId: true, qty: true, externalQty: true, sourceId: true },
    orderBy: [{ partId: "asc" }, { id: "asc" }],
  });
}

/** Отметить, что из броней держит сделка. Возвращает число деталей, которых в ней нет или мало. */
async function markReserved(ctx: Ctx, tx: Db, row: SaleRow, sale: BazonSale): Promise<number> {
  if (!sale.items) return 0;
  const ids = await productIds(tx, ctx.connectionId, (await openHolds(tx, row.id)).map((h) => h.partId));
  await setExternallyReserved(tx, row.id, new Map([...ids].map(([partId, productId]) => [partId, sale.items?.get(String(productId)) ?? 0])));
  return (await openHolds(tx, row.id)).filter((h) => ids.has(h.partId) && h.externalQty < h.qty).length;
}

async function cancelSale(ctx: Ctx, row: SaleRow): Promise<void> {
  let sale: BazonSale | null = null;
  if (row.externalId) sale = await getSale(ctx.api, row.externalId);
  else if (row.sentAt) {
    sale = (await findBySource(ctx.api, SALE_SOURCE, sourceKey(row), row.sentAt))[0] ?? null;
    if (!sale && ctx.now().getTime() - row.sentAt.getTime() < SETTLE_MS) throw new TryLater(SETTLE_MS);
  }
  if (!sale) {
    await ctx.db.$transaction(async (tx: Db) => {
      await lockSource(tx, row);
      await tx.externalSale.update({ where: { id: row.id }, data: { status: "CANCELED", message: null, nextAttemptAt: null } });
      await requeueIfWanted(tx, row);
    });
    return;
  }
  const stage = saleStage(sale.state);
  if (stage !== "CANCELED" && stage !== "DONE" && stage !== "SHIPPED") {
    try {
      await ctx.api.post("/saleCancel", { document_id: Number(sale.id) });
    } catch (err) {
      if (!isRefusal(err)) throw err;
      await patch(ctx, row, { externalId: sale.id, externalNumber: sale.number, externalState: sale.state, cancelRequested: false });
      throw new NeedsHuman(`${explainRefusal(err, "Не удалось отменить сделку")}. Отмените её в Bazon`);
    }
    sale = (await getSale(ctx.api, sale.id)) ?? { ...sale, state: "canceled" };
    if (saleStage(sale.state) === "DRAFT" || saleStage(sale.state) === "HELD") {
      await patch(ctx, row, { externalId: sale.id, externalNumber: sale.number, externalState: sale.state, cancelRequested: false });
      throw new NeedsHuman("Bazon принял отмену, но сделка осталась открытой. Отмените её в Bazon");
    }
  }
  await applySale(ctx, { ...row, cancelRequested: true }, sale);
}

/** Что написать в сделке: кому, по какому документу и по какой цене. */
interface Subject {
  title: string;
  buyer: { name: string; phone: string; email: string } | null;
  notes: string | null;
  /** Товары документа, которых нет в Bazon. */
  extra(known: ReadonlySet<string>): string[];
  nameOf(partId: string): string;
  /** Цена для покупателя по строке брони. */
  priceOf(hold: { partId: string; sourceId: string }): number | undefined;
}

async function orderSubject(db: Db, row: SaleRow): Promise<Subject | null> {
  const order = (await db.partShipment.findUnique({
    where: { id: row.sourceId },
    select: {
      contactName: true,
      contactPhone: true,
      contactEmail: true,
      notes: true,
      items: { select: { partId: true, quantity: true, unitPrice: true, part: { select: { name: true } } } },
    },
  })) as {
    contactName: string;
    contactPhone: string;
    contactEmail: string;
    notes: string | null;
    items: Array<{ partId: string; quantity: number; unitPrice: number; part: { name: string } }>;
  } | null;
  if (!order) return null;
  const items = new Map(order.items.map((i) => [i.partId, i]));
  return {
    title: `Заказ ${row.sourceNumber ?? ""} с сайта`.replace("  ", " "),
    buyer: { name: order.contactName, phone: order.contactPhone, email: order.contactEmail },
    notes: order.notes,
    extra: (known) => order.items.filter((i) => !known.has(i.partId)).map((i) => `${i.part.name} × ${i.quantity}`),
    nameOf: (partId) => items.get(partId)?.part.name ?? "деталь",
    priceOf: (h) => items.get(h.partId)?.unitPrice,
  };
}

async function estimateSubject(db: Db, row: SaleRow): Promise<Subject | null> {
  const estimate = (await db.estimate.findUnique({
    where: { id: row.sourceId },
    select: {
      number: true,
      estimateLines: { where: { type: "PART" }, select: { id: true, partId: true, description: true, unitPrice: true } },
      deal: {
        select: {
          customer: { select: { name: true, phone: true, email: true } },
          repairOrders: { where: { status: { not: "CANCELLED" } }, select: { roNumber: true }, orderBy: { createdAt: "desc" }, take: 1 },
        },
      },
    },
  })) as {
    number: string | null;
    estimateLines: Array<{ id: string; partId: string | null; description: string; unitPrice: number }>;
    deal: { customer: { name: string; phone: string; email: string } | null; repairOrders: Array<{ roNumber: string | null }> };
  } | null;
  if (!estimate) return null;
  const ro = estimate.deal.repairOrders[0];
  const title = [ro ? `Заказ-наряд ${ro.roNumber ?? ""}`.trim() : null, `${ro ? "смета" : "Смета"} ${estimate.number ?? ""}`.trim()];
  return {
    title: `${title.filter(Boolean).join(", ")} с сайта`,
    buyer: estimate.deal.customer,
    notes: null,
    extra: () => [],
    nameOf: (partId) => estimate.estimateLines.find((l) => l.partId === partId)?.description ?? "деталь",
    priceOf: (h) => estimate.estimateLines.find((l) => l.id === h.sourceId)?.unitPrice,
  };
}

async function createSale(ctx: Ctx, row: SaleRow): Promise<BazonSale | null> {
  // Запрос уже уходил: сделка могла создаться, хотя ответа мы не видели.
  if (row.sentAt) {
    const found = await findBySource(ctx.api, SALE_SOURCE, sourceKey(row), row.sentAt);
    if (found.length > 1) throw new NeedsHuman(`В Bazon несколько сделок по этому заказу: ${found.map((s) => s.number ?? s.id).join(", ")}. Оставьте одну`);
    if (found.length) return found[0];
    if (ctx.now().getTime() - row.sentAt.getTime() < SETTLE_MS) throw new TryLater(SETTLE_MS);
  }
  const subject = await (row.sourceType === "ORDER" ? orderSubject : estimateSubject)(ctx.db, row);
  const holds = await openHolds(ctx.db, row.id);
  const ids = await productIds(ctx.db, ctx.connectionId, holds.map((h) => h.partId));
  const wanted = holds.filter((h) => ids.has(h.partId));
  if (!subject || !wanted.length) {
    await patch(ctx, row, { status: "DONE", message: null });
    return null;
  }

  const products = new Map(
    parseProductsPage(
      await ctx.api.get("/getProducts", { ids: [...new Set(wanted.map((h) => ids.get(h.partId) as number))], limit: 100 }),
    ).products.map((p) => [p.id, p]),
  );
  const lines: SaleLine[] = [];
  const short: string[] = [];
  const waiting: string[] = [];
  /** Цены, которые отличаются от Bazon, — словами. */
  const agreed: string[] = [];
  for (const h of wanted) {
    const product = products.get(ids.get(h.partId) as number);
    const part = product ? allocate(product.id, h.qty, product.byStorages, ctx.settings.storageIds) : null;
    if (!product || !part) {
      waiting.push(h.id);
      short.push(`${subject.nameOf(h.partId)} (нужно ${h.qty}, свободно ${product ? freeStock(product.byStorages, ctx.settings.storageIds) : 0})`);
      continue;
    }
    // Та же деталь может стоять в смете второй строкой: взятое больше не свободно.
    for (const l of part) {
      const storage = product.byStorages.find((b) => b.storageId === l.storage_id);
      if (storage) storage.reserved += l.amount;
    }
    const price = subject.priceOf(h);
    if (price !== undefined && price !== product.price) agreed.push(`${subject.nameOf(h.partId)} — ${formatPrice(price)}`);
    lines.push(...part.map((l) => (price !== undefined && price !== product.price ? { ...l, cost: price } : l)));
  }
  if (short.length) {
    if (row.sourceType === "ORDER") throw new NeedsHuman(`В Bazon не хватает: ${short.join("; ")}`);
    const message = `Ждём поступления в Bazon: ${short.join("; ")}`.slice(0, 1000);
    if (!lines.length) throw new TryLater(RESTOCK_MS, message);
    // Что есть — в сделку сейчас, остальное — в свою, когда приедет.
    await ctx.db.$transaction(async (tx: Db) => {
      await lockSource(tx, row);
      await openSale(tx, {
        connectionId: row.connectionId,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        sourceNumber: row.sourceNumber,
        holdIds: waiting,
        nextAttemptAt: new Date(ctx.now().getTime() + RESTOCK_MS),
        message,
      });
    });
  }

  const contractorId = subject.buyer ? await ensureContractor(ctx.api, subject.buyer) : null;
  const own = subject.extra(new Set(ids.keys()));
  const comment = [
    subject.title,
    subject.buyer && !contractorId ? `Покупатель: ${subject.buyer.name}, ${subject.buyer.phone}` : null,
    subject.notes ? `Комментарий: ${subject.notes}` : null,
    own.length ? `Ещё в заказе, не из Bazon: ${own.join("; ")}` : null,
  ]
    .filter(Boolean)
    .join(". ");

  // Отметка ДО запроса: упади мы сразу после него, повтор начнётся с поиска.
  // Условие — чтобы второй процесс (сайт обновляется) не отправил то же самое.
  const claimed = await ctx.db.externalSale.updateMany({
    where: { id: row.id, sentAt: row.sentAt, externalId: null },
    data: { sentAt: ctx.now(), attempts: row.attempts + 1 },
  });
  if (!claimed.count) throw new TryLater(SETTLE_MS);
  const create = async (items: SaleLine[], text: string): Promise<{ document?: unknown }> =>
    (await ctx.api.post("/saleCreate", {
      ...(contractorId ? { contractor_id: contractorId } : {}),
      storage_id: items[0].storage_id,
      source: SALE_SOURCE,
      source_id: sourceKey(row),
      comment: text.slice(0, 1000),
      // Резерв — отдельным вызовом: там можно задать срок.
      reserve: false,
      items,
    })) as { document?: unknown };
  let body: { document?: unknown };
  try {
    body = await create(lines, comment).catch((err: unknown) => {
      // Права на свою цену может не быть. Тогда — по цене Bazon, а нашу пишем словами.
      if (!(isRefusal(err) && err.kind === "FORBIDDEN" && lines.some((l) => l.cost !== undefined))) throw err;
      return create(
        lines.map((l) => ({ product_id: l.product_id, amount: l.amount, storage_id: l.storage_id })),
        `Цена для клиента: ${[...new Set(agreed)].join("; ")}. ${comment}`,
      );
    });
  } catch (err) {
    // Отказ по правилам — сделки точно нет. Обрыв — неизвестно, ищем в следующий раз.
    if (isRefusal(err)) {
      await patch(ctx, row, { sentAt: null });
      throw new NeedsHuman(explainRefusal(err, "Сделка не создана"));
    }
    throw err;
  }
  const sale = parseSale(body.document);
  if (!sale) throw new TryLater(SETTLE_MS);
  await patch(ctx, row, { externalId: sale.id, externalNumber: sale.number, externalState: sale.state, sum: sale.sum });
  return sale;
}

const reserveTill = (now: Date, ms: number): string => `${bazonTime(new Date(now.getTime() + ms))}+00:00`;

/** Сделка пропала: Bazon деталь не держит, держим мы. */
async function saleVanished(ctx: Ctx, row: SaleRow): Promise<void> {
  await ctx.db.$transaction(async (tx: Db) => {
    await setExternallyReserved(tx, row.id, new Map());
    await tx.externalSale.update({ where: { id: row.id }, data: { status: "ATTENTION", message: "Сделка больше не видна в Bazon", nextAttemptAt: null } });
  });
}

async function pushOrder(ctx: Ctx, row: SaleRow): Promise<void> {
  // Заказа уже нет, детали сметы сняты — резервировать нечего.
  if (!(await saleWanted(ctx.db, row))) return cancelSale(ctx, row);
  const created = row.externalId ? await getSale(ctx.api, row.externalId) : await createSale(ctx, row);
  if (!created) {
    if (row.externalId) await saleVanished(ctx, row);
    return;
  }
  const current: SaleRow = { ...row, externalId: created.id };
  if (saleStage(created.state) !== "DRAFT" || row.reservedAt) return applySale(ctx, current, created);
  try {
    await ctx.api.post("/saleReserve", { document_id: Number(created.id), reserve_till: reserveTill(ctx.now(), RESERVE_DAYS * DAY_MS) });
  } catch (err) {
    if (!isRefusal(err)) throw err;
    throw new NeedsHuman(explainRefusal(err, `Сделка № ${created.number ?? created.id} создана, но не зарезервирована`));
  }
  const reserved = await getSale(ctx.api, created.id);
  if (!reserved) throw new TryLater(SETTLE_MS);
  if (saleStage(reserved.state) === "DRAFT") throw new NeedsHuman(`Сделка № ${created.number ?? created.id} создана, но Bazon её не зарезервировал`);
  await applySale(ctx, current, reserved);
}

// ── Шаг воркера ──────────────────────────────────────────────────────────────

const ROW = {
  id: true, connectionId: true, sourceType: true, sourceId: true, sourceNumber: true, status: true, cancelRequested: true,
  externalId: true, sentAt: true, reservedAt: true, attempts: true,
};

/** Сессия умерла или просят притормозить: дальше не идём ни с чем. */
const isFatal = (err: unknown): boolean => err instanceof Stopped || (err instanceof BazonError && (err.kind === "AUTH" || err.kind === "RATE_LIMIT"));

async function runRow(ctx: Ctx, row: SaleRow): Promise<void> {
  try {
    await (row.cancelRequested ? cancelSale(ctx, row) : pushOrder(ctx, row));
  } catch (err) {
    if (isFatal(err)) throw err;
    if (err instanceof NeedsHuman || isRefusal(err)) {
      const message = err instanceof NeedsHuman ? err.message : explainRefusal(err, "Не удалось прочитать данные Bazon");
      await patch(ctx, row, {
        status: "ATTENTION",
        // Об отмене могли попросить, пока мы ждали ответа: чужую просьбу не стираем.
        ...(row.cancelRequested ? { cancelRequested: false } : {}),
        message: message.slice(0, 1000),
        nextAttemptAt: null,
      });
      return;
    }
    const delay = err instanceof TryLater ? err.delayMs : backoff(row.attempts);
    await patch(ctx, row, {
      attempts: row.attempts + 1,
      nextAttemptAt: new Date(ctx.now().getTime() + delay),
      message: err instanceof TryLater ? err.message.slice(0, 1000) : "Bazon не ответил — повторим сами",
    });
    if (!(err instanceof TryLater)) {
      console.warn("bazon.sale.retry", { code: err instanceof BazonError ? err.publicCode : err instanceof Error ? err.name : "Error", attempts: row.attempts + 1 });
    }
  }
}

/** Состояния открытых сделок: что выдали, отменили или разрезервировали в Bazon. */
async function pollOpen(ctx: Ctx): Promise<void> {
  const rows = (await ctx.db.externalSale.findMany({
    where: { connectionId: ctx.connectionId, status: { in: ["OPEN", "ATTENTION"] }, externalId: { not: null }, cancelRequested: false },
    select: ROW,
    orderBy: { createdAt: "asc" },
  })) as SaleRow[];
  for (let i = 0; i < rows.length; i += POLL_CHUNK) {
    const chunk = rows.slice(i, i + POLL_CHUNK);
    const sales = new Map(
      salesOf(await ctx.api.get("/getSales", { ids: chunk.map((r) => Number(r.externalId)), with: ["items"], limit: POLL_CHUNK })).map((s) => [s.id, s]),
    );
    for (const row of chunk) {
      const sale = sales.get(row.externalId as string);
      try {
        await (sale ? applySale(ctx, row, sale) : saleVanished(ctx, row));
      } catch (err) {
        // Одна сделка не мешает остальным: её состояние прочитаем в следующий раз.
        console.warn("bazon.sale.apply_failed", { name: err instanceof Error ? err.name : "Error" });
      }
    }
  }
}

export interface SalesDeps {
  db: Db;
  transport: BazonTransport;
  vaultKey: Buffer;
  leaseOwner: string;
  now?: () => Date;
  /** Пауза между запросами; в тестах — без ожидания. */
  sleep?: (ms: number) => Promise<void>;
}

/** Поручения, срок которых подошёл. */
const dueWhere = (connectionId: string, now: Date, id?: string): Record<string, unknown> => ({
  connectionId,
  ...(id ? { id } : {}),
  AND: [
    { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
    {
      OR: [
        { status: "QUEUED" },
        { status: { in: ["OPEN", "ATTENTION"] }, cancelRequested: true },
        // Создана, но до резерва не дошли: обрыв посередине.
        { status: "OPEN", reservedAt: null },
      ],
    },
  ],
});

/** Взять подключение на время работы: у Bazon одна сессия на пользователя. */
export async function withBazonLease<T>(
  deps: SalesDeps,
  conn: Record<string, any>,
  work: (api: BazonApi, settings: BazonSettings, confirm: () => Promise<void>) => Promise<T>,
): Promise<T | "BUSY"> {
  const clockNow = deps.now ?? (() => new Date());
  const now = clockNow();
  const mine = { id: conn.id as string, leaseOwner: deps.leaseOwner };
  /** Подтвердить перед каждой записью: режим не сменили, подключение всё ещё наше. Заодно продлить. */
  const confirm = async (): Promise<void> => {
    const ok = await deps.db.integrationConnection.updateMany({
      where: { ...mine, mode: "READ_APPLY" },
      data: { leaseUntil: new Date(clockNow().getTime() + LEASE_MS) },
    });
    if (!ok.count) throw new Stopped();
  };
  const grabbed = await deps.db.integrationConnection.updateMany({
    where: { id: conn.id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { leaseOwner: deps.leaseOwner, leaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  if (!grabbed.count) return "BUSY";
  try {
    // Токены перечитываем под lease: их мог обновить предыдущий владелец.
    const fresh = (await deps.db.integrationConnection.findUnique({ where: { id: conn.id } })) as Record<string, any>;
    const settings = parseSettings(fresh.settings);
    const store: SessionStore = {
      saveTokens: async (tokens, sealed, loggedInAt) => {
        // Отключили, пока мы работали, — стёртые токены обратно не возвращаем.
        await deps.db.integrationConnection.updateMany({
          where: { id: conn.id, credentialsEnc: { not: null } },
          data: { ...sealed, accessExpiresAt: tokens.accessExpiresAt, ...(loggedInAt ? { lastLoginAt: loggedInAt } : {}) },
        });
      },
    };
    const transport = { ...deps.transport, apiBaseUrl: settings.apiBaseUrl };
    const clock = deps.sleep ? { now: () => Date.now(), sleep: deps.sleep } : undefined;
    const session = new BazonSession(transport, deps.vaultKey, fresh as any, store, clock);
    // Без выбора складов берём те же, что и витрина: все видимые.
    const visible = settings.storages.filter((s) => !s.isHidden).map((s) => s.id);
    const storageIds = settings.storageIds ?? (visible.length ? visible : null);
    const api: BazonApi = {
      get: (p, q) => session.get(p, q),
      post: async (p, b) => {
        await confirm();
        return session.post(p, b);
      },
    };
    return await work(api, { ...settings, storageIds }, confirm);
  } finally {
    await deps.db.integrationConnection.updateMany({ where: mine, data: { leaseOwner: null, leaseUntil: null } }).catch(() => {});
  }
}

/** Выполнить поручения и, если пора, узнать состояние открытых сделок. Не бросает. */
export async function runBazonSales(deps: SalesDeps, conn: Record<string, any>, input: { poll: boolean }): Promise<void> {
  const now = deps.now ?? (() => new Date());
  if (conn.mode !== "READ_APPLY") return;
  // Чаще всего делать нечего, и тогда Bazon не трогаем.
  const due = (await deps.db.externalSale.count({ where: dueWhere(conn.id, now()) })) as number;
  const open = input.poll
    ? ((await deps.db.externalSale.count({ where: { connectionId: conn.id, status: { in: ["OPEN", "ATTENTION"] }, externalId: { not: null } } })) as number)
    : 0;
  if (!due && !open) return;
  try {
    await withBazonLease(deps, conn, async (api, settings, confirm) => {
      const ctx: Ctx = { db: deps.db, api, settings, connectionId: conn.id, now };
      const ids = (await deps.db.externalSale.findMany({
        where: dueWhere(conn.id, now()),
        select: { id: true },
        // Сначала отмены: они освобождают детали для новых сделок.
        orderBy: [{ cancelRequested: "desc" }, { createdAt: "asc" }],
        take: BATCH,
      })) as Array<{ id: string }>;
      for (const { id } of ids) {
        await confirm();
        // Перечитываем: пока шли предыдущие, заказ могли отменить.
        const row = (await deps.db.externalSale.findFirst({ where: dueWhere(conn.id, now(), id), select: ROW })) as SaleRow | null;
        if (row) await runRow(ctx, row);
      }
      if (open) await pollOpen(ctx);
    });
    if (due) console.info("bazon.sales.ok", { due, open });
  } catch (err) {
    if (err instanceof Stopped) {
      console.info("bazon.sales.stopped");
      return;
    }
    const code = err instanceof BazonError ? err.publicCode : err instanceof Error ? `INTERNAL:${err.name}` : "INTERNAL";
    console.error("bazon.sales.failed", { code });
    if (isFatal(err)) {
      await deps.db.integrationConnection
        .update({ where: { id: conn.id }, data: { lastErrorCode: code, lastErrorAt: now(), nextAttemptAt: new Date(now().getTime() + 10 * 60_000) } })
        .catch(() => {});
    }
  }
}

// ── Пробная сделка ───────────────────────────────────────────────────────────

export interface TrialResult {
  ok: boolean;
  steps: string[];
  error: string | null;
}

/**
 * Создать сделку на одну штуку, зарезервировать и сразу отменить. Единственный
 * способ узнать, пускает ли Bazon сделки через API: ни режим учёта, ни права на
 * запись он не показывает.
 */
export async function runTrialSale(api: BazonApi, input: { productId: number; storageIds: readonly number[] | null; trialId: string; now: Date }): Promise<TrialResult> {
  const steps: string[] = [];
  const fail = (error: string): TrialResult => ({ ok: false, steps, error });
  const product = parseProductsPage(await api.get("/getProducts", { ids: [input.productId], limit: 1 })).products[0];
  if (!product) return fail("Такого товара в Bazon нет");
  const lines = allocate(product.id, 1, product.byStorages, input.storageIds);
  if (!lines) return fail("В Bazon нет свободной штуки этого товара на выбранных складах");

  let sale: BazonSale | null = null;
  try {
    const body = (await api.post("/saleCreate", {
      storage_id: lines[0].storage_id,
      source: TRIAL_SOURCE,
      source_id: input.trialId,
      comment: "Проверка связи с сайтом: сделка отменится сама",
      reserve: false,
      items: lines,
    })) as { document?: unknown };
    sale = parseSale(body.document);
  } catch (err) {
    if (!(err instanceof BazonError)) throw err;
    if (err.status !== null && err.status < 500) return fail(explainRefusal(err, "Сделка не создана"));
  }
  // Ответ потерялся — сделка могла остаться; бросать её нельзя.
  sale ??= (await findBySource(api, TRIAL_SOURCE, input.trialId, input.now))[0] ?? null;
  if (!sale) return fail("Bazon не ответил, и сделки в нём не видно. Проверьте список сделок в Bazon и повторите позже");
  const label = `№ ${sale.number ?? sale.id}`;
  steps.push(`Сделка ${label} создана`);

  let problem: string | null = null;
  try {
    await api.post("/saleReserve", { document_id: Number(sale.id), reserve_till: reserveTill(input.now, 60 * 60_000) });
    const state = (await getSale(api, sale.id))?.state ?? "";
    if (saleStage(state) === "HELD") steps.push("Деталь зарезервирована");
    else problem = `Резерв не подтвердился (состояние «${state.slice(0, 40)}»)`;
  } catch (err) {
    if (!(err instanceof BazonError)) throw err;
    problem = explainRefusal(err, "Не удалось зарезервировать");
  }
  try {
    await api.post("/saleCancel", { document_id: Number(sale.id) });
  } catch (err) {
    if (!(err instanceof BazonError)) throw err;
    // Мог отменить, но не успел ответить: решает состояние ниже.
    problem ??= explainRefusal(err, "Не удалось отменить");
  }
  const left = await getSale(api, sale.id).catch(() => null);
  if (!left || saleStage(left.state) !== "CANCELED") return fail(`${problem ? `${problem}. ` : ""}Отмените сделку ${label} в Bazon вручную`);
  steps.push("Сделка отменена, деталь снова свободна");
  return problem ? fail(problem) : { ok: true, steps, error: null };
}
