import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Шифрование секретов интеграций (логин/пароль API-пользователя, токены).
 *
 * AES-256-GCM. Формат: `v1:<iv>:<tag>:<шифротекст>` (base64url). AAD — строка
 * «чей это секрет» (`<tenantId>:<connectionId>:<поле>`): шифротекст нельзя
 * пересадить в чужое подключение или в соседнее поле — расшифровка упадёт.
 *
 * Ключ:
 *  - `INTEGRATION_SECRETS_KEY` (32 байта в base64 или hex), если задан;
 *  - иначе выводится из `JWT_SECRET` через HKDF с отдельной меткой. Так
 *    интеграция включается без правки окружения (каждая правка env на хостинге —
 *    передеплой). Цена: смена `JWT_SECRET` делает сохранённые учётные данные
 *    нечитаемыми — их нужно ввести заново; данные каталога не теряются.
 *
 * Модуль чистый: ключ передаётся явно, `resolveVaultKey` читает окружение.
 */

const VERSION = "v1";
const HKDF_INFO = "geleoteka:integration-vault:v1";

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}

function decodeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  const asHex = /^[0-9a-fA-F]{64}$/.test(trimmed) ? Buffer.from(trimmed, "hex") : null;
  const key = asHex ?? Buffer.from(trimmed, "base64");
  if (key.length !== 32) {
    throw new VaultError("INTEGRATION_SECRETS_KEY должен быть 32 байта (base64 или hex)");
  }
  return key;
}

/** Ключ хранилища из окружения. Бросает, если ключ взять неоткуда. */
export function resolveVaultKey(env: Record<string, string | undefined> = process.env): Buffer {
  const explicit = env.INTEGRATION_SECRETS_KEY?.trim();
  if (explicit) return decodeKey(explicit);
  const jwt = env.JWT_SECRET?.trim();
  if (!jwt) throw new VaultError("Нет ключа шифрования: задайте INTEGRATION_SECRETS_KEY или JWT_SECRET");
  return Buffer.from(hkdfSync("sha256", jwt, Buffer.alloc(0), HKDF_INFO, 32));
}

export function encryptSecret(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), body.toString("base64url")].join(":");
}

export function decryptSecret(key: Buffer, sealed: string, aad: string): string {
  const parts = sealed.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new VaultError("Неизвестный формат шифротекста");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1], "base64url"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    // Причину не раскрываем: неверный ключ, чужой AAD и порча выглядят одинаково.
    throw new VaultError("Не удалось расшифровать секрет (сменился ключ или запись повреждена)");
  }
}

/** AAD для поля подключения. */
export function secretAad(tenantId: string, connectionId: string, field: string): string {
  return `${tenantId}:${connectionId}:${field}`;
}
