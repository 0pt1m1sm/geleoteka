export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { roleHasPermission } from "@/lib/authz";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { Alert, Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader } from "@/components/ui";
import { parseSettings } from "@/lib/integrations/bazon/catalog";
import { loadBazonConnection, readBazonWorkerHeartbeat, SYNC_INTERVAL_MS } from "@/lib/integrations/bazon/runtime";
import type { SyncStats } from "@/lib/integrations/bazon/sync";
import { resolveBazonIssue } from "@/app/actions/bazon";
import { formatDateTime } from "@/lib/i18n/format";
import { tenantLocale } from "@/lib/i18n/server";
import { ExternalWriteOffs } from "@/components/admin/ExternalWriteOffs";
import { BazonCapabilitiesCard } from "@/components/admin/integrations/BazonCapabilitiesCard";
import {
  BazonCredentialsForm,
  BazonDisconnectButton,
  BazonModeForm,
  BazonSalesToggle,
  BazonSettingsForm,
  BazonSyncButton,
  BazonTestButton,
  BazonTrialForm,
} from "@/components/admin/integrations/BazonForms";

const MODE_LABEL: Record<string, { label: string; variant: "neutral" | "success" | "warning" | "info" }> = {
  OFF: { label: "Выключено", variant: "neutral" },
  SHADOW: { label: "Тестовый режим", variant: "info" },
  READ_APPLY: { label: "Рабочий режим", variant: "success" },
  PAUSED: { label: "Пауза", variant: "warning" },
};

const ISSUE_LABEL: Record<string, string> = {
  UNKNOWN_CONDITION: "Неизвестное состояние",
  CONDITION_UNSET: "Не указано состояние",
  PRICE_FRACTIONAL: "Цена с копейками",
  DUPLICATE_NEW_ARTICLE: "Дубль нового товара",
  CONDITION_CHANGED: "Сменилось состояние",
  WRITE_FAILED: "Не удалось записать",
  MASS_DISAPPEARANCE: "Массовое исчезновение",
  STORAGE_MISSING: "Склад не найден",
  PHOTO_HOST: "Фото с чужого хоста",
  FITMENT_FAILED: "Не пересчиталась совместимость по донору",
};

function errorText(code: string | null): string | null {
  if (!code) return null;
  if (code.includes("LOGIN_COOLDOWN")) return "Bazon отклонил токен, повторный вход отложен на 10 минут";
  if (code.startsWith("AUTH")) return "Bazon не принял логин или пароль — проверьте учётные данные";
  if (code.startsWith("FORBIDDEN")) return "У API-пользователя нет прав на чтение каталога или складов";
  if (code.startsWith("RATE_LIMIT")) return "Bazon попросил сбавить темп — повтор позже";
  if (code.startsWith("TRANSIENT")) return "Bazon не отвечал — повтор позже";
  return `Ошибка синхронизации (${code})`;
}


/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma-клиент без типов (см. geleoteka-conventions) */
export default async function BazonIntegrationPage(): Promise<React.ReactElement> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!(await roleHasPermission(session.permissionRole, "settings.manage"))) redirect("/");

  const db = await tenantDb();
  const locale = await tenantLocale();
  const fmt = (d: Date | string | null | undefined): string =>
    d ? formatDateTime(d, locale, { dateStyle: "short", timeStyle: "medium" }) : "—";
  const conn = await loadBazonConnection(db);
  const settings = parseSettings(conn?.settings);
  const [runs, issues, linkCounts, openSales, attentionSales] = conn
    ? await Promise.all([
        db.integrationRun.findMany({ where: { connectionId: conn.id }, orderBy: { startedAt: "desc" }, take: 6 }) as Promise<any[]>,
        db.integrationIssue.findMany({
          where: { connectionId: conn.id, status: "OPEN" },
          orderBy: { lastSeenAt: "desc" },
          take: 100,
        }) as Promise<any[]>,
        (db.externalLink.groupBy as any)({ by: ["status"], where: { connectionId: conn.id, entityType: "PART" }, _count: { _all: true } }) as Promise<
          Array<{ status: string; _count: { _all: number } }>
        >,
        db.externalSale.count({ where: { connectionId: conn.id, status: { in: ["QUEUED", "OPEN", "ATTENTION"] } } }) as Promise<number>,
        db.externalSale.count({ where: { connectionId: conn.id, status: "ATTENTION" } }) as Promise<number>,
      ])
    : [[], [], [], 0, 0];
  const linked = linkCounts.find((c) => c.status === "ACTIVE")?._count._all ?? 0;
  const missing = linkCounts.find((c) => c.status === "MISSING")?._count._all ?? 0;
  const mode = (conn?.mode as string) ?? "OFF";
  const modeInfo = MODE_LABEL[mode] ?? MODE_LABEL.OFF;
  const lastOk = runs.find((r) => r.status === "OK");
  const stats = (lastOk?.stats ?? null) as SyncStats | null;
  const heartbeat = readBazonWorkerHeartbeat();
  const err = errorText(conn?.lastErrorCode ?? null);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Настройки · Интеграции"
        title="Bazon"
        description="Каталог, цены и остатки запчастей берутся из Bazon. Заказы с сайта и детали заказ-нарядов можно отправлять туда сделками."
        backHref="/admin/settings/integrations"
        backLabel="Интеграции"
      />

      <Card>
        <CardHeader>
          <CardTitle>Состояние</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Badge variant={modeInfo.variant}>{modeInfo.label}</Badge>
            <span className="text-sm text-[var(--foreground-muted)]">
              Товаров из Bazon на сайте: {linked}
              {missing ? ` · снято с витрины (нет в Bazon): ${missing}` : ""}
            </span>
          </div>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
            <dt className="text-[var(--foreground-muted)]">Последний успешный проход</dt>
            <dd>{fmt(conn?.lastSuccessAt)}</dd>
            <dt className="text-[var(--foreground-muted)]">Проход каждые</dt>
            <dd>{SYNC_INTERVAL_MS / 60_000} мин</dd>
            {conn?.nextAttemptAt ? (
              <>
                <dt className="text-[var(--foreground-muted)]">Следующая попытка после сбоя</dt>
                <dd>{fmt(conn.nextAttemptAt)}</dd>
              </>
            ) : null}
            <dt className="text-[var(--foreground-muted)]">Фоновый процесс</dt>
            <dd>{heartbeat.lastStepAt ? `жив, шаг ${fmt(heartbeat.lastStepAt)}` : "ещё не запускался в этом процессе"}</dd>
          </dl>
          {err ? (
            <Alert variant="error">
              {err} · {fmt(conn?.lastErrorAt)}
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      <ExternalWriteOffs canConfirm={["ADMIN", "MANAGER"].includes(session.permissionRole)} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <Card>
          <CardHeader>
            <CardTitle>1. Подключение</CardTitle>
            <CardDescription>Логин и пароль хранятся зашифрованными и больше не показываются.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <BazonCredentialsForm login={settings.login} apiBaseUrl={settings.apiBaseUrl} hasCredentials={Boolean(conn?.credentialsEnc)} />
            {conn?.credentialsEnc ? <BazonTestButton /> : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>2. Что показывать</CardTitle>
            <CardDescription>
              Какие характеристики товара видит покупатель, настраивается в одном месте —{" "}
              <Link href="/admin/settings/product-card" className="text-[var(--color-accent)] hover:underline">
                Настройки → Карточка товара
              </Link>
              .
            </CardDescription>
          </CardHeader>
          <CardContent>
            <BazonSettingsForm
              storages={settings.storages}
              storageIds={settings.storageIds}
              showOutOfStock={settings.showOutOfStock}
              nullCondition={settings.nullCondition}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>3. Режим</CardTitle>
            <CardDescription>
              Сначала тестовый режим: он покажет ниже, что изменится на витрине. Рабочий — когда отчёт устраивает.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <BazonModeForm mode={mode} canApply={Boolean(conn?.lastShadowSuccessAt)} />
            {mode === "SHADOW" || mode === "READ_APPLY" ? <BazonSyncButton /> : null}
          </CardContent>
        </Card>

        {mode === "READ_APPLY" || openSales ? (
          <Card>
            <CardHeader>
              <CardTitle>4. Заказы и наряды — сделками</CardTitle>
              <CardDescription>
                {conn?.salesEnabled ? "Включено: новый заказ и согласованная смета сразу становятся сделкой с резервом." : "Выключено: заказы и детали нарядов менеджер проводит в Bazon сам."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5 text-sm">
              <ol className="list-decimal pl-5 space-y-1">
                <li>заказ на сайте создаёт в Bazon сделку с покупателем и резервом на 30 дней;</li>
                <li>оплату и выдачу менеджер проводит в Bazon, сайт сам меняет статус заказа;</li>
                <li>отмена на сайте отменяет сделку, отмена сделки в Bazon — заказ;</li>
                <li>
                  согласованная смета создаёт сделку с деталями из Bazon по ценам сметы. Чего ещё нет в наличии, уйдёт отдельной сделкой после
                  поступления. Детали установлены — выдайте сделку в Bazon.
                </li>
              </ol>
              {openSales ? (
                <p>
                  Открытых сделок: {openSales}
                  {attentionSales ? `, нужна ваша помощь: ${attentionSales}` : ""} ·{" "}
                  <Link href="/admin/orders" className="text-[var(--color-accent)] hover:underline">
                    Заказы
                  </Link>
                </p>
              ) : null}
              {mode === "READ_APPLY" ? (
                <>
                  <BazonTrialForm />
                  {conn?.salesTrialAt ? <p className="text-[var(--foreground-muted)]">Последняя успешная проба: {fmt(conn.salesTrialAt)}</p> : null}
                  <BazonSalesToggle enabled={Boolean(conn?.salesEnabled)} canEnable={Boolean(conn?.salesTrialAt)} />
                </>
              ) : null}
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>Остаток и заказ-наряды</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p>
              Остаток этих товаров ведёт Bazon. Сайт его не уменьшает, а <b>держит бронь</b>, чтобы деталь не купили второй раз:
            </p>
            <ol className="list-decimal pl-5 space-y-1">
              <li>заказ на сайте или строка сметы бронирует деталь;</li>
              <li>заказ отправлен или наряд закрыт, а сделки в Bazon нет — деталь попадает в список «Нужно списать в Bazon»;</li>
              <li>вы проводите продажу в Bazon — сайт видит новый остаток и убирает деталь из списка.</li>
            </ol>
            <p className="text-[var(--foreground-muted)]">
              Продажу в Bazon можно провести и до закрытия наряда. Отмена заказа или наряда снимает бронь. Цену, остаток и показ на витрине меняют в
              Bazon — на сайте эти поля заблокированы.
            </p>
          </CardContent>
        </Card>
      </div>

      {conn?.credentialsEnc ? <BazonCapabilitiesCard raw={conn.capabilities} checkedAt={fmt} /> : null}

      <Card>
        <CardHeader>
          <CardTitle>Последний проход</CardTitle>
          <CardDescription>
            {lastOk
              ? `${lastOk.mode === "SHADOW" ? "Тестовый (витрина не менялась)" : "Рабочий"} · ${fmt(lastOk.finishedAt)}`
              : "Проходов ещё не было"}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {stats ? (
            <>
              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-1 text-sm">
                <dt className="text-[var(--foreground-muted)]">Запчастей в Bazon</dt>
                <dd>{stats.parts}</dd>
                <dt className="text-[var(--foreground-muted)]">Можно продавать</dt>
                <dd>{stats.sellable}</dd>
                <dt className="text-[var(--foreground-muted)]">{lastOk?.mode === "SHADOW" ? "Будет заведено" : "Заведено"}</dt>
                <dd>{stats.created}</dd>
                <dt className="text-[var(--foreground-muted)]">{lastOk?.mode === "SHADOW" ? "Будет связано с имеющимися" : "Связано с имеющимися"}</dt>
                <dd>{stats.adopted}</dd>
                <dt className="text-[var(--foreground-muted)]">Обновлено</dt>
                <dd>{stats.updated}</dd>
                <dt className="text-[var(--foreground-muted)]">Без изменений</dt>
                <dd>{stats.unchanged}</dd>
                <dt className="text-[var(--foreground-muted)]">Пропало из Bazon</dt>
                <dd>{stats.missing}</dd>
                <dt className="text-[var(--foreground-muted)]">Без состояния (пропущены)</dt>
                <dd>{stats.skippedConditionUnset}</dd>
              </dl>
              {stats.sample.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-[var(--foreground-muted)]">
                        <th className="py-1 pr-4">Bazon id</th>
                        <th className="py-1 pr-4">Товар</th>
                        <th className="py-1">Изменения</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.sample.map((s) => (
                        <tr key={`${s.externalId}-${s.action}`} className="border-t border-[var(--border)]">
                          <td className="py-1 pr-4 font-mono">{s.externalId}</td>
                          <td className="py-1 pr-4">{s.name}</td>
                          <td className="py-1">{s.changes.join(", ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          ) : null}
          {runs.length ? (
            <ul className="text-xs text-[var(--foreground-muted)] space-y-1">
              {runs.map((r) => (
                <li key={r.id}>
                  {fmt(r.startedAt)} · {r.mode === "SHADOW" ? "тест" : "рабочий"} · {r.status === "OK" ? "успешно" : r.status === "RUNNING" ? "идёт" : r.status === "STOPPED" ? "остановлен сменой режима" : `сбой ${r.errorCode ?? ""}`}
                </li>
              ))}
            </ul>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Требуют внимания ({issues.length})</CardTitle>
          <CardDescription>Что синхронизация не смогла применить сама. Исправьте в Bazon и нажмите «Скрыть». Если проблема осталась, запись вернётся через сутки.</CardDescription>
        </CardHeader>
        <CardContent>
          {issues.length ? (
            <div className="space-y-3">
              <form action={resolveBazonIssue}>
                <input type="hidden" name="all" value="1" />
                <button type="submit" className="btn btn-ghost text-xs">
                  Скрыть все
                </button>
              </form>
              <ul className="space-y-2">
                {issues.map((i) => (
                  <li key={i.id} className="flex items-start justify-between gap-4 border-t border-[var(--border)] pt-2 text-sm">
                    <div>
                      <div className="font-medium">
                        {ISSUE_LABEL[i.kind] ?? i.kind}
                        {i.externalId ? <span className="font-mono text-xs text-[var(--foreground-muted)]"> · Bazon id {i.externalId}</span> : null}
                      </div>
                      <div className="text-[var(--foreground-muted)]">{i.message}</div>
                      <div className="text-xs text-[var(--foreground-muted)]">
                        {fmt(i.lastSeenAt)} · повторов {i.occurrences}
                      </div>
                    </div>
                    <form action={resolveBazonIssue}>
                      <input type="hidden" name="issueId" value={i.id} />
                      <button type="submit" className="btn btn-ghost text-xs">
                        Скрыть
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-[var(--foreground-muted)]">Нет.</p>
          )}
        </CardContent>
      </Card>

      {conn ? (
        <Card>
          <CardHeader>
            <CardTitle>Отключение</CardTitle>
            <CardDescription>
              Отзывает токены и стирает логин и пароль. Товары, остатки и история остаются, а цены и количество
              дальше правятся на сайте, в карточке товара. Отданные детали, которые не успели списать в Bazon, спишутся у нас. Перед отключением
              закройте наряды и заказы, продажа по которым уже внесена в Bazon, — иначе деталь спишется дважды.{openSales ? ` Сделок с сайта в Bazon сейчас открыто: ${openSales}. После отключения сайт перестанет за ними следить: закройте их в Bazon.` : ""} Фото на сайте
              показываются с серверов Bazon. Их копии раз в сутки сохраняются в наше хранилище, но показывать их
              сайт начнёт только после отдельного переключения: сделайте его до закрытия аккаунта Bazon.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <BazonDisconnectButton />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
