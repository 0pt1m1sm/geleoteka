/**
 * Сессия Bazon на одно подключение: держит пару токенов, обновляет её заранее,
 * при отказе refresh-токена входит по логину заново и сохраняет новую пару
 * шифротекстом.
 *
 * Важное свойство Bazon: у пользователя действует ОДИН refresh-токен, и вход
 * аннулирует прежний. Поэтому:
 *  - все обращения к Bazon по подключению идут под lease подключения
 *    (lib/integrations/bazon/sync.ts), двух параллельных обновлений нет;
 *  - вход по логину не чаще раза в LOGIN_COOLDOWN_MS: частые входы Bazon режет
 *    (429), а цикл «вход → отказ → вход» выбивал бы и людей под тем же логином.
 */

import { BazonError, bazonGet, bazonLogin, bazonPost, bazonRefresh, type BazonTokens, type BazonTransport, type BazonWriteMethod } from "./client";
import { decryptSecret, encryptSecret, secretAad } from "../vault";

export const LOGIN_COOLDOWN_MS = 10 * 60_000;
/** Обновляем пару, когда до истечения доступа осталось меньше этого. */
const REFRESH_MARGIN_MS = 3 * 60_000;
/** Пауза между запросами: Bazon лимиты не публикует, идём вежливо. */
export const MIN_REQUEST_GAP_MS = 350;

export interface ConnectionSecretsRow {
  id: string;
  tenantId: string;
  credentialsEnc: string | null;
  accessTokenEnc: string | null;
  refreshTokenEnc: string | null;
  accessExpiresAt: Date | null;
  lastLoginAt: Date | null;
}

export interface SessionStore {
  saveTokens(tokens: BazonTokens, sealed: { accessTokenEnc: string; refreshTokenEnc: string }, loggedInAt: Date | null): Promise<void>;
}

export interface Credentials {
  login: string;
  password: string;
}

export function sealCredentials(key: Buffer, row: { id: string; tenantId: string }, creds: Credentials): string {
  return encryptSecret(key, JSON.stringify(creds), secretAad(row.tenantId, row.id, "credentials"));
}

export function openCredentials(key: Buffer, row: { id: string; tenantId: string; credentialsEnc: string | null }): Credentials | null {
  if (!row.credentialsEnc) return null;
  const parsed = JSON.parse(decryptSecret(key, row.credentialsEnc, secretAad(row.tenantId, row.id, "credentials"))) as Partial<Credentials>;
  return typeof parsed.login === "string" && typeof parsed.password === "string"
    ? { login: parsed.login, password: parsed.password }
    : null;
}

export class BazonSession {
  private tokens: BazonTokens | null = null;
  private lastRequestAt = 0;

  constructor(
    private readonly transport: BazonTransport,
    private readonly key: Buffer,
    private row: ConnectionSecretsRow,
    private readonly store: SessionStore,
    private readonly clock: { now(): number; sleep(ms: number): Promise<void> } = {
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    },
  ) {
    if (row.accessTokenEnc && row.refreshTokenEnc && row.accessExpiresAt) {
      try {
        this.tokens = {
          accessToken: decryptSecret(key, row.accessTokenEnc, secretAad(row.tenantId, row.id, "accessToken")),
          refreshToken: decryptSecret(key, row.refreshTokenEnc, secretAad(row.tenantId, row.id, "refreshToken")),
          accessExpiresAt: row.accessExpiresAt,
        };
      } catch {
        // Ключ сменился — токены бесполезны, войдём заново по логину.
        this.tokens = null;
      }
    }
  }

  private async persist(tokens: BazonTokens, loggedIn: boolean): Promise<void> {
    this.tokens = tokens;
    const sealed = {
      accessTokenEnc: encryptSecret(this.key, tokens.accessToken, secretAad(this.row.tenantId, this.row.id, "accessToken")),
      refreshTokenEnc: encryptSecret(this.key, tokens.refreshToken, secretAad(this.row.tenantId, this.row.id, "refreshToken")),
    };
    const loggedInAt = loggedIn ? new Date(this.clock.now()) : null;
    if (loggedInAt) this.row = { ...this.row, lastLoginAt: loggedInAt };
    await this.store.saveTokens(tokens, sealed, loggedInAt);
  }

  private async login(): Promise<void> {
    const creds = openCredentials(this.key, this.row);
    if (!creds) throw new BazonError("AUTH", null, "NO_CREDENTIALS", "Не заданы логин и пароль Bazon");
    const last = this.row.lastLoginAt?.getTime() ?? 0;
    if (this.clock.now() - last < LOGIN_COOLDOWN_MS) {
      throw new BazonError("AUTH", null, "LOGIN_COOLDOWN", "Повторный вход отложен, чтобы не выбивать сессии");
    }
    const tokens = await bazonLogin(this.transport, creds.login, creds.password, this.clock.now());
    await this.persist(tokens, true);
  }

  /** Явный вход — кнопка «Проверить подключение» после ввода новых данных. */
  async forceLogin(): Promise<void> {
    this.row = { ...this.row, lastLoginAt: null };
    await this.login();
  }

  private async ensureAccess(): Promise<string> {
    if (!this.tokens) {
      await this.login();
    } else if (this.tokens.accessExpiresAt.getTime() - this.clock.now() < REFRESH_MARGIN_MS) {
      try {
        await this.persist(await bazonRefresh(this.transport, this.tokens.refreshToken, this.clock.now()), false);
      } catch (err) {
        if (!(err instanceof BazonError) || err.kind !== "AUTH") throw err;
        // Refresh-токен аннулирован (вход в другом месте) — входим по логину.
        this.tokens = null;
        await this.login();
      }
    }
    return this.tokens!.accessToken;
  }

  get refreshToken(): string | null {
    return this.tokens?.refreshToken ?? null;
  }

  async get(path: string, params: Parameters<typeof bazonGet>[3] = {}): Promise<unknown> {
    return this.call((access) => bazonGet(this.transport, access, path, params));
  }

  /** Запись. Повтор здесь только при 401: такой запрос Bazon не выполнял. */
  async post(path: BazonWriteMethod, body: Record<string, unknown>): Promise<unknown> {
    return this.call((access) => bazonPost(this.transport, access, path, body));
  }

  private async call(send: (access: string) => Promise<unknown>): Promise<unknown> {
    const wait = this.lastRequestAt + MIN_REQUEST_GAP_MS - this.clock.now();
    if (wait > 0) await this.clock.sleep(wait);
    this.lastRequestAt = this.clock.now();
    const access = await this.ensureAccess();
    try {
      return await send(access);
    } catch (err) {
      // Доступ отозван раньше срока — одна попытка с обновлённой парой.
      if (err instanceof BazonError && err.kind === "AUTH" && this.tokens) {
        this.tokens = { ...this.tokens, accessExpiresAt: new Date(0) };
        return send(await this.ensureAccess());
      }
      throw err;
    }
  }
}
