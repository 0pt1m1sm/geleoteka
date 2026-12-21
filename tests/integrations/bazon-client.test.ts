import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  BazonError,
  bazonGet,
  bazonLogin,
  bazonRefresh,
  buildQuery,
  isAllowedBazonUrl,
  type BazonTransport,
} from "@/lib/integrations/bazon/client";
import { BazonSession, LOGIN_COOLDOWN_MS, openCredentials, sealCredentials } from "@/lib/integrations/bazon/session";
import { encryptSecret, secretAad } from "@/lib/integrations/vault";
import { backoffMs } from "@/lib/integrations/bazon/sync";
import { isSyncDue, SYNC_INTERVAL_MS, bazonTransport } from "@/lib/integrations/bazon/runtime";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function transport(fetchImpl: (url: string, init: RequestInit) => Promise<Response>): BazonTransport {
  return {
    fetch: vi.fn(fetchImpl) as unknown as typeof fetch,
    apiBaseUrl: "https://geleoteka.baz-on.ru/external-api/v2",
    authBaseUrl: "https://a.baz-on.ru",
    timeoutMs: 1000,
  };
}

describe("HTTP-клиент Bazon", () => {
  it("массивы в запросе — через запятую (style=form, explode=false), пустое не передаётся", () => {
    expect(buildQuery({ ids: [1, 2, 3], with: ["chars_full"], limit: 500, min_id: undefined, x: null, e: [] })).toBe(
      "?ids=1%2C2%2C3&with=chars_full&limit=500",
    );
  });

  it("пускает только https на домене baz-on.ru", () => {
    expect(isAllowedBazonUrl("https://geleoteka.baz-on.ru/external-api/v2")).toBe(true);
    expect(isAllowedBazonUrl("http://geleoteka.baz-on.ru/external-api/v2")).toBe(false);
    expect(isAllowedBazonUrl("https://baz-on.ru.evil.com/")).toBe(false);
    expect(isAllowedBazonUrl("https://evilbaz-on.ru/")).toBe(false);
    expect(isAllowedBazonUrl("мусор")).toBe(false);
  });

  it("в проде адрес не из baz-on.ru отвергается даже с флагом разработки", () => {
    expect(() => bazonTransport("https://evil.example/api", { NODE_ENV: "production", BAZON_DEV_ALLOW_ANY_URL: "1" })).toThrow();
    expect(bazonTransport("http://127.0.0.1:4010/api", { NODE_ENV: "development", BAZON_DEV_ALLOW_ANY_URL: "1" }).apiBaseUrl).toBe(
      "http://127.0.0.1:4010/api",
    );
  });

  it("вход отправляет логин и пароль в теле и читает пару токенов", async () => {
    const t = transport(async (url, init) => {
      expect(url).toBe("https://a.baz-on.ru/login/user");
      expect(JSON.parse(String(init.body))).toEqual({ login: "c1_site", password: "p" });
      expect(init.redirect).toBe("error");
      return json(200, { success: true, AT: "at", RT: "rt", access_token_ttl: 900 });
    });
    const tokens = await bazonLogin(t, "c1_site", "p", 1_000);
    expect(tokens).toEqual({ accessToken: "at", refreshToken: "rt", accessExpiresAt: new Date(901_000) });
  });

  it("refresh с отказом 403 — это AUTH (токен аннулирован входом в другом месте)", async () => {
    const t = transport(async () => json(403, { success: false, error: "invalid_token" }));
    await expect(bazonRefresh(t, "old")).rejects.toMatchObject({ kind: "AUTH", status: 403 });
  });

  it("ошибки классифицируются, в сообщение не попадает тело ответа", async () => {
    const cases: Array<[number, string]> = [
      [401, "AUTH"],
      [403, "FORBIDDEN"],
      [429, "RATE_LIMIT"],
      [503, "TRANSIENT"],
      [422, "INVALID"],
    ];
    for (const [status, kind] of cases) {
      const t = transport(async () => json(status, { error: { code: "SOME_CODE", message: "секретная подробность" } }));
      const err = (await bazonGet(t, "at", "/getStorages").catch((e) => e)) as BazonError;
      expect(err).toBeInstanceOf(BazonError);
      expect(err.kind).toBe(kind);
      expect(err.code).toBe("SOME_CODE");
      expect(err.message).not.toContain("секретная");
    }
  });

  it("сетевой сбой и не-JSON — понятные ошибки", async () => {
    const down = transport(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(bazonGet(down, "at", "/x")).rejects.toMatchObject({ kind: "TRANSIENT", code: "NETWORK" });
    const html = transport(async () => new Response("<html>", { status: 200 }));
    await expect(bazonGet(html, "at", "/x")).rejects.toMatchObject({ kind: "INVALID", code: "NOT_JSON" });
  });
});

describe("сессия Bazon", () => {
  const key = randomBytes(32);
  const base = { id: "c1", tenantId: "t1" };
  const clock = (start: number) => {
    let now = start;
    return { now: () => now, sleep: async (ms: number) => void (now += ms), advance: (ms: number) => void (now += ms) };
  };

  function row(over: Record<string, unknown> = {}) {
    return {
      ...base,
      credentialsEnc: sealCredentials(key, base, { login: "c1_site", password: "p" }),
      accessTokenEnc: null,
      refreshTokenEnc: null,
      accessExpiresAt: null,
      lastLoginAt: null,
      ...over,
    };
  }

  it("учётные данные шифруются и открываются только своим подключением", () => {
    const r = row();
    expect(openCredentials(key, r)).toEqual({ login: "c1_site", password: "p" });
    expect(() => openCredentials(key, { ...r, id: "c2" })).toThrow();
  });

  it("без токенов входит по логину и сохраняет пару шифротекстом", async () => {
    const calls: string[] = [];
    const t = transport(async (url) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/login/user")) return json(200, { AT: "at1", RT: "rt1", access_token_ttl: 900 });
      return json(200, { storages: [] });
    });
    const saved: unknown[] = [];
    const s = new BazonSession(t, key, row(), { saveTokens: async (...a) => void saved.push(a) }, clock(10_000_000));
    await s.get("/getStorages");
    expect(calls).toEqual(["/login/user", "/external-api/v2/getStorages"]);
    const [tokens, sealed, loggedInAt] = saved[0] as [unknown, { accessTokenEnc: string; refreshTokenEnc: string }, Date];
    expect(tokens).toMatchObject({ accessToken: "at1" });
    expect(sealed.accessTokenEnc).not.toContain("at1");
    expect(loggedInAt).toBeInstanceOf(Date);
  });

  it("заранее обновляет пару, а при отказе refresh входит по логину", async () => {
    const c = clock(50_000_000);
    const calls: string[] = [];
    const t = transport(async (url) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/refresh/user")) return json(403, { error: "invalid_token" });
      if (url.endsWith("/login/user")) return json(200, { AT: "at2", RT: "rt2", access_token_ttl: 900 });
      return json(200, {});
    });
    const r = row({
      accessTokenEnc: encryptSecret(key, "at-old", secretAad("t1", "c1", "accessToken")),
      refreshTokenEnc: encryptSecret(key, "rt-old", secretAad("t1", "c1", "refreshToken")),
      accessExpiresAt: new Date(c.now() + 60_000), // истекает через минуту — пора обновлять
      lastLoginAt: new Date(c.now() - LOGIN_COOLDOWN_MS - 1),
    });
    const s = new BazonSession(t, key, r, { saveTokens: async () => {} }, c);
    await s.get("/getStorages");
    expect(calls).toEqual(["/refresh/user", "/login/user", "/external-api/v2/getStorages"]);
    expect(s.refreshToken).toBe("rt2");
  });

  it("не входит повторно чаще раза в 10 минут — чтобы не выбивать сессии и не ловить блокировку", async () => {
    const c = clock(80_000_000);
    const t = transport(async (url) => (url.endsWith("/refresh/user") ? json(403, {}) : json(200, { AT: "a", RT: "r", access_token_ttl: 900 })));
    const r = row({
      accessTokenEnc: encryptSecret(key, "a", secretAad("t1", "c1", "accessToken")),
      refreshTokenEnc: encryptSecret(key, "r", secretAad("t1", "c1", "refreshToken")),
      accessExpiresAt: new Date(c.now()),
      lastLoginAt: new Date(c.now() - 60_000),
    });
    const s = new BazonSession(t, key, r, { saveTokens: async () => {} }, c);
    await expect(s.get("/x")).rejects.toMatchObject({ kind: "AUTH", code: "LOGIN_COOLDOWN" });
  });

  it("выдерживает паузу между запросами", async () => {
    const c = clock(90_000_000);
    const sleeps: number[] = [];
    const t = transport(async (url) => (url.endsWith("/login/user") ? json(200, { AT: "a", RT: "r", access_token_ttl: 900 }) : json(200, {})));
    const s = new BazonSession(t, key, row(), { saveTokens: async () => {} }, {
      now: c.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        await c.sleep(ms);
      },
    });
    await s.get("/a");
    await s.get("/b");
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });
});

describe("расписание проходов", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const base = { mode: "READ_APPLY", syncRequestedAt: null, lastSyncFinishedAt: null, nextAttemptAt: null };

  it("выключенное и пауза не синхронизируются", () => {
    expect(isSyncDue({ ...base, mode: "OFF" }, now)).toBe(false);
    expect(isSyncDue({ ...base, mode: "PAUSED", syncRequestedAt: now }, now)).toBe(false);
  });

  it("первый проход сразу, дальше — раз в интервал", () => {
    expect(isSyncDue(base, now)).toBe(true);
    expect(isSyncDue({ ...base, lastSyncFinishedAt: new Date(now.getTime() - SYNC_INTERVAL_MS + 1000) }, now)).toBe(false);
    expect(isSyncDue({ ...base, lastSyncFinishedAt: new Date(now.getTime() - SYNC_INTERVAL_MS) }, now)).toBe(true);
  });

  it("после сбоя ждёт backoff, ручной запуск — нет", () => {
    const failed = { ...base, lastSyncFinishedAt: new Date(now.getTime() - 3_600_000), nextAttemptAt: new Date(now.getTime() + 60_000) };
    expect(isSyncDue(failed, now)).toBe(false);
    expect(isSyncDue({ ...failed, syncRequestedAt: now }, now)).toBe(true);
  });

  it("backoff растёт и упирается в час", () => {
    const mid = () => 0.5;
    expect(backoffMs(1, mid)).toBe(60_000);
    expect(backoffMs(3, mid)).toBe(240_000);
    expect(backoffMs(20, mid)).toBe(3_600_000);
  });
});
