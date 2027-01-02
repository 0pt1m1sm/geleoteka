"use server";

import { after } from "next/server";

import { clientIp } from "@/lib/audit";
import { sendPasswordResetCode } from "@/lib/password-reset/send";
import { resetEmailThrottle, resetIpThrottle } from "@/lib/rate-limit";

export type RequestResetState = { error: string } | { sentTo: string } | null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Запросить код восстановления. Только по email: СМС отключены решением
 * владельца.
 *
 * Ответ одинаков для любого адреса, а поиск учётки и отправка идут уже после
 * него, — иначе по тексту или по задержке было бы видно, кто зарегистрирован.
 */
export async function requestPasswordResetAction(
  _prevState: RequestResetState,
  formData: FormData,
): Promise<RequestResetState> {
  const email = ((formData.get("email") as string | null) ?? "").trim().toLowerCase();
  if (!email) return { error: "Укажите email" };
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return { error: "Проверьте email: похоже, в адресе ошибка" };
  }

  const ip = (await clientIp()) ?? "unknown";
  if (resetEmailThrottle.isBlocked(email) || resetIpThrottle.isBlocked(ip)) {
    return { error: "Слишком много запросов. Попробуйте через час или позвоните нам." };
  }
  resetEmailThrottle.register(email);
  resetIpThrottle.register(ip);

  after(async () => {
    try {
      await sendPasswordResetCode(email);
    } catch (err) {
      console.error(
        "[password-reset] не удалось отправить код:",
        err instanceof Error ? err.name : "unknown",
      );
    }
  });

  return { sentTo: email };
}
