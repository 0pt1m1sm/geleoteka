/**
 * HTTP-клиент Bazon: Auth API (вход, обновление и отзыв токенов) и чтение
 * External API v2. Спецификация — docs/integrations/bazon/spec/*.json.
 *
 * Чистый модуль: fetch, часы и паузы передаются снаружи, поэтому тесты гоняют
 * его на поддельном Bazon без сети. Секреты в ошибки и логи не попадают —
 * в исключении только HTTP-статус и код ошибки Bazon.
 *
 * Запись — только методами из BAZON_WRITE_METHODS: сделки по заказам сайта
 * (согласие владельца 2027-01-01). Оплаты, выдачи и возврата здесь нет
 * намеренно: деньги и товар проводит человек в Bazon.
 */

export type BazonErrorKind =
  /** Логин/пароль неверны или refresh-токен больше не действует. */
  | "AUTH"
  /** Нет прав у API-пользователя или доступ закрыт биллингом. */
  | "FORBIDDEN"
  /** Bazon просит сбавить темп. */
  | "RATE_LIMIT"
  /** Сеть, таймаут, 5xx — имеет смысл повторить позже. */
  | "TRANSIENT"
  /** Запрос или ответ не по контракту — повтор не поможет. */
  | "INVALID";

export class BazonError extends Error {
  readonly kind: BazonErrorKind;
  readonly status: number | null;
  readonly code: string | null;
  /** Пояснение Bazon человеку. Показываем в админке, в журнал не пишем. */
  readonly detail: string | null;
  constructor(kind: BazonErrorKind, status: number | null, code: string | null, message: string, detail: string | null = null) {
    super(message);
    this.name = "BazonError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
  /** Короткий код для журнала и интерфейса — без деталей ответа. */
  get publicCode(): string {
    return `${this.kind}${this.status ? `_${this.status}` : ""}${this.code ? `:${this.code}` : ""}`;
  }
}

export interface BazonTransport {
  fetch: typeof fetch;
  /** https://<компания>.baz-on.ru/external-api/v2 */
  apiBaseUrl: string;
  /** https://a.baz-on.ru */
  authBaseUrl: string;
  timeoutMs: number;
}

export interface BazonTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
}

/** Адрес компании в Bazon: только https и только домены baz-on.ru. */
export function isAllowedBazonUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && (u.hostname === "baz-on.ru" || u.hostname.endsWith(".baz-on.ru"));
  } catch {
    return false;
  }
}

/** Массивы — через запятую (OpenAPI style=form, explode=false). */
export function buildQuery(params: Record<string, string | number | boolean | ReadonlyArray<string | number> | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      sp.set(k, v.join(","));
    } else {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function classifyStatus(status: number): BazonErrorKind {
  if (status === 401) return "AUTH";
  if (status === 403) return "FORBIDDEN";
  if (status === 429) return "RATE_LIMIT";
  if (status >= 500) return "TRANSIENT";
  return "INVALID";
}

/** Код ошибки из тела ответа — двух форматов Bazon (Auth и External API). */
function errorCodeOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const e = (body as { error?: unknown }).error;
  if (typeof e === "string") return e.slice(0, 64);
  if (e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string") {
    return ((e as { code: string }).code).slice(0, 64);
  }
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code).slice(0, 64) : null;
}

function errorDetailOf(body: unknown): string | null {
  const e = (body as { error?: { message?: unknown } } | null)?.error;
  return e && typeof e === "object" && typeof e.message === "string" && e.message.trim() ? e.message.trim().slice(0, 300) : null;
}

async function request(
  t: BazonTransport,
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
): Promise<unknown> {
  let res: Response;
  try {
    res = await t.fetch(url, {
      method: init.method,
      headers: { Accept: "application/json", ...init.headers },
      body: init.body,
      // Чужой хост после редиректа получил бы токен — редиректы не следуем.
      redirect: "error",
      signal: AbortSignal.timeout(t.timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error";
    throw new BazonError("TRANSIENT", null, name === "TimeoutError" ? "TIMEOUT" : "NETWORK", `Bazon недоступен (${name})`);
  }
  let body: unknown = null;
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    const kind = classifyStatus(res.status);
    throw new BazonError(kind, res.status, errorCodeOf(body), `Bazon ответил ${res.status}`, errorDetailOf(body));
  }
  if (body === null) throw new BazonError("INVALID", res.status, "NOT_JSON", "Bazon вернул не JSON");
  return body;
}

function parseTokens(body: unknown, now: number): BazonTokens {
  const b = body as { AT?: unknown; RT?: unknown; access_token_ttl?: unknown };
  if (typeof b?.AT !== "string" || typeof b?.RT !== "string" || !b.AT || !b.RT) {
    throw new BazonError("INVALID", 200, "TOKENS_MISSING", "Bazon не вернул токены");
  }
  const ttl = typeof b.access_token_ttl === "number" && b.access_token_ttl > 0 ? b.access_token_ttl : 900;
  return { accessToken: b.AT, refreshToken: b.RT, accessExpiresAt: new Date(now + ttl * 1000) };
}

export async function bazonLogin(t: BazonTransport, login: string, password: string, now = Date.now()): Promise<BazonTokens> {
  const body = await request(t, `${t.authBaseUrl.replace(/\/$/, "")}/login/user`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login, password }),
  });
  return parseTokens(body, now);
}

/** Обновление пары. 403 = refresh-токен неактуален (его аннулировал вход в другом месте). */
export async function bazonRefresh(t: BazonTransport, refreshToken: string, now = Date.now()): Promise<BazonTokens> {
  try {
    const body = await request(t, `${t.authBaseUrl.replace(/\/$/, "")}/refresh/user`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${refreshToken}` },
      body: JSON.stringify({ RT: refreshToken }),
    });
    return parseTokens(body, now);
  } catch (err) {
    if (err instanceof BazonError && err.kind === "FORBIDDEN") {
      throw new BazonError("AUTH", err.status, err.code ?? "REFRESH_REJECTED", "Refresh-токен больше не действует");
    }
    throw err;
  }
}

export async function bazonRevoke(t: BazonTransport, refreshToken: string): Promise<void> {
  await request(t, `${t.authBaseUrl.replace(/\/$/, "")}/revoke/user/logout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${refreshToken}` },
    body: JSON.stringify({ RT: refreshToken }),
  });
}

export async function bazonGet(
  t: BazonTransport,
  accessToken: string,
  path: string,
  params: Parameters<typeof buildQuery>[0] = {},
): Promise<unknown> {
  return request(t, `${t.apiBaseUrl.replace(/\/$/, "")}${path}${buildQuery(params)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}

export const BAZON_WRITE_METHODS = ["/setContractor", "/saleCreate", "/saleReserve", "/saleCancel"] as const;
export type BazonWriteMethod = (typeof BAZON_WRITE_METHODS)[number];

/** Запись. Сама не повторяет: после обрыва неизвестно, выполнил ли Bazon запрос. */
export async function bazonPost(t: BazonTransport, accessToken: string, path: BazonWriteMethod, body: Record<string, unknown>): Promise<unknown> {
  if (!BAZON_WRITE_METHODS.includes(path)) throw new BazonError("INVALID", null, "METHOD_NOT_ALLOWED", "Метод записи не разрешён");
  return request(t, `${t.apiBaseUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  });
}
