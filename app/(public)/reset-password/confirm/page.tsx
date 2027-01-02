import Link from "next/link";

import { NarrowFormPage } from "@/components/shared/NarrowFormPage";
import { NewPasswordForm } from "@/components/shared/ResetPasswordForm";
import { Card } from "@/components/ui";

/** Сюда ведёт ссылка из письма: код уже есть, осталось ввести его. */
export default function ConfirmResetPasswordPage(): React.ReactElement {
  return (
    <NarrowFormPage title="Введите код" description="Код пришёл на ваш email и действует 15 минут.">
      <Card>
        <NewPasswordForm />
        <div className="mt-4 text-center">
          <Link
            href="/reset-password"
            className="text-sm text-[var(--foreground-muted)] underline hover:text-[var(--foreground)]"
          >
            Запросить новый код
          </Link>
        </div>
      </Card>
    </NarrowFormPage>
  );
}
