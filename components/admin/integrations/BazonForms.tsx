"use client";

import { useActionState, useState, useTransition } from "react";
import { Alert, Button, Checkbox, Input, Select } from "@/components/ui";

import {
  disconnectBazon,
  requestBazonSync,
  runBazonTrialSale,
  saveBazonCredentials,
  saveBazonSettings,
  setBazonMode,
  setBazonSales,
  testBazonConnection,
  type BazonActionState,
  type BazonTestResult,
} from "@/app/actions/bazon";

function Result({ state }: { state: BazonActionState | null }): React.ReactElement | null {
  if (!state) return null;
  if (state.error) return <Alert variant="error">{state.error}</Alert>;
  if (state.message) return <Alert variant="success">{state.message}</Alert>;
  return null;
}

export function BazonCredentialsForm({
  login,
  apiBaseUrl,
  hasCredentials,
}: {
  login: string | null;
  apiBaseUrl: string;
  hasCredentials: boolean;
}): React.ReactElement {
  const [state, action, pending] = useActionState(saveBazonCredentials, null);
  return (
    <form action={action} className="space-y-4" autoComplete="off">
      <Input
        name="apiBaseUrl"
        label="Адрес API компании"
        defaultValue={apiBaseUrl}
        helperText="Обычно https://<компания>.baz-on.ru/external-api/v2"
      />
      <Input
        name="login"
        label="Логин API-пользователя"
        defaultValue={login ?? ""}
        placeholder="например, c1_geleoteka_site"
        autoComplete="off"
        helperText="Отдельный пользователь Bazon, не личный логин сотрудника: вход под одним логином выбивает другие сессии. Права: чтение, а для отправки заказов — ещё создание, резерв и отмена сделок"
      />
      <Input
        name="password"
        type="password"
        label="Пароль"
        placeholder={hasCredentials ? "задан — введите новый, чтобы сменить" : ""}
        autoComplete="new-password"
      />
      <Result state={state} />
      <Button type="submit" isLoading={pending} disabled={pending}>
        Сохранить
      </Button>
    </form>
  );
}

export function BazonTestButton(): React.ReactElement {
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<BazonTestResult | null>(null);
  return (
    <div className="space-y-3">
      <Button
        type="button"
        variant="secondary"
        isLoading={pending}
        disabled={pending}
        onClick={() => {
          setResult(null);
          startTransition(async () => setResult(await testBazonConnection()));
        }}
      >
        Проверить подключение
      </Button>
      {result ? (
        <Alert variant={result.ok ? "success" : "error"}>
          <div className="space-y-1">
            <p>{result.message}</p>
            {result.conditions?.length ? (
              <p className="text-xs text-[var(--foreground-muted)]">Состояния в Bazon: {result.conditions.join(", ")}</p>
            ) : null}
          </div>
        </Alert>
      ) : null}
    </div>
  );
}

export function BazonSettingsForm({
  storages,
  storageIds,
  showOutOfStock,
  nullCondition,
}: {
  storages: Array<{ id: number; name: string; isHidden: boolean }>;
  storageIds: number[] | null;
  showOutOfStock: boolean;
  nullCondition: string;
}): React.ReactElement {
  const [state, action, pending] = useActionState(saveBazonSettings, null);
  const selected = new Set(storageIds ?? storages.filter((s) => !s.isHidden).map((s) => s.id));
  return (
    <form action={action} className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium mb-1">Склады, чей остаток показывать на сайте</legend>
        {storages.length ? (
          storages.map((s) => (
            <Checkbox
              key={s.id}
              id={`bazon-storage-${s.id}`}
              name="storageIds"
              value={String(s.id)}
              defaultChecked={selected.has(s.id)}
              label={`${s.name}${s.isHidden ? " (скрыт в Bazon)" : ""}`}
            />
          ))
        ) : (
          <p className="text-sm text-[var(--foreground-muted)]">Список складов появится после проверки подключения.</p>
        )}
      </fieldset>
      <Checkbox
        name="showOutOfStock"
        defaultChecked={showOutOfStock}
        label="Показывать новые запчасти без остатка («под заказ»)"
        description="Б/у без остатка не показываются никогда: экземпляр продан."
      />
      <Select name="nullCondition" label="Товары, у которых в Bazon не указано состояние" defaultValue={nullCondition}>
        <option value="SKIP">не показывать</option>
        <option value="NEW">считать новыми</option>
        <option value="USED">считать б/у</option>
      </Select>
      <Result state={state} />
      <Button type="submit" isLoading={pending} disabled={pending}>
        Сохранить настройки
      </Button>
    </form>
  );
}

const MODE_OPTIONS: Array<{ value: string; label: string; hint: string }> = [
  { value: "OFF", label: "Выключено", hint: "Сайт к Bazon не обращается. Остатки и цены этих товаров правятся на сайте, в карточке товара. Перед повторным включением внесите в Bazon всё, что продали за это время: сайт примет остатки Bazon." },
  {
    value: "SHADOW",
    label: "Тестовый режим",
    hint: "Сайт читает каталог Bazon и показывает здесь, что изменилось бы. Витрина не меняется, остатки правятся на сайте.",
  },
  {
    value: "READ_APPLY",
    label: "Рабочий режим",
    hint: "Каталог, цены и остатки на сайте каждые 5 минут приводятся к Bazon.",
  },
  { value: "PAUSED", label: "Пауза", hint: "Синхронизация остановлена, витрина замирает на последнем состоянии. Остатки по-прежнему ведутся в Bazon." },
];

export function BazonModeForm({ mode, canApply }: { mode: string; canApply: boolean }): React.ReactElement {
  const [state, action, pending] = useActionState(setBazonMode, null);
  return (
    <form action={action} className="space-y-3">
      {MODE_OPTIONS.map((o) => (
        <label key={o.value} className="flex items-start gap-3 cursor-pointer">
          <input
            type="radio"
            name="mode"
            value={o.value}
            defaultChecked={o.value === mode}
            disabled={o.value === "READ_APPLY" && !canApply && mode !== "READ_APPLY"}
            className="mt-1"
          />
          <span>
            <span className="text-sm font-medium">{o.label}</span>
            <span className="block text-xs text-[var(--foreground-muted)]">
              {o.hint}
              {o.value === "READ_APPLY" && !canApply ? " Станет доступен после успешного прохода в тестовом режиме." : ""}
            </span>
          </span>
        </label>
      ))}
      <Result state={state} />
      <Button type="submit" isLoading={pending} disabled={pending}>
        Применить режим
      </Button>
    </form>
  );
}

export function BazonSyncButton(): React.ReactElement {
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<BazonActionState | null>(null);
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="secondary"
        isLoading={pending}
        disabled={pending}
        onClick={() => startTransition(async () => setState(await requestBazonSync()))}
      >
        Синхронизировать сейчас
      </Button>
      <Result state={state} />
    </div>
  );
}

export function BazonDisconnectButton(): React.ReactElement {
  const [armed, setArmed] = useState(false);
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<BazonActionState | null>(null);
  return (
    <div className="space-y-2">
      {armed ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            isLoading={pending}
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                setState(await disconnectBazon());
                setArmed(false);
              })
            }
          >
            Да, отключить и стереть логин и пароль
          </Button>
          <Button type="button" variant="ghost" onClick={() => setArmed(false)}>
            Отмена
          </Button>
        </div>
      ) : (
        <Button type="button" variant="ghost" onClick={() => setArmed(true)}>
          Отключить Bazon
        </Button>
      )}
      <Result state={state} />
    </div>
  );
}

export function BazonTrialForm(): React.ReactElement {
  const [state, action, pending] = useActionState(runBazonTrialSale, null);
  return (
    <form action={action} className="space-y-3">
      <Input
        name="product"
        label="Деталь для пробы"
        placeholder="артикул или номер в Bazon"
        helperText="Создаст в Bazon сделку на одну штуку, зарезервирует и сразу отменит. Возьмите деталь, которую сейчас никто не покупает"
      />
      {state ? (
        <Alert variant={state.ok ? "success" : "error"}>
          <div className="space-y-1">
            {state.product ? <p className="font-medium">{state.product}</p> : null}
            {state.steps.map((s) => (
              <p key={s}>{s}</p>
            ))}
            {state.error ? <p>{state.error}</p> : null}
          </div>
        </Alert>
      ) : null}
      <Button type="submit" variant="secondary" isLoading={pending} disabled={pending}>
        Провести пробную сделку
      </Button>
    </form>
  );
}

export function BazonSalesToggle({ enabled, canEnable }: { enabled: boolean; canEnable: boolean }): React.ReactElement {
  const [state, action, pending] = useActionState(setBazonSales, null);
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="enabled" value={enabled ? "0" : "1"} />
      <Result state={state} />
      <Button type="submit" variant={enabled ? "outline" : "primary"} isLoading={pending} disabled={pending || (!enabled && !canEnable)}>
        {enabled ? "Не отправлять новые заказы и наряды" : "Отправлять заказы и наряды в Bazon"}
      </Button>
      {!enabled && !canEnable ? <p className="text-xs text-[var(--foreground-muted)]">Станет доступно после успешной пробной сделки.</p> : null}
    </form>
  );
}
