/**
 * Связка синхронизации Bazon с процессом сервера: транспорт, фоновый цикл,
 * загрузка подключения. Логика прохода — в sync.ts, здесь только «когда» и
 * «с чем».
 *
 * Цикл свой, отдельный от контура уведомлений (poll-worker): проход по
 * большому каталогу идёт минуты, и в общем цикле он задерживал бы приём
 * Telegram и рассылку.
 */

import "server-only";

import { randomUUID } from "node:crypto";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { resolveVaultKey } from "../vault";
import { isAllowedBazonUrl, type BazonTransport } from "./client";
import { parseSettings } from "./catalog";
import { runBazonSales } from "./sales";
import { runBazonSync, type SyncResult } from "./sync";

export const BAZON_AUTH_BASE_URL = "https://a.baz-on.ru";
/** Полный проход не чаще, чем раз в этот интервал. */
export const SYNC_INTERVAL_MS = 5 * 60_000;
const IDLE_POLL_MS = 60_000;
const ACTIVE_POLL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Владелец lease — этот процесс. При деплое старый и новый процессы не пересекутся. */
export const PROCESS_LEASE_OWNER = `bazon:${randomUUID()}`;

/**
 * Адреса Bazon. Подмена — только вне продакшена и только явным флагом: для
 * локальной проверки на поддельном Bazon. В проде адрес компании обязан быть
 * https на домене baz-on.ru.
 */
export function bazonTransport(apiBaseUrl: string, env: Record<string, string | undefined> = process.env): BazonTransport {
  const devOverride = env.NODE_ENV !== "production" && env.BAZON_DEV_ALLOW_ANY_URL === "1";
  const authBaseUrl = devOverride && env.BAZON_DEV_AUTH_URL ? env.BAZON_DEV_AUTH_URL : BAZON_AUTH_BASE_URL;
  if (!devOverride && !isAllowedBazonUrl(apiBaseUrl)) {
    throw new Error("Адрес Bazon должен быть https://<компания>.baz-on.ru/external-api/v2");
  }
  return { fetch: globalThis.fetch.bind(globalThis), apiBaseUrl, authBaseUrl, timeoutMs: REQUEST_TIMEOUT_MS };
}

export function integrationsDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INTEGRATIONS_DISABLED === "1";
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
export async function loadBazonConnection(db?: any): Promise<Record<string, any> | null> {
  const client = db ?? (await tenantDb());
  return (await client.integrationConnection.findFirst({ where: { provider: "BAZON" } })) as Record<string, any> | null;
}

/** Пора ли запускать проход. Чистая функция — проверяется тестом. */
export function isSyncDue(
  conn: {
    mode: string;
    syncRequestedAt: Date | null;
    lastSyncFinishedAt: Date | null;
    nextAttemptAt: Date | null;
  },
  now: Date,
): boolean {
  if (conn.mode !== "SHADOW" && conn.mode !== "READ_APPLY") return false;
  if (conn.syncRequestedAt) return true;
  if (conn.nextAttemptAt && conn.nextAttemptAt > now) return false;
  if (!conn.lastSyncFinishedAt) return true;
  return now.getTime() - conn.lastSyncFinishedAt.getTime() >= SYNC_INTERVAL_MS;
}

/** Один шаг цикла: проход, если пора. Возвращает паузу до следующего шага. */
export async function bazonWorkerStep(now = new Date()): Promise<{ delayMs: number; result: SyncResult | null }> {
  if (integrationsDisabled()) return { delayMs: IDLE_POLL_MS, result: null };
  const db = await tenantDb();
  const conn = await loadBazonConnection(db);
  if (!conn || (conn.mode !== "SHADOW" && conn.mode !== "READ_APPLY")) return { delayMs: IDLE_POLL_MS, result: null };
  const due = isSyncDue(conn as any, now);
  const settings = parseSettings(conn.settings);
  const deps = { db, transport: bazonTransport(settings.apiBaseUrl), vaultKey: resolveVaultKey(), leaseOwner: PROCESS_LEASE_OWNER };
  // Сделки — до прохода: он прибавляет к остатку то, что Bazon держит под наши заказы.
  if (due || !conn.nextAttemptAt || conn.nextAttemptAt <= now) await runBazonSales(deps, conn, { poll: due });
  if (!due) return { delayMs: ACTIVE_POLL_MS, result: null };
  const result = await runBazonSync(deps, conn.id);
  return { delayMs: ACTIVE_POLL_MS, result };
}

// Состояние цикла — на globalThis, а не в модуле: instrumentation.ts и
// страницы админки собираются в разные бандлы, и у каждого свой экземпляр
// модуля. Модульная переменная давала странице вечное «не запускался».
type WorkerState = {
  started: boolean;
  startedAt: Date | null;
  lastStepAt: Date | null;
  lastError: string | null;
};
const STATE_KEY = Symbol.for("geleoteka.bazon.worker");
const heartbeat: WorkerState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  started: false,
  startedAt: null,
  lastStepAt: null,
  lastError: null,
}) as WorkerState;

export function readBazonWorkerHeartbeat(): { startedAt: string | null; lastStepAt: string | null; lastError: string | null } {
  return {
    startedAt: heartbeat.startedAt?.toISOString() ?? null,
    lastStepAt: heartbeat.lastStepAt?.toISOString() ?? null,
    lastError: heartbeat.lastError,
  };
}

/** Запускается один раз на процесс из instrumentation.ts. */
export function startBazonWorker(): void {
  if (heartbeat.started) return;
  heartbeat.started = true;
  heartbeat.startedAt = new Date();
  void (async () => {
    // Дать серверу подняться и миграциям докатиться.
    await new Promise((r) => setTimeout(r, 20_000));
    for (;;) {
      let delayMs = IDLE_POLL_MS;
      try {
        delayMs = (await bazonWorkerStep()).delayMs;
        heartbeat.lastError = null;
      } catch (error) {
        // Цикл не имеет права умереть молча: только класс ошибки, без данных.
        heartbeat.lastError = error instanceof Error ? error.name : typeof error;
        console.error("bazon.worker.loop_exception", { name: heartbeat.lastError });
      }
      heartbeat.lastStepAt = new Date();
      await new Promise((r) => setTimeout(r, delayMs));
    }
  })();
}
