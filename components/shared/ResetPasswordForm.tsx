"use client";

import Link from "next/link";
import { useActionState, useState } from "react";

import { confirmResetPasswordAction } from "@/app/actions/confirm-reset-password";
import { requestPasswordResetAction } from "@/app/actions/request-password-reset";
import { NarrowFormPage } from "@/components/shared/NarrowFormPage";
import { Alert, Button, Card, Input } from "@/components/ui";

const LINK_CLASS =
  "text-sm text-[var(--foreground-muted)] underline hover:text-[var(--foreground)]";

/** Шаг 1 — адрес, шаг 2 — код и новый пароль. Оба на одной странице. */
export function ResetPasswordForm(): React.ReactElement {
  const [state, formAction, isPending] = useActionState(requestPasswordResetAction, null);
  // Поля управляемые: React 19 очищает форму после ответа сервера, и адрес
  // пришлось бы набирать заново из-за любой ошибки.
  const [email, setEmail] = useState("");
  const [editing, setEditing] = useState(false);
  const sentTo = state && "sentTo" in state && !editing ? state.sentTo : null;

  if (sentTo) {
    return (
      <NarrowFormPage
        title="Введите код"
        description={
          <>
            Если адрес {sentTo} зарегистрирован, на него придёт письмо с кодом. Проверьте папку
            «Спам».
          </>
        }
      >
        <Card>
          <NewPasswordForm email={sentTo} />
          <form action={formAction} className="mt-4 flex flex-wrap justify-center gap-4">
            <input type="hidden" name="email" value={sentTo} />
            <button type="submit" disabled={isPending} className={LINK_CLASS}>
              {isPending ? "Отправляем…" : "Отправить код ещё раз"}
            </button>
            <button type="button" onClick={() => setEditing(true)} className={LINK_CLASS}>
              Другой email
            </button>
          </form>
          <p className="mt-2 text-center text-xs text-[var(--foreground-muted)]">
            Новое письмо можно запросить через минуту после предыдущего.
          </p>
        </Card>
      </NarrowFormPage>
    );
  }

  return (
    <NarrowFormPage
      title="Восстановление пароля"
      description="Введите email, указанный при регистрации или заказе. Мы пришлём код."
    >
      <Card>
        <form action={formAction} onSubmit={() => setEditing(false)} className="space-y-4">
          {state && "error" in state ? <Alert variant="error">{state.error}</Alert> : null}
          <Input
            label="Email"
            id="email"
            name="email"
            type="email"
            required
            maxLength={254}
            placeholder="your@email.com"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button type="submit" isLoading={isPending} className="w-full">
            {isPending ? "Отправляем…" : "Получить код"}
          </Button>
          <div className="flex flex-wrap justify-center gap-4">
            <Link href="/reset-password/confirm" className={LINK_CLASS}>
              У меня есть код
            </Link>
            <Link href="/login" className={LINK_CLASS}>
              Вспомнили пароль? Войти
            </Link>
          </div>
        </form>
      </Card>
    </NarrowFormPage>
  );
}

/** Код и новый пароль. Без `email` адрес спрашиваем — сюда ведёт ссылка из письма. */
export function NewPasswordForm({ email }: { email?: string }): React.ReactElement {
  const [state, formAction, isPending] = useActionState(confirmResetPasswordAction, null);
  const [typedEmail, setTypedEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");

  return (
    <form action={formAction} className="space-y-4">
      {state?.error ? <Alert variant="error">{state.error}</Alert> : null}
      {email ? (
        // Поле, а не type="hidden": так браузер сохранит новый пароль к нужному логину.
        <input
          type="email"
          name="email"
          value={email}
          readOnly
          autoComplete="username"
          tabIndex={-1}
          aria-hidden
          className="sr-only"
        />
      ) : (
        <Input
          label="Email"
          id="email"
          name="email"
          type="email"
          required
          maxLength={254}
          placeholder="your@email.com"
          autoComplete="username"
          value={typedEmail}
          onChange={(e) => setTypedEmail(e.target.value)}
        />
      )}
      <Input
        label="Код из письма"
        id="code"
        name="code"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        required
        pattern="\s*([0-9]\s*){6}"
        title="6 цифр из письма"
        placeholder="123456"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
      <Input
        label="Новый пароль"
        id="newPassword"
        name="newPassword"
        type="password"
        autoComplete="new-password"
        required
        minLength={6}
        placeholder="Минимум 6 символов"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <Button type="submit" isLoading={isPending} className="w-full">
        {isPending ? "Сохраняем…" : "Изменить пароль"}
      </Button>
    </form>
  );
}
