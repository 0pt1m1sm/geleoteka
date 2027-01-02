import "server-only";

import { db } from "@/lib/db";
import {
  generateOutboundMessageId,
  isPlausibleEmail,
  markOutboundEmailFailed,
  markOutboundEmailSent,
  recordOutboundEmail,
  sendPasswordResetCodeEmail,
} from "@/lib/email";
import { parseSources } from "@/lib/email/mail-sync-config";
import { APP_URL } from "@/lib/email/send";
import {
  PASSWORD_RESET_TTL_MS,
  issuePasswordResetCode,
  type PasswordResetDb,
} from "@/lib/password-reset/core";
import { getSetting } from "@/lib/settings";

interface ResetUser {
  id: string;
  name: string;
  email: string;
  permissionRole: string;
  deletedAt: Date | null;
}

/** Учётка, которой вообще можно войти: удалённым и заблокированным код не нужен. */
export async function findResettableUser(email: string): Promise<ResetUser | null> {
  const user = (await db.user.findUnique({
    where: { email },
    select: { id: true, name: true, email: true, permissionRole: true, deletedAt: true },
  })) as ResetUser | null;
  if (!user || user.deletedAt || user.permissionRole === "NONE") return null;
  return user;
}

/**
 * Ящик, письма из которого попадают в CRM. Код для сотрудника туда слать
 * нельзя: его увидел бы любой менеджер и вошёл бы под чужой учёткой.
 */
async function isSharedMailbox(email: string): Promise<boolean> {
  const sources = parseSources(await getSetting("MAIL_SYNC_SOURCES"));
  return sources.some((source) => source.mailbox === email);
}

/**
 * Отправить код на почту, если такая учётка есть.
 *
 * Ничего не возвращает намеренно: вызывающий не должен суметь показать
 * посетителю, зарегистрирован ли адрес. Причины отказа — в журнале сервера,
 * без самого адреса и без кода.
 */
export async function sendPasswordResetCode(email: string): Promise<void> {
  const user = await findResettableUser(email);
  if (!user) return;
  if (!isPlausibleEmail(user.email)) {
    console.warn(`[password-reset] user=${user.id}: адрес-заглушка, код не отправлен`);
    return;
  }
  if (user.permissionRole !== "CLIENT" && (await isSharedMailbox(user.email))) {
    console.warn(
      `[password-reset] user=${user.id}: адрес сотрудника — общий ящик CRM, код не отправлен`,
    );
    return;
  }

  const issued = await issuePasswordResetCode(db as unknown as PasswordResetDb, {
    userId: user.id,
    email: user.email,
  });
  // Предыдущий код ещё в пути и действует — второе письмо только запутает.
  if (issued.status === "rate_limited") return;

  const messageId = generateOutboundMessageId();
  await recordOutboundEmail({
    customerUserId: user.id,
    subject: "Geleoteka — код для нового пароля",
    // Код в базу и в CRM не пишем.
    body: "Письмо с кодом для восстановления пароля.",
    messageId,
  });
  const result = await sendPasswordResetCodeEmail(
    user.email,
    {
      code: issued.code,
      confirmUrl: new URL("/reset-password/confirm", APP_URL).toString(),
      ttlMinutes: PASSWORD_RESET_TTL_MS / 60_000,
    },
    { messageId },
  );
  if (result.success) await markOutboundEmailSent(messageId);
  else await markOutboundEmailFailed(messageId, result.error);
}
