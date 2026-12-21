import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { decryptSecret, encryptSecret, resolveVaultKey, secretAad, VaultError } from "@/lib/integrations/vault";

describe("хранилище секретов интеграций", () => {
  const key = randomBytes(32);
  const aad = secretAad("t1", "c1", "credentials");

  it("расшифровывает то, что зашифровало", () => {
    const sealed = encryptSecret(key, "пароль-123", aad);
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("пароль");
    expect(decryptSecret(key, sealed, aad)).toBe("пароль-123");
  });

  it("каждый раз даёт новый шифротекст (случайный IV)", () => {
    expect(encryptSecret(key, "x", aad)).not.toBe(encryptSecret(key, "x", aad));
  });

  it("шифротекст нельзя пересадить в чужое подключение или поле", () => {
    const sealed = encryptSecret(key, "секрет", aad);
    expect(() => decryptSecret(key, sealed, secretAad("t2", "c1", "credentials"))).toThrow(VaultError);
    expect(() => decryptSecret(key, sealed, secretAad("t1", "c1", "refreshToken"))).toThrow(VaultError);
  });

  it("чужой ключ и порча не расшифровываются", () => {
    const sealed = encryptSecret(key, "секрет", aad);
    expect(() => decryptSecret(randomBytes(32), sealed, aad)).toThrow(VaultError);
    const parts = sealed.split(":");
    parts[3] = Buffer.from("подмена").toString("base64url");
    expect(() => decryptSecret(key, parts.join(":"), aad)).toThrow(VaultError);
  });

  it("ключ: явный из INTEGRATION_SECRETS_KEY, иначе выводится из JWT_SECRET", () => {
    const explicit = randomBytes(32);
    expect(resolveVaultKey({ INTEGRATION_SECRETS_KEY: explicit.toString("base64") }).equals(explicit)).toBe(true);
    expect(resolveVaultKey({ INTEGRATION_SECRETS_KEY: explicit.toString("hex") }).equals(explicit)).toBe(true);
    const derived = resolveVaultKey({ JWT_SECRET: "jwt-secret" });
    expect(derived.length).toBe(32);
    // Ключ хранилища не равен самому JWT-секрету и стабилен.
    expect(derived.equals(resolveVaultKey({ JWT_SECRET: "jwt-secret" }))).toBe(true);
    expect(derived.equals(resolveVaultKey({ JWT_SECRET: "другой" }))).toBe(false);
    expect(() => resolveVaultKey({})).toThrow(VaultError);
    expect(() => resolveVaultKey({ INTEGRATION_SECRETS_KEY: "короткий" })).toThrow(VaultError);
  });
});
