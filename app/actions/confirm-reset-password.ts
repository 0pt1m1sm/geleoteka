"use server";

import { redirect } from "next/navigation";
import bcrypt from "bcryptjs";

import { createToken, setSessionCookie } from "@/lib/auth";
import { recordAudit } from "@/lib/audit";
import { db } from "@/lib/db";
import { clearLoginFailures } from "@/lib/login-rate-limit";
import {
  confirmPasswordResetCode,
  type PasswordResetDb,
} from "@/lib/password-reset/core";
import { findResettableUser } from "@/lib/password-reset/send";

const INVALID_RESET_CODE_ERROR =
  "Код неверен или больше не действует. Проверьте код либо запросите новый.";

/** Задать новый пароль по коду из письма. */
export async function confirmResetPasswordAction(
  _prevState: { error: string | null } | null,
  formData: FormData,
): Promise<{ error: string | null }> {
  const email = ((formData.get("email") as string | null) ?? "").trim().toLowerCase();
  // Код часто копируют из письма вместе с пробелами.
  const code = ((formData.get("code") as string | null) ?? "").replace(/\s/g, "");
  const newPassword = (formData.get("newPassword") as string | null) ?? "";

  if (!email || !code || !newPassword) return { error: "Все поля обязательны" };
  if (newPassword.length < 6) {
    return { error: "Пароль должен быть минимум 6 символов" };
  }

  const user = await findResettableUser(email);
  if (!user) return { error: INVALID_RESET_CODE_ERROR };

  const result = await confirmPasswordResetCode(db as unknown as PasswordResetDb, {
    userId: user.id,
    email,
    code,
    hashPassword: () => bcrypt.hash(newPassword, 12),
  });
  if (result.status === "invalid") return { error: INVALID_RESET_CODE_ERROR };

  // Человек мог исчерпать попытки входа, пока вспоминал старый пароль.
  clearLoginFailures(email);
  await recordAudit({
    actor: { id: user.id, name: user.name, permissionRole: user.permissionRole },
    action: "user.password_change",
    targetType: "User",
    targetId: user.id,
    targetLabel: user.name,
    metadata: { via: "email" },
  });
  await setSessionCookie(createToken({ userId: user.id, permissionRole: user.permissionRole }));

  redirect(
    user.permissionRole === "ADMIN" || user.permissionRole === "MANAGER" ? "/admin" : "/cabinet",
  );
}
