/**
 * Чем в Bazon реально пользуются и что доступно нашей учётной записи.
 *
 * Зачем: создавать сделки через API можно, только если Bazon ведёт учёт
 * документами. В режиме «ручной учёт остатков» он отвечает 409, а сам режим API
 * не показывает. Поэтому смотрим на следы: есть ли свежие сделки и чем менялся
 * остаток — документом или правкой.
 *
 * Только чтение. Храним счётчики и названия справочников; имена, телефоны и
 * содержимое документов не сохраняем и не пишем в журнал.
 */

import { BazonError } from "./client";

export const CAPABILITIES_INTERVAL_MS = 24 * 60 * 60_000;
/** После сбоя не повторяем в каждом проходе: Bazon мог попросить притормозить. */
const RETRY_MS = 60 * 60_000;
const WINDOW_DAYS = 90;
/** Движения берём свежее: порядок выдачи Bazon не обещает, а завоз каталога заслонил бы продажи. */
const INVENTORY_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
/** Страниц движений остатка: этого хватает, чтобы понять, чем пользуются. */
const INVENTORY_PAGES = 4;
const PAGE = 500;

const SALE_STATES = ["draft", "reserve", "readytoissue", "packed", "goingtotc", "issued", "issuedtotc", "complete", "canceled"] as const;
type SaleState = (typeof SALE_STATES)[number];

/** Число записей; `null` — метод закрыт правами или не ответил (см. `denied`, `failed`). */
type Count = number | null;

export interface BazonCapabilities {
  checkedAt: string;
  windowDays: number;
  /** Сделки за окно по состояниям. */
  sales: Partial<Record<SaleState, number>> | null;
  /** Сколько из просмотренных расходов остатка сделано сделкой, другим документом и без документа. */
  outflow: { bySale: number; byOther: number; noDocument: number; sampled: number; found: number } | null;
  /** Имена операций над остатком и сколько раз встретились. */
  operations: Record<string, number>;
  counts: {
    payments: Count;
    receipts: Count;
    returns: Count;
    incomes: Count;
    writeoffs: Count;
    movings: Count;
    contractors: Count;
    users: Count;
  };
  /** Машины-доноры: сколько всего и у скольких заполнено то, что нужно для подбора. */
  donors: { found: number; sampled: number; withGeneration: number; withYear: number; withVin: number } | null;
  saleSources: string[];
  paysources: string[];
  /** Методы, к которым нет прав. */
  denied: string[];
  /** Методы, которые не ответили: повторим завтра. */
  failed: string[];
}

export type AccountingVerdict =
  /** Сделками пользуются — создавать их с сайта, скорее всего, можно. */
  | "DEALS"
  /** Остаток уменьшают без сделок. */
  | "MANUAL"
  /** Данных мало или нет прав. */
  | "UNKNOWN";

export function accountingVerdict(c: Pick<BazonCapabilities, "sales" | "outflow">): AccountingVerdict {
  // Черновик и отмена остаток не меняют: сами по себе они ничего не доказывают.
  const working = c.sales
    ? SALE_STATES.filter((s) => s !== "draft" && s !== "canceled").reduce((sum, s) => sum + (c.sales?.[s] ?? 0), 0)
    : 0;
  if (working > 0) return "DEALS";
  if (c.sales && c.outflow && c.outflow.noDocument > 0 && c.outflow.bySale === 0) return "MANUAL";
  return "UNKNOWN";
}

/** Bazon ждёт UTC до секунд, без `Z` и смещения. */
export function bazonTime(d: Date): string {
  return d.toISOString().slice(0, 19);
}

type Params = Record<string, string | number | boolean | ReadonlyArray<string | number>>;
export type BazonRead = (path: string, params?: Params) => Promise<unknown>;

const list = (body: unknown, key: string): Array<Record<string, unknown>> => {
  const v = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Array<Record<string, unknown>>) : [];
};

const foundOf = (body: unknown): number => {
  const f = (body as { found?: unknown } | null)?.found;
  if (typeof f !== "number") throw new BazonError("INVALID", 200, "FOUND_MISSING", "Bazon не вернул количество");
  return f;
};

const filled = (v: unknown): boolean =>
  (typeof v === "string" && v.trim() !== "" && v.trim() !== "0") || (typeof v === "number" && v > 0);

const names = (rows: Array<Record<string, unknown>>): string[] =>
  rows.map((r) => (typeof r.name === "string" ? r.name.slice(0, 80) : "")).filter(Boolean).slice(0, 50);

export async function probeBazonCapabilities(get: BazonRead, now: Date): Promise<BazonCapabilities> {
  const since = bazonTime(new Date(now.getTime() - WINDOW_DAYS * DAY_MS));
  const inventorySince = bazonTime(new Date(now.getTime() - INVENTORY_DAYS * DAY_MS));
  const denied = new Set<string>();
  const failed = new Set<string>();

  /** Отказ одного метода — тоже ответ: остальные всё равно спрашиваем. */
  const ask = async <T>(path: string, params: Params, read: (body: unknown) => T): Promise<T | null> => {
    const method = path.slice(1);
    try {
      return read(await get(path, params));
    } catch (err) {
      // Сессия умерла или просят притормозить — дальше спрашивать бессмысленно и вредно.
      if (err instanceof BazonError && (err.kind === "AUTH" || err.kind === "RATE_LIMIT")) throw err;
      (err instanceof BazonError && err.kind === "FORBIDDEN" ? denied : failed).add(method);
      return null;
    }
  };
  const count = (path: string): Promise<Count> => ask(path, { min_created_at: since, limit: 1 }, foundOf);

  const sales: Partial<Record<SaleState, number>> = {};
  let salesKnown = true;
  for (const state of SALE_STATES) {
    const n = await ask("/getSales", { states: [state], min_created_at: since, limit: 1 }, foundOf);
    if (n === null) {
      salesKnown = false;
      break;
    }
    if (n > 0) sales[state] = n;
  }

  let outflow: BazonCapabilities["outflow"] = null;
  const operations: Record<string, number> = {};
  for (let page = 0; page < INVENTORY_PAGES; page++) {
    const body = await ask("/getInventoryChanges", { min_created_at: inventorySince, limit: PAGE, offset: page * PAGE }, (b) => b);
    if (body === null) break;
    const rows = list(body, "changes");
    outflow ??= { bySale: 0, byOther: 0, noDocument: 0, sampled: 0, found: Number((body as { found?: unknown }).found) || 0 };
    for (const r of rows) {
      outflow.sampled += 1;
      const op = typeof r.operation_type === "string" && r.operation_type ? r.operation_type.slice(0, 60) : "—";
      if (op in operations || Object.keys(operations).length < 40) operations[op] = (operations[op] ?? 0) + 1;
      if (typeof r.amount !== "number" || r.amount >= 0) continue;
      if (r.document_type === "sale" || r.base_document_type === "sale") outflow.bySale += 1;
      else if (filled(r.document_id)) outflow.byOther += 1;
      else outflow.noDocument += 1;
    }
    if (rows.length < PAGE) break;
  }

  const donors = await ask("/getCarsrcs", { limit: PAGE, order: "desc" }, (body) => {
    const rows = list(body, "carsrcs");
    const having = (key: string): number => rows.filter((r) => filled(r[key])).length;
    return { found: foundOf(body), sampled: rows.length, withGeneration: having("generation_id"), withYear: having("year"), withVin: having("vin") };
  });

  return {
    checkedAt: now.toISOString(),
    windowDays: WINDOW_DAYS,
    sales: salesKnown ? sales : null,
    outflow,
    operations,
    counts: {
      payments: await count("/getOrders"),
      receipts: await count("/getReceipts"),
      returns: await count("/getReturns"),
      incomes: await count("/getIncomes"),
      writeoffs: await count("/getWriteoffs"),
      movings: await count("/getMovings"),
      contractors: await ask("/getContractors", { limit: 1 }, foundOf),
      users: await ask("/getUsers", {}, (b) => list(b, "users").length),
    },
    donors,
    saleSources: (await ask("/getSaleSources", { limit: PAGE }, (b) => names(list(b, "sale_sources")))) ?? [],
    paysources: (await ask("/getPaysources", { limit: PAGE }, (b) => names(list(b, "paysources")))) ?? [],
    denied: [...denied].sort(),
    failed: [...failed].sort(),
  };
}

/** Разобрать сохранённое; чужая или старая форма — «ещё не проверяли». */
export function readCapabilities(raw: unknown): BazonCapabilities | null {
  const c = raw as Partial<BazonCapabilities> | null;
  return c && typeof c === "object" && typeof c.checkedAt === "string" && c.counts && Array.isArray(c.denied) && Array.isArray(c.failed)
    ? (c as BazonCapabilities)
    : null;
}

export function capabilitiesDue(raw: unknown, now: Date): boolean {
  const attempted = Date.parse(String((raw as { attemptedAt?: unknown } | null)?.attemptedAt ?? ""));
  if (now.getTime() - attempted < RETRY_MS) return false;
  const c = readCapabilities(raw);
  if (!c) return true;
  const at = Date.parse(c.checkedAt);
  return Number.isNaN(at) || now.getTime() - at >= CAPABILITIES_INTERVAL_MS;
}

/** Из-за проверки синхронизация не падает: ошибка — только код в журнал. */
export async function refreshCapabilities(
  get: BazonRead,
  previous: unknown,
  now: Date,
  save: (value: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  try {
    const c = await probeBazonCapabilities(get, now);
    await save({ ...c });
    // Названия справочников — данные компании, в журнал не пишем.
    console.info("bazon.capabilities", JSON.stringify({ ...c, saleSources: c.saleSources.length, paysources: c.paysources.length, verdict: accountingVerdict(c) }));
  } catch (err) {
    console.warn("bazon.capabilities.failed", { code: err instanceof BazonError ? err.publicCode : err instanceof Error ? err.name : "Error" });
    await save({ ...((previous as object | null) ?? {}), attemptedAt: now.toISOString() }).catch(() => {});
  }
}
