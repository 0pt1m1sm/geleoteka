import { wrapEmail, type WrapEmailResult } from "./_layout";

export interface PasswordResetInput {
  code: string;
  /** Страница, где вводят код, — на случай, если вкладку с формой закрыли. */
  confirmUrl: string;
  ttlMinutes: number;
}

export interface PasswordResetOutput extends WrapEmailResult {
  subject: string;
}

export function renderPasswordReset(input: PasswordResetInput): PasswordResetOutput {
  // Кода нет ни в теме, ни в превью: они видны на заблокированном экране.
  const subject = "Geleoteka — код для нового пароля";
  const { html, text } = wrapEmail({
    previewText: "Код для восстановления пароля.",
    sections: [
      {
        body: `Здравствуйте!<br><br>Код для восстановления пароля:<br><br><span style="font-size:28px;font-weight:700;letter-spacing:6px">${input.code}</span><br><br>Он действует ${input.ttlMinutes} минут. Никому его не сообщайте, даже сотрудникам сервиса.`,
        cta: { label: "Задать новый пароль", href: input.confirmUrl },
      },
      {
        body: "Если вы не запрашивали восстановление, ничего делать не нужно: пароль останется прежним.",
      },
    ],
  });

  return { subject, html, text };
}
