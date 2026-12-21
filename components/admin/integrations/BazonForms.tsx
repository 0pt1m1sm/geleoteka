"use client";

import { useActionState, useState, useTransition } from "react";
import { Alert, Button, Checkbox, Input, Select } from "@/components/ui";
import { GROUP_LABELS, type BazonFieldGroup } from "@/lib/integrations/bazon/fields";

const FIELD_GROUP_ORDER: BazonFieldGroup[] = ["part", "donor", "logistics", "wheel", "compliance", "service", "internal"];
import {
  disconnectBazon,
  requestBazonSync,
  saveBazonCredentials,
  saveBazonSettings,
  setBazonMode,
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
        helperText="Отдельный пользователь Bazon только с правами на чтение — не личный логин сотрудника: вход под одним логином выбивает другие сессии"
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
  fields,
}: {
  storages: Array<{ id: number; name: string; isHidden: boolean }>;
  storageIds: number[] | null;
  showOutOfStock: boolean;
  nullCondition: string;
  fields: Array<{ key: string; label: string; group: BazonFieldGroup; visible: boolean }>;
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
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium mb-1">Поля Bazon в карточке товара</legend>
        <p className="text-xs text-[var(--foreground-muted)]">
          Отмеченные поля показываются покупателю в «Характеристиках», если у товара они заполнены. Подписи — как в
          Bazon. Изменения применятся при следующем проходе.
        </p>
        <input type="hidden" name="visibleFieldsPresent" value="1" />
        {FIELD_GROUP_ORDER.map((group) => {
          const items = fields.filter((f) => f.group === group);
          if (!items.length) return null;
          return (
            <div key={group}>
              <p className="text-xs uppercase tracking-wide text-[var(--foreground-muted)] mb-1">
                {GROUP_LABELS[group]}
                {group === "internal" ? " — рабочие данные склада, покупателю обычно не нужны" : ""}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                {items.map((f) => (
                  <Checkbox
                    key={f.key}
                    id={`bazon-field-${f.key}`}
                    name="visibleFields"
                    value={f.key}
                    defaultChecked={f.visible}
                    label={f.label}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </fieldset>
      <Result state={state} />
      <Button type="submit" isLoading={pending} disabled={pending}>
        Сохранить настройки
      </Button>
    </form>
  );
}

const MODE_OPTIONS: Array<{ value: string; label: string; hint: string }> = [
  { value: "OFF", label: "Выключено", hint: "Сайт к Bazon не обращается." },
  {
    value: "SHADOW",
    label: "Тестовый режим",
    hint: "Сайт читает каталог Bazon и показывает здесь, что изменилось бы. Витрина не меняется.",
  },
  {
    value: "READ_APPLY",
    label: "Рабочий режим",
    hint: "Каталог, цены и остатки на сайте каждые 5 минут приводятся к Bazon.",
  },
  { value: "PAUSED", label: "Пауза", hint: "Синхронизация остановлена, витрина замирает на последнем состоянии." },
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
