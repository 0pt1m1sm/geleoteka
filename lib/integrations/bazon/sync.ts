/**
 * Синхронизация каталога и остатков Bazon → сайт.
 *
 * Модель — «полный проход + сходимость»: каждый проход читает весь каталог
 * запчастей Bazon постранично (keyset по id) и приводит наши карточки к
 * абсолютному состоянию Bazon. Не нужно доверять журналам изменений Bazon
 * (вебхуков нет, а видны ли в журнале ручные правки остатка — неизвестно),
 * повторы и пропуски безвредны, расхождение лечится следующим проходом.
 *
 * Дёшево за счёт отпечатка: у связи хранится хеш последнего применённого
 * состояния; товар, у которого не изменились ни данные Bazon, ни наш остаток,
 * пропускается без транзакции.
 *
 * Владение полями:
 *  - Bazon: цена, состояние, артикул, фото, описание состояния, донор,
 *    свободный остаток, видимость на витрине;
 *  - мы после заведения: название и описание — Bazon их обновляет, только пока
 *    у нас их не правили (сравнение с последним применённым значением).
 *
 * Остаток: `StockItem.quantity` товара Bazon = Σ свободного остатка
 * (amount − reserved) на выбранных складах Bazon. Наш `reserved` — брони
 * заказов сайта и смет плюс отданное, но ещё не списанное в Bazon
 * (lib/fulfillment/external-stock.ts). Когда остаток в Bazon уменьшается,
 * проход гасит именно «ждёт списания»; брони он не трогает.
 * Изменение остатка идёт через журнал склада (ADJUSTMENT, источник BazonSync),
 * а не прямой записью — история движения и отчёты остаются целыми.
 */

import "server-only";

import { createHash } from "node:crypto";
import { recordMovement, binsForItem, type DbClientPort } from "@/lib/wms/public";
import { TENANT_KEY, defaultWarehouseId } from "@/lib/wms-host";
import { slugify } from "@/lib/slug";
import { nextUsedSku, duplicateNewPartWhere } from "@/lib/part-sku";
import { oemKey } from "@/lib/part-reference";
import { BazonError, type BazonTransport, type BazonTokens } from "./client";
import { BazonSession } from "./session";
import { parseCharDictionary } from "./fields";
import { settleWriteOffs } from "@/lib/fulfillment/external-stock";
import { applyDonorFitments, type FitmentStats } from "@/lib/parts/donor-fitment-sync";
import {
  parseProductsPage,
  parseSettings,
  parseStorages,
  planProduct,
  type BazonSettings,
  type IssueKind,
  type PlannedPart,
} from "./catalog";

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
type Db = any;

export const PAGE_SIZE = 500;
const MAX_PAGES = 400;
export const LEASE_MS = 15 * 60_000;
export const SYNC_SOURCE_TYPE = "BazonSync";
/** Больше этой доли связанных товаров «пропало» за проход — не снимаем, а зовём человека. */
const MASS_DISAPPEARANCE_SHARE = 0.2;
const MASS_DISAPPEARANCE_MIN = 5;
const SAMPLE_LIMIT = 40;
const RUN_RETENTION_MS = 14 * 24 * 60 * 60_000;

export interface SyncStats {
  pages: number;
  received: number;
  parts: number;
  skippedNotPart: number;
  skippedConditionUnset: number;
  rejected: number;
  unchanged: number;
  created: number;
  adopted: number;
  updated: number;
  stockChanged: number;
  hidden: number;
  missing: number;
  issues: number;
  sellable: number;
  /** Совместимость по донору (только рабочий режим). */
  fitment?: FitmentStats;
  sample: Array<{ externalId: string; name: string; action: string; changes: string[] }>;
}

function emptyStats(): SyncStats {
  return {
    pages: 0,
    received: 0,
    parts: 0,
    skippedNotPart: 0,
    skippedConditionUnset: 0,
    rejected: 0,
    unchanged: 0,
    created: 0,
    adopted: 0,
    updated: 0,
    stockChanged: 0,
    hidden: 0,
    missing: 0,
    issues: 0,
    sellable: 0,
    sample: [],
  };
}

export function fingerprint(p: PlannedPart): string {
  return createHash("sha1")
    .update(
      JSON.stringify([
        p.article, p.condition, p.name, p.description, p.conditionNote, p.originNote, p.price, p.photos, p.stock, p.sellable,
        p.attributes, p.videoUrl,
      ]),
    )
    .digest("hex");
}

/** Backoff после неудачного прохода: 1, 2, 4 … мин, потолок — час, ±20 %. */
export function backoffMs(failures: number, random = Math.random): number {
  const base = Math.min(60, 2 ** Math.max(0, failures - 1)) * 60_000;
  return Math.round(base * (0.8 + random() * 0.4));
}

export interface SyncContext {
  db: Db;
  transport: BazonTransport;
  vaultKey: Buffer;
  leaseOwner: string;
  now?: () => Date;
}

interface LinkRow {
  id: string;
  localId: string;
  externalId: string;
  status: string;
  applied: Record<string, unknown> | null;
}

/** Скрытая человеком проблема не возвращается раньше этого срока, даже если повторяется. */
const ISSUE_SNOOZE_MS = 24 * 60 * 60_000;

async function upsertIssue(db: Db, connectionId: string, kind: IssueKind, externalId: string, message: string, now: Date): Promise<void> {
  const where = { connectionId_kind_externalId: { connectionId, kind, externalId } };
  const existing = (await db.integrationIssue.findUnique({ where, select: { status: true, resolvedAt: true } })) as
    | { status: string; resolvedAt: Date | null }
    | null;
  if (!existing) {
    await db.integrationIssue.create({ data: { connectionId, kind, externalId, message: message.slice(0, 1000), lastSeenAt: now } });
    return;
  }
  const reopen =
    existing.status === "OPEN" || !existing.resolvedAt || now.getTime() - existing.resolvedAt.getTime() > ISSUE_SNOOZE_MS;
  await db.integrationIssue.update({
    where,
    data: {
      message: message.slice(0, 1000),
      lastSeenAt: now,
      occurrences: { increment: 1 },
      ...(reopen ? { status: "OPEN", resolvedAt: null } : {}),
    },
  });
}

function partSlug(article: string, name: string, externalId: string): string {
  return `${slugify(`${article}-${name}`).slice(0, 64)}-bz${externalId}`.replace(/-+/g, "-").replace(/^-/, "");
}

/** Рабочий режим выключили, пока шёл проход. */
class SyncStopped extends Error {}

/**
 * Каждая запись прохода подтверждает, что рабочий режим ещё включён, и держит
 * это до конца своей транзакции. Без проверки проход, начатый до отключения,
 * ещё минуты переписывал бы остатки, которыми уже распоряжается наш склад.
 */
async function assertStillApplying(tx: Db, connectionId: string): Promise<void> {
  const rows = (await tx.$queryRaw`
    SELECT mode::text AS mode FROM "IntegrationConnection" WHERE id = ${connectionId} FOR SHARE
  `) as Array<{ mode: string }>;
  if (rows[0]?.mode !== "READ_APPLY") throw new SyncStopped();
}

/** Привести остаток товара к цели через журнал склада. Возвращает дельту или null, если пропущено. */
async function convergeStock(
  tx: Db,
  ctx: { partId: string; target: number; runId: string; externalId: string; connectionId: string; now: Date },
): Promise<{ delta: number } | { blocked: true }> {
  const warehouseId = await defaultWarehouseId(tx as DbClientPort);
  // Строка остатка под замком: оформление заказа (брони) и проход не
  // пересекаются на одном товаре.
  const locked = (await tx.$queryRaw`
    SELECT quantity FROM "StockItem"
    WHERE "partId" = ${ctx.partId} AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `) as Array<{ quantity: number }>;
  const current = locked[0]?.quantity ?? 0;
  const delta = ctx.target - current;
  if (delta === 0) return { delta: 0 };
  const { placed } = await binsForItem(tx as DbClientPort, ctx.partId, warehouseId, TENANT_KEY);
  if (ctx.target < placed) return { blocked: true };
  await recordMovement(tx as DbClientPort, {
    item: { itemId: ctx.partId, warehouseId },
    reason: "ADJUSTMENT",
    qty: delta,
    source: { type: SYNC_SOURCE_TYPE, id: `${ctx.runId}:${ctx.externalId}` },
    note: "Синхронизация с Bazon",
    tenantKey: TENANT_KEY,
  });
  if (delta < 0) await settleWriteOffs(tx, { partId: ctx.partId, warehouseId, decrease: -delta, quantity: ctx.target });
  return { delta };
}

interface ApplyOutcome {
  action: "created" | "adopted" | "updated" | "unchanged" | "issue";
  stockDelta: number;
  changes: string[];
}

/** Поле, которое после заведения можно править у нас: обновляем, только если у нас его не трогали. */
function ownedByUsAfterCreate(current: string | null, lastApplied: unknown, incoming: string | null): string | null | undefined {
  if (lastApplied === undefined) return incoming; // ещё ни разу не применяли (принятый товар)
  if ((current ?? null) !== ((lastApplied as string | null) ?? null)) return undefined; // правили у нас
  return current === incoming ? undefined : incoming;
}

async function applyOne(
  db: Db,
  plan: PlannedPart,
  link: LinkRow | null,
  ctx: { connectionId: string; runId: string; now: Date; apply: boolean },
): Promise<ApplyOutcome | { issue: IssueKind; message: string }> {
  const hash = fingerprint(plan);

  if (link) {
    const part = (await db.part.findUnique({
      where: { id: link.localId },
      select: {
        id: true, name: true, description: true, condition: true, price: true, article: true, sku: true,
        photos: true, conditionNote: true, originNote: true, isActive: true, attributes: true, videoUrl: true,
      },
    })) as Record<string, any> | null;
    if (part) {
      if (part.condition !== plan.condition) {
        return { issue: "CONDITION_CHANGED", message: `В Bazon состояние стало ${plan.condition}, у нас ${part.condition} — товар не обновлён, нужен разбор` };
      }
      const applied = (link.applied ?? {}) as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      const changes: string[] = [];
      if (plan.price !== null && plan.price !== part.price) {
        data.price = plan.price;
        changes.push(`цена ${part.price} → ${plan.price}`);
      }
      if (plan.article !== part.article) {
        data.article = plan.article;
        if (plan.condition === "NEW") data.sku = plan.sku;
        changes.push(`артикул ${part.article} → ${plan.article}`);
      }
      if (JSON.stringify(plan.photos) !== JSON.stringify(part.photos ?? [])) {
        data.photos = plan.photos;
        changes.push(`фото ${(part.photos ?? []).length} → ${plan.photos.length}`);
      }
      if ((plan.conditionNote ?? null) !== (part.conditionNote ?? null)) data.conditionNote = plan.conditionNote;
      if ((plan.originNote ?? null) !== (part.originNote ?? null)) data.originNote = plan.originNote;
      if (JSON.stringify(plan.attributes) !== JSON.stringify(part.attributes ?? [])) {
        data.attributes = plan.attributes;
        changes.push("характеристики");
      }
      if ((plan.videoUrl ?? null) !== (part.videoUrl ?? null)) {
        data.videoUrl = plan.videoUrl;
        changes.push(plan.videoUrl ? "видео" : "видео убрано");
      }
      if (plan.sellable !== part.isActive) {
        data.isActive = plan.sellable;
        changes.push(plan.sellable ? "показан на витрине" : "снят с витрины");
      }
      const name = ownedByUsAfterCreate(part.name, applied.name, plan.name);
      if (name !== undefined && name !== null) {
        data.name = name;
        changes.push("название");
      }
      const description = ownedByUsAfterCreate(part.description ?? null, applied.description, plan.description);
      if (description !== undefined) {
        data.description = description;
        if (description !== (part.description ?? null)) changes.push("описание");
      }

      if (!ctx.apply) {
        return { action: changes.length ? "updated" : "unchanged", stockDelta: 0, changes };
      }
      let stockDelta = 0;
      let blocked = false;
      await db.$transaction(async (tx: Db) => {
        await assertStillApplying(tx, ctx.connectionId);
        if (Object.keys(data).length) await tx.part.update({ where: { id: part.id }, data });
        const r = await convergeStock(tx, { partId: part.id, target: plan.stock, runId: ctx.runId, externalId: plan.externalId, connectionId: ctx.connectionId, now: ctx.now });
        if ("blocked" in r) blocked = true;
        else stockDelta = r.delta;
        await tx.externalLink.update({
          where: { id: link.id },
          data: {
            status: "ACTIVE",
            lastSeenAt: ctx.now,
            applied: {
              hash: blocked ? null : hash,
              name: name ?? applied.name ?? part.name,
              description: description !== undefined ? description : (applied.description ?? part.description ?? null),
            },
          },
        });
      });
      if (blocked) return { issue: "BINS_EXCEED_STOCK", message: "Товар разложен по ячейкам больше, чем остаток в Bazon — остаток не изменён" };
      if (stockDelta) changes.push(`остаток ${stockDelta > 0 ? "+" : ""}${stockDelta}`);
      return { action: changes.length ? "updated" : "unchanged", stockDelta, changes };
    }
    // Товар у нас удалён, связь осиротела — заведём заново.
    if (ctx.apply) await db.externalLink.delete({ where: { id: link.id } });
  }

  // Новый для нас товар: сначала пробуем принять существующую НОВУЮ карточку
  // с тем же артикулом (сохраняет адрес страницы и SEO), иначе заводим.
  let adoptId: string | null = null;
  if (plan.condition === "NEW") {
    const existing = (await db.part.findFirst({
      where: duplicateNewPartWhere(plan.article, plan.sku),
      select: { id: true },
    })) as { id: string } | null;
    if (existing) {
      const taken = (await db.externalLink.findFirst({
        where: { entityType: "PART", localId: existing.id },
        select: { externalId: true },
      })) as { externalId: string } | null;
      if (taken) {
        return { issue: "DUPLICATE_NEW_ARTICLE", message: `Новый товар с артикулом ${plan.article} уже связан с товаром Bazon ${taken.externalId}` };
      }
      adoptId = existing.id;
    }
  }

  if (!ctx.apply) {
    return { action: adoptId ? "adopted" : "created", stockDelta: plan.stock, changes: [`остаток ${plan.stock}`, `цена ${plan.price ?? "—"}`] };
  }
  if (plan.price === null && !adoptId) {
    return { issue: "PRICE_FRACTIONAL", message: "Цена с копейками — товар не заведён" };
  }

  let stockDelta = 0;
  let blocked = false;
  await db.$transaction(async (tx: Db) => {
    await assertStillApplying(tx, ctx.connectionId);
    let partId: string;
    const common = {
      article: plan.article,
      condition: plan.condition,
      name: plan.name,
      description: plan.description,
      conditionNote: plan.conditionNote,
      originNote: plan.originNote,
      attributes: plan.attributes,
      videoUrl: plan.videoUrl,
      photos: plan.photos,
      isActive: plan.sellable,
      ...(plan.price !== null ? { price: plan.price } : {}),
    };
    if (adoptId) {
      await tx.part.update({ where: { id: adoptId }, data: { ...common, sku: plan.sku } });
      partId = adoptId;
    } else {
      let sku = plan.sku;
      if (plan.condition !== "NEW") {
        const siblings = (await tx.part.findMany({
          where: { sku: { startsWith: `${plan.sku}-U` } },
          select: { sku: true },
        })) as Array<{ sku: string }>;
        sku = nextUsedSku(plan.article, siblings.map((s) => s.sku));
      }
      const ref = plan.oem
        ? ((await tx.partReference.findUnique({ where: { oem: oemKey(plan.oem) }, select: { id: true } })) as { id: string } | null)
        : null;
      const created = (await tx.part.create({
        data: {
          ...common,
          price: plan.price ?? 0,
          sku,
          slug: partSlug(plan.article, plan.name, plan.externalId),
          isOEM: Boolean(plan.oem),
          referenceId: ref?.id ?? null,
        },
        select: { id: true },
      })) as { id: string };
      partId = created.id;
    }
    const warehouseId = await defaultWarehouseId(tx as DbClientPort);
    const si = await tx.stockItem.findUnique({ where: { partId_warehouseId: { partId, warehouseId } }, select: { id: true } });
    if (!si) await tx.stockItem.create({ data: { partId, quantity: 0, tenantKey: TENANT_KEY, warehouseId } });
    const r = await convergeStock(tx, { partId, target: plan.stock, runId: ctx.runId, externalId: plan.externalId, connectionId: ctx.connectionId, now: ctx.now });
    if ("blocked" in r) blocked = true;
    else stockDelta = r.delta;
    await tx.externalLink.create({
      data: {
        connectionId: ctx.connectionId,
        entityType: "PART",
        localId: partId,
        externalId: plan.externalId,
        status: "ACTIVE",
        lastSeenAt: ctx.now,
        applied: { hash: blocked ? null : hash, name: plan.name, description: plan.description },
      },
    });
  });
  if (blocked) return { issue: "BINS_EXCEED_STOCK", message: "Принятый товар разложен по ячейкам больше, чем остаток в Bazon — остаток не изменён" };
  return { action: adoptId ? "adopted" : "created", stockDelta, changes: [`остаток ${plan.stock}`] };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

/** Снять с витрины товары, которых больше нет в выдаче Bazon (архив, удаление). */
async function handleMissing(
  db: Db,
  ctx: { connectionId: string; runId: string; now: Date; apply: boolean; seen: Set<string> },
  stats: SyncStats,
): Promise<void> {
  const active = (await db.externalLink.findMany({
    where: { connectionId: ctx.connectionId, entityType: "PART", status: "ACTIVE" },
    select: { id: true, localId: true, externalId: true, applied: true },
  })) as Array<{ id: string; localId: string; externalId: string; applied: Record<string, unknown> | null }>;
  const gone = active.filter((l) => !ctx.seen.has(l.externalId));
  stats.missing = gone.length;
  if (!gone.length) return;
  if (gone.length >= MASS_DISAPPEARANCE_MIN && gone.length > active.length * MASS_DISAPPEARANCE_SHARE) {
    await upsertIssue(
      db, ctx.connectionId, "MASS_DISAPPEARANCE", "",
      `За один проход из Bazon пропало ${gone.length} из ${active.length} товаров — с витрины не сняты. Проверьте склады и права API-пользователя, затем запустите синхронизацию`,
      ctx.now,
    );
    stats.issues += 1;
    return;
  }
  if (!ctx.apply) return;
  for (const l of gone) {
    await db.$transaction(async (tx: Db) => {
      await assertStillApplying(tx, ctx.connectionId);
      await tx.part.updateMany({ where: { id: l.localId }, data: { isActive: false } });
      await convergeStock(tx, { partId: l.localId, target: 0, runId: ctx.runId, externalId: l.externalId, connectionId: ctx.connectionId, now: ctx.now });
      // Отпечаток сбрасываем (при возвращении товар применится целиком), а
      // последние значения названия и описания храним: правки у нас не
      // должны перетереться, когда товар вернётся из архива.
      await tx.externalLink.update({ where: { id: l.id }, data: { status: "MISSING", applied: { ...(l.applied ?? {}), hash: null } } });
    });
  }
}

export type SyncResult =
  | { status: "skipped"; reason: "OFF" | "BUSY" | "NOT_DUE" | "NO_CONNECTION" }
  | { status: "ok"; runId: string; stats: SyncStats }
  | { status: "failed"; runId: string | null; errorCode: string };

/**
 * Один проход для подключения. Захватывает lease; если занят — выходит.
 * Никогда не бросает: ошибка фиксируется в подключении и журнале проходов.
 */
export async function runBazonSync(ctx: SyncContext, connectionId: string): Promise<SyncResult> {
  const now = ctx.now ?? (() => new Date());
  const { db } = ctx;
  const startedAt = now();

  const conn = (await db.integrationConnection.findUnique({ where: { id: connectionId } })) as Record<string, any> | null;
  if (!conn) return { status: "skipped", reason: "NO_CONNECTION" };
  if (conn.mode !== "SHADOW" && conn.mode !== "READ_APPLY") return { status: "skipped", reason: "OFF" };

  const grabbed = await db.integrationConnection.updateMany({
    where: { id: connectionId, OR: [{ leaseUntil: null }, { leaseUntil: { lt: startedAt } }] },
    data: { leaseOwner: ctx.leaseOwner, leaseUntil: new Date(startedAt.getTime() + LEASE_MS), lastSyncStartedAt: startedAt },
  });
  if (!grabbed.count) return { status: "skipped", reason: "BUSY" };

  const apply = conn.mode === "READ_APPLY";
  const stats = emptyStats();
  let runId: string | null = null;
  try {
    const run = (await db.integrationRun.create({ data: { connectionId, mode: conn.mode, startedAt } , select: { id: true } })) as { id: string };
    runId = run.id;

    const settings: BazonSettings = parseSettings(conn.settings);
    const session = new BazonSession({ ...ctx.transport, apiBaseUrl: settings.apiBaseUrl }, ctx.vaultKey, conn as any, {
      saveTokens: async (tokens: BazonTokens, sealed, loggedInAt) => {
        await db.integrationConnection.update({
          where: { id: connectionId },
          data: { ...sealed, accessExpiresAt: tokens.accessExpiresAt, ...(loggedInAt ? { lastLoginAt: loggedInAt } : {}) },
        });
      },
    });

    // Склады: сохраняем список для админки, выбранные — проверяем.
    const storages = parseStorages(await session.get("/getStorages", { limit: 500 }));
    const known = new Set(storages.map((s) => s.id));
    let storageIds = settings.storageIds ?? storages.filter((s) => !s.isHidden).map((s) => s.id);
    const lost = storageIds.filter((id) => !known.has(id));
    if (lost.length) {
      await upsertIssue(db, connectionId, "STORAGE_MISSING", "", `Выбранные склады Bazon не найдены: ${lost.join(", ")} — их остаток не учитывается`, now());
      stats.issues += 1;
      storageIds = storageIds.filter((id) => known.has(id));
    }
    // Словарь характеристик: подписи полей и расшифровка ключей справочников.
    const dictionary = parseCharDictionary(await session.get("/getCategoryChars", { category_id: 1 }));
    const conditionNames = new Map(dictionary.get("used")?.values ?? []);
    const fieldDefs = [...dictionary.values()].map((d) => ({ key: d.key, label: d.label }));
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: { settings: { ...(conn.settings ?? {}), storages, fieldDefs } },
    });
    const effective: BazonSettings = { ...settings, storageIds };
    const seenFields = new Set<string>();

    const seen = new Set<string>();
    let minId = 1;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await session.get("/getProducts", {
        category_id: 1,
        with: ["chars_full"],
        order_by: "id",
        order: "asc",
        min_id: minId,
        limit: PAGE_SIZE,
      });
      const parsed = parseProductsPage(body);
      stats.pages += 1;
      stats.received += parsed.received;
      stats.rejected += parsed.rejected;

      const ids = parsed.products.map((p) => String(p.id));
      const links = ids.length
        ? ((await db.externalLink.findMany({
            where: { connectionId, entityType: "PART", externalId: { in: ids } },
            select: { id: true, localId: true, externalId: true, status: true, applied: true },
          })) as LinkRow[])
        : [];
      const linkByExt = new Map(links.map((l) => [l.externalId, l]));
      const stockRows = links.length
        ? ((await db.stockItem.findMany({
            where: { partId: { in: links.map((l) => l.localId) }, warehouseId: await defaultWarehouseId(db as DbClientPort) },
            select: { partId: true, quantity: true, part: { select: { isActive: true } } },
          })) as Array<{ partId: string; quantity: number; part: { isActive: boolean } }>)
        : [];
      const stockByPart = new Map(stockRows.map((s) => [s.partId, s]));

      for (const product of parsed.products) {
        for (const k of Object.keys(product.fields)) if (seenFields.size < 300) seenFields.add(k);
        const planned = planProduct(product, { settings: effective, conditionNames, dictionary });
        if (planned.kind === "skip") {
          if (planned.reason === "NOT_A_PART") stats.skippedNotPart += 1;
          else stats.skippedConditionUnset += 1;
          continue;
        }
        const externalId = String(product.id);
        if (planned.kind === "issue") {
          await upsertIssue(db, connectionId, planned.issue, externalId, planned.message, now());
          stats.issues += 1;
          continue;
        }
        stats.parts += 1;
        seen.add(externalId);
        const plan = planned.part;
        if (plan.sellable) stats.sellable += 1;
        for (const w of planned.warnings) {
          await upsertIssue(db, connectionId, w.kind, externalId, w.message, now());
          stats.issues += 1;
        }

        const link = linkByExt.get(externalId) ?? null;
        const local = link ? stockByPart.get(link.localId) : undefined;
        if (
          link &&
          link.status === "ACTIVE" &&
          (link.applied as { hash?: unknown } | null)?.hash === fingerprint(plan) &&
          local &&
          local.quantity === plan.stock &&
          local.part.isActive === plan.sellable
        ) {
          stats.unchanged += 1;
          continue;
        }

        try {
          const outcome = await applyOne(db, plan, link, { connectionId, runId, now: now(), apply });
          if ("issue" in outcome) {
            await upsertIssue(db, connectionId, outcome.issue, externalId, outcome.message, now());
            stats.issues += 1;
            continue;
          }
          if (outcome.action !== "unchanged" && outcome.action !== "issue") stats[outcome.action] += 1;
          else stats.unchanged += 1;
          const stockChanged = outcome.stockDelta !== 0 || (!link && plan.stock !== 0);
          if (stockChanged) stats.stockChanged += 1;
          if (!plan.sellable && link && local?.part.isActive) stats.hidden += 1;
          if (outcome.changes.length && stats.sample.length < SAMPLE_LIMIT) {
            stats.sample.push({ externalId, name: plan.name.slice(0, 80), action: outcome.action, changes: outcome.changes.slice(0, 6) });
          }
        } catch (err) {
          if (err instanceof SyncStopped) throw err;
          const code = isUniqueViolation(err) ? "UNIQUE" : err instanceof Error ? err.name : "Error";
          await upsertIssue(db, connectionId, "WRITE_FAILED", externalId, `Не удалось применить товар (${code})`, now());
          stats.issues += 1;
        }
      }

      // Lease продлеваем на каждой странице: большой каталог дольше LEASE_MS.
      await db.integrationConnection.updateMany({
        where: { id: connectionId, leaseOwner: ctx.leaseOwner },
        data: { leaseUntil: new Date(now().getTime() + LEASE_MS) },
      });

      if (parsed.received < PAGE_SIZE) break;
      if (parsed.maxId < minId) throw new BazonError("INVALID", 200, "PAGINATION", "Bazon вернул страницу без продвижения по id");
      minId = parsed.maxId + 1;
      if (page === MAX_PAGES - 1) throw new BazonError("INVALID", 200, "TOO_MANY_PAGES", "Каталог больше предела прохода");
    }

    // Только после ПОЛНОГО прохода: на оборванном мы сняли бы с витрины всё,
    // что не успели прочитать.
    await handleMissing(db, { connectionId, runId, now: now(), apply, seen }, stats);

    // Совместимость по донору: донор → справочник кузовов → фильтр по машине.
    // Сбой здесь не должен ронять проход — цены и остатки уже применены.
    if (apply) {
      try {
        stats.fitment = await applyDonorFitments(db);
      } catch (err) {
        const code = err instanceof Error ? err.name : "Error";
        await upsertIssue(db, connectionId, "FITMENT_FAILED", "", `Не удалось пересчитать совместимость по донору (${code})`, now());
        stats.issues += 1;
      }
    }

    const finishedAt = now();
    await db.integrationRun.update({ where: { id: runId }, data: { status: "OK", finishedAt, stats } });
    // Поля, замеченные в товарах, — для списка в админке. Настройки перечитываем:
    // за время прохода владелец мог их сохранить, затирать нельзя.
    const fresh = (await db.integrationConnection.findUnique({ where: { id: connectionId }, select: { settings: true } })) as {
      settings: Record<string, unknown> | null;
    } | null;
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: {
        settings: { ...(fresh?.settings ?? {}), seenFields: [...seenFields].sort() },
        lastSyncFinishedAt: finishedAt,
        lastSuccessAt: finishedAt,
        ...(apply ? {} : { lastShadowSuccessAt: finishedAt }),
        lastErrorCode: null,
        consecutiveFailures: 0,
        nextAttemptAt: null,
        syncRequestedAt: null,
      },
    });
    await db.integrationRun.deleteMany({ where: { connectionId, startedAt: { lt: new Date(finishedAt.getTime() - RUN_RETENTION_MS) } } });
    console.info("bazon.sync.ok", { mode: conn.mode, pages: stats.pages, parts: stats.parts, changed: stats.created + stats.adopted + stats.updated, issues: stats.issues });
    return { status: "ok", runId, stats };
  } catch (err) {
    if (err instanceof SyncStopped) {
      // Не сбой: проход остановил человек. Уже применённое остаётся.
      if (runId) await db.integrationRun.update({ where: { id: runId }, data: { status: "STOPPED", finishedAt: now(), stats } }).catch(() => {});
      return { status: "skipped", reason: "OFF" };
    }
    const errorCode = err instanceof BazonError ? err.publicCode : err instanceof Error ? `INTERNAL:${err.name}` : "INTERNAL";
    const failures = (conn.consecutiveFailures ?? 0) + 1;
    const finishedAt = now();
    // Сбой входа повторять часто бессмысленно и вредно (Bazon режет входы).
    const delay = err instanceof BazonError && err.kind === "AUTH" ? Math.max(backoffMs(failures), 30 * 60_000) : backoffMs(failures);
    if (runId) {
      await db.integrationRun.update({ where: { id: runId }, data: { status: "FAILED", finishedAt, errorCode, stats } }).catch(() => {});
    }
    await db.integrationConnection.update({
      where: { id: connectionId },
      data: {
        lastSyncFinishedAt: finishedAt,
        lastErrorCode: errorCode,
        lastErrorAt: finishedAt,
        consecutiveFailures: failures,
        nextAttemptAt: new Date(finishedAt.getTime() + delay),
        syncRequestedAt: null,
      },
    }).catch(() => {});
    console.error("bazon.sync.failed", { errorCode, failures });
    return { status: "failed", runId, errorCode };
  } finally {
    await db.integrationConnection
      .updateMany({ where: { id: connectionId, leaseOwner: ctx.leaseOwner }, data: { leaseOwner: null, leaseUntil: null } })
      .catch(() => {});
  }
}
