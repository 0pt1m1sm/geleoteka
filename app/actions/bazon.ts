"use server";

/**
 * Управление подключением к Bazon из админки (/admin/settings/bazon).
 *
 * Доступ — разрешение «Настройки» (settings.manage). Секреты только
 * принимаются: ни одно действие не возвращает логин-пароль или токены.
 * Каждое изменение — в журнал действий.
 */

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/authz";
import { recordAudit } from "@/lib/audit";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { resolveVaultKey } from "@/lib/integrations/vault";
import { BazonError, bazonRevoke, isAllowedBazonUrl } from "@/lib/integrations/bazon/client";
import { BazonSession, sealCredentials } from "@/lib/integrations/bazon/session";
import {
  DEFAULT_BAZON_API_BASE_URL,
  parseProductsPage,
  parseSettings,
  parseStorages,
  type BazonStorage,
} from "@/lib/integrations/bazon/catalog";
import { parseCharDictionary } from "@/lib/integrations/bazon/fields";
import { changeBazonMode, type ModeChange } from "@/lib/integrations/bazon/mode";
import { confirmWriteOff } from "@/lib/stock/holds";
import { requireRole } from "@/lib/auth";
import { PROCESS_LEASE_OWNER, bazonTransport, loadBazonConnection } from "@/lib/integrations/bazon/runtime";
import { runTrialSale, withBazonLease, type TrialResult } from "@/lib/integrations/bazon/sales";
import { normalizeOem } from "@/lib/part-reference";

const PAGE = "/admin/settings/bazon";
const MODES = ["OFF", "SHADOW", "READ_APPLY", "PAUSED"] as const;
type Mode = (typeof MODES)[number];

export interface BazonActionState {
  error: string | null;
  message?: string | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */

async function ensureConnection(db: any): Promise<Record<string, any>> {
  const existing = await loadBazonConnection(db);
  if (existing) return existing;
  return (await db.integrationConnection.create({
    data: { provider: "BAZON", mode: "OFF", settings: { apiBaseUrl: DEFAULT_BAZON_API_BASE_URL } },
  })) as Record<string, any>;
}

function explain(err: unknown): string {
  if (err instanceof BazonError) {
    if (err.code === "LOGIN_COOLDOWN") return "Вход в Bazon был недавно — повторите через 10 минут (частые входы Bazon блокирует)";
    if (err.code === "NO_CREDENTIALS") return "Сначала сохраните логин и пароль API-пользователя";
    if (err.kind === "AUTH") return "Bazon не принял логин или пароль API-пользователя";
    if (err.kind === "FORBIDDEN") return "У API-пользователя Bazon нет прав на чтение каталога и складов";
    if (err.kind === "RATE_LIMIT") return "Bazon просит сделать паузу (слишком много запросов) — повторите позже";
    if (err.kind === "TRANSIENT") return "Bazon сейчас не отвечает — повторите позже";
    return `Bazon ответил неожиданно (${err.publicCode})`;
  }
  return "Не удалось выполнить проверку";
}

export async function saveBazonCredentials(_prev: BazonActionState | null, formData: FormData): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const login = String(formData.get("login") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const apiBaseUrl = String(formData.get("apiBaseUrl") ?? "").trim() || DEFAULT_BAZON_API_BASE_URL;
  if (!login || !password) return { error: "Введите логин и пароль API-пользователя Bazon" };
  if (login.length > 200 || password.length > 500) return { error: "Слишком длинный логин или пароль" };
  if (!isAllowedBazonUrl(apiBaseUrl) && !(process.env.NODE_ENV !== "production" && process.env.BAZON_DEV_ALLOW_ANY_URL === "1")) {
    return { error: "Адрес должен быть вида https://<компания>.baz-on.ru/external-api/v2" };
  }

  const conn = await ensureConnection(db);
  const key = resolveVaultKey();
  await db.integrationConnection.update({
    where: { id: conn.id },
    data: {
      credentialsEnc: sealCredentials(key, conn as { id: string; tenantId: string }, { login, password }),
      // Новые учётные данные — старые токены бесполезны, вход разрешён сразу.
      accessTokenEnc: null,
      refreshTokenEnc: null,
      accessExpiresAt: null,
      lastLoginAt: null,
      lastErrorCode: null,
      consecutiveFailures: 0,
      nextAttemptAt: null,
      // Другая учётная запись — другие права: пробу проводят заново.
      salesEnabled: false,
      salesTrialAt: null,
      settings: { ...(conn.settings ?? {}), apiBaseUrl, login },
    },
  });
  await recordAudit({
    actor: session,
    action: "integration.credentials_update",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
    metadata: { login, apiBaseUrl },
  });
  revalidatePath(PAGE);
  return { error: null, message: "Сохранено. Нажмите «Проверить подключение»." };
}

export interface BazonTestResult {
  ok: boolean;
  message: string;
  storages?: BazonStorage[];
  products?: number;
  conditions?: string[];
}

export async function testBazonConnection(): Promise<BazonTestResult> {
  await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn?.credentialsEnc) return { ok: false, message: "Сначала сохраните логин и пароль API-пользователя" };

  // Те же правила, что у синхронизации: одна сессия Bazon на подключение.
  const now = new Date();
  const owner = `${PROCESS_LEASE_OWNER}:test`;
  const grabbed = await db.integrationConnection.updateMany({
    where: { id: conn.id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { leaseOwner: owner, leaseUntil: new Date(now.getTime() + 2 * 60_000) },
  });
  if (!grabbed.count) return { ok: false, message: "Сейчас идёт синхронизация — повторите через минуту" };

  try {
    const settings = parseSettings(conn.settings);
    const bz = new BazonSession(bazonTransport(settings.apiBaseUrl), resolveVaultKey(), conn as any, {
      saveTokens: async (tokens, sealed, loggedInAt) => {
        await db.integrationConnection.update({
          where: { id: conn.id },
          data: { ...sealed, accessExpiresAt: tokens.accessExpiresAt, ...(loggedInAt ? { lastLoginAt: loggedInAt } : {}) },
        });
      },
    });
    const storages = parseStorages(await bz.get("/getStorages", { limit: 500 }));
    const dictionary = parseCharDictionary(await bz.get("/getCategoryChars", { category_id: 1 }));
    const conditions = [...(dictionary.get("used")?.values.values() ?? [])];
    const fieldDefs = [...dictionary.values()].map((d) => ({ key: d.key, label: d.label }));
    const page = parseProductsPage(await bz.get("/getProducts", { category_id: 1, limit: 1 }));
    await db.integrationConnection.update({
      where: { id: conn.id },
      data: { settings: { ...(conn.settings ?? {}), storages, fieldDefs }, lastErrorCode: null },
    });
    revalidatePath(PAGE);
    return {
      ok: true,
      message: `Подключение работает: складов ${storages.length}, запчастей в каталоге ${page.found}`,
      storages,
      products: page.found,
      conditions,
    };
  } catch (err) {
    return { ok: false, message: explain(err) };
  } finally {
    await db.integrationConnection.updateMany({ where: { id: conn.id, leaseOwner: owner }, data: { leaseOwner: null, leaseUntil: null } });
  }
}

export async function saveBazonSettings(_prev: BazonActionState | null, formData: FormData): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn) return { error: "Сначала сохраните логин и пароль" };
  const known = parseSettings(conn.settings).storages.map((s) => s.id);
  const storageIds = formData
    .getAll("storageIds")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && known.includes(n));
  const showOutOfStock = formData.get("showOutOfStock") === "on";
  const nullConditionRaw = String(formData.get("nullCondition") ?? "SKIP");
  const nullCondition = ["SKIP", "NEW", "USED"].includes(nullConditionRaw) ? nullConditionRaw : "SKIP";
  if (known.length && !storageIds.length) return { error: "Выберите хотя бы один склад Bazon" };

  await db.integrationConnection.update({
    where: { id: conn.id },
    data: {
      settings: { ...(conn.settings ?? {}), storageIds, showOutOfStock, nullCondition },
      // Настройки меняют результат — пересчитать сразу, не ждать интервала.
      ...(conn.mode === "SHADOW" || conn.mode === "READ_APPLY" ? { syncRequestedAt: new Date() } : {}),
    },
  });
  await recordAudit({
    actor: session,
    action: "integration.settings_update",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
    metadata: { storageIds, showOutOfStock, nullCondition },
  });
  revalidatePath(PAGE);
  return { error: null, message: "Настройки сохранены" };
}

function takeoverText(change: ModeChange): string {
  if (!change.takeover) return "";
  const n = change.takeover.consumed;
  return ` Цены и остатки этих товаров теперь правятся на сайте, в карточке товара.${
    n ? ` Списано у нас отданных деталей, которые не успели списать в Bazon: ${n}.` : ""
  }`;
}

export async function setBazonMode(_prev: BazonActionState | null, formData: FormData): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn) return { error: "Сначала сохраните логин и пароль" };
  const mode = String(formData.get("mode") ?? "") as Mode;
  if (!MODES.includes(mode)) return { error: "Неизвестный режим" };
  if ((mode === "SHADOW" || mode === "READ_APPLY") && !conn.credentialsEnc) {
    return { error: "Сначала сохраните логин и пароль API-пользователя" };
  }
  // Применять к витрине — только после хотя бы одного успешного теневого
  // прохода: владелец должен увидеть, что изменится, до того как изменится.
  if (mode === "READ_APPLY" && !conn.lastShadowSuccessAt) {
    return { error: "Сначала включите тестовый режим и дождитесь успешного прохода — его отчёт покажет, что изменится на витрине" };
  }
  const change = await changeBazonMode(db, {
    connectionId: conn.id,
    to: mode,
    data: mode === "SHADOW" || mode === "READ_APPLY" ? { syncRequestedAt: new Date(), nextAttemptAt: null } : {},
  });
  await recordAudit({
    actor: session,
    action: "integration.mode_change",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
    metadata: { from: change.from, to: mode, ...(change.takeover ?? {}) },
  });
  revalidatePath(PAGE);
  return { error: null, message: `Режим изменён.${takeoverText(change)}` };
}

export interface BazonTrialState extends TrialResult {
  product: string | null;
}

/** Пробная сделка: создать на одну деталь, зарезервировать, отменить. */
export async function runBazonTrialSale(_prev: BazonTrialState | null, formData: FormData): Promise<BazonTrialState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  const no = (error: string, product: string | null = null): BazonTrialState => ({ ok: false, steps: [], error, product });
  if (!conn?.credentialsEnc || conn.mode !== "READ_APPLY") return no("Проба доступна в рабочем режиме Bazon");
  const query = String(formData.get("product") ?? "").trim().slice(0, 100);
  if (!query) return no("Укажите артикул детали или её номер в Bazon");

  const links = (await db.externalLink.findMany({
    where: { connectionId: conn.id, entityType: "PART", status: "ACTIVE" },
    select: { externalId: true, localId: true },
  })) as Array<{ externalId: string; localId: string }>;
  const byPart = new Map(links.map((l) => [l.localId, l.externalId]));
  const exact = links.find((l) => l.externalId === query);
  const matches = (await db.part.findMany({
    where: exact
      ? { id: exact.localId }
      : { OR: [{ article: { equals: query, mode: "insensitive" } }, { sku: { equals: normalizeOem(query), mode: "insensitive" } }] },
    select: { id: true, name: true },
    take: 50,
  })) as Array<{ id: string; name: string }>;
  const found = matches.flatMap((p) => (byPart.has(p.id) ? [{ name: p.name, externalId: byPart.get(p.id) as string }] : []));
  if (!found.length) return no("Среди товаров из Bazon такой детали нет");
  if (found.length > 1) {
    return no(`Деталей с таким артикулом несколько. Введите номер одной из них в Bazon: ${found.slice(0, 10).map((f) => f.externalId).join(", ")}`);
  }

  const product = `${found[0].name} (Bazon id ${found[0].externalId})`;
  const trialId = randomUUID();
  let result: TrialResult;
  try {
    const settings = parseSettings(conn.settings);
    const out = await withBazonLease(
      { db, transport: bazonTransport(settings.apiBaseUrl), vaultKey: resolveVaultKey(), leaseOwner: `${PROCESS_LEASE_OWNER}:trial` },
      conn,
      (api, s) => runTrialSale(api, { productId: Number(found[0].externalId), storageIds: s.storageIds, trialId, now: new Date() }),
    );
    if (out === "BUSY") return no("Сейчас идёт синхронизация — повторите через минуту", product);
    result = out;
  } catch (err) {
    result = { ok: false, steps: [], error: `${explain(err)}. Проверьте в Bazon, не осталось ли сделки «Проверка связи с сайтом»` };
  }
  if (result.ok) await db.integrationConnection.update({ where: { id: conn.id }, data: { salesTrialAt: new Date() } });
  await recordAudit({
    actor: session,
    action: "integration.trial_sale",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
    metadata: { productId: found[0].externalId, trialId, ok: result.ok, steps: result.steps, error: result.error },
  });
  revalidatePath(PAGE);
  return { ...result, product };
}

export async function setBazonSales(_prev: BazonActionState | null, formData: FormData): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn) return { error: "Сначала подключите Bazon" };
  const enabled = formData.get("enabled") === "1";
  if (enabled && !conn.salesTrialAt) return { error: "Сначала проведите пробную сделку" };
  await db.integrationConnection.update({ where: { id: conn.id }, data: { salesEnabled: enabled } });
  await recordAudit({
    actor: session,
    action: "integration.sales_toggle",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
    metadata: { enabled },
  });
  revalidatePath(PAGE);
  return {
    error: null,
    message: enabled ? "Новые заказы и согласованные сметы будут становиться сделками в Bazon" : "Новые заказы и сметы в Bazon больше не отправляются. Уже созданные сделки сайт доведёт до конца",
  };
}

export async function requestBazonSync(): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn || (conn.mode !== "SHADOW" && conn.mode !== "READ_APPLY")) {
    return { error: "Синхронизация выключена — выберите тестовый или рабочий режим" };
  }
  await db.integrationConnection.update({ where: { id: conn.id }, data: { syncRequestedAt: new Date(), nextAttemptAt: null } });
  await recordAudit({
    actor: session,
    action: "integration.sync_manual",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
  });
  revalidatePath(PAGE);
  return { error: null, message: "Синхронизация запустится в течение 15 секунд" };
}

export async function resolveBazonIssue(formData: FormData): Promise<void> {
  await requirePermission("settings.manage");
  const db = await tenantDb();
  const id = String(formData.get("issueId") ?? "");
  const all = formData.get("all") === "1";
  const conn = await loadBazonConnection(db);
  if (!conn) return;
  await db.integrationIssue.updateMany({
    where: { connectionId: conn.id, status: "OPEN", ...(all ? {} : { id }) },
    data: { status: "RESOLVED", resolvedAt: new Date() },
  });
  revalidatePath(PAGE);
}

export async function disconnectBazon(): Promise<BazonActionState> {
  const session = await requirePermission("settings.manage");
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn) return { error: null, message: "Подключения нет" };

  // Отзываем токены в Bazon (лучшее усилие) и стираем у себя всё секретное.
  // Товары, связи и история остаются: витрина замирает на последнем состоянии.
  try {
    if (conn.refreshTokenEnc) {
      const settings = parseSettings(conn.settings);
      const bz = new BazonSession(bazonTransport(settings.apiBaseUrl), resolveVaultKey(), conn as any, { saveTokens: async () => {} });
      const rt = bz.refreshToken;
      if (rt) await bazonRevoke(bazonTransport(settings.apiBaseUrl), rt);
    }
  } catch {
    // Отзыв не удался — токены всё равно стираем, Bazon сам их просрочит.
  }
  const change = await changeBazonMode(db, {
    connectionId: conn.id,
    to: "OFF",
    data: {
      credentialsEnc: null,
      accessTokenEnc: null,
      refreshTokenEnc: null,
      accessExpiresAt: null,
      syncRequestedAt: null,
      // Другая учётная запись — другие права: пробу проводят заново.
      salesEnabled: false,
      salesTrialAt: null,
    },
  });
  await recordAudit({
    actor: session,
    action: "integration.disconnect",
    targetType: "IntegrationConnection",
    targetId: conn.id,
    targetLabel: "Bazon",
  });
  revalidatePath(PAGE);
  return { error: null, message: `Отключено. Товары остались на витрине с последними данными.${takeoverText(change)}` };
}

/**
 * «Уже списано» в списке ожидающих списания. Доступ — у тех, кто закрывает
 * наряды и заказы, а не только у владельца настроек.
 */
export async function confirmBazonWriteOff(formData: FormData): Promise<void> {
  const session = await requireRole(["ADMIN", "MANAGER"]);
  const holdId = String(formData.get("holdId") ?? "");
  if (!holdId) return;
  const db = await tenantDb();
  const done = await db.$transaction((tx) => confirmWriteOff(tx, holdId));
  const conn = await loadBazonConnection(db);
  if (done && conn) {
    await recordAudit({
      actor: session,
      action: "integration.write_off_confirm",
      targetType: "IntegrationConnection",
      targetId: conn.id,
      targetLabel: "Bazon",
      metadata: { holdId },
    });
  }
  revalidatePath(PAGE);
  revalidatePath("/admin/orders");
}
