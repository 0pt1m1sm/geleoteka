"use client";

import { useActionState, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { Alert, Button } from "@/components/ui";
import { resetProductCardFields, saveProductCardFields } from "@/app/actions/product-card";
import { cardAttributes, VIDEO_FIELD } from "@/lib/parts/card-fields";
import type { PartAttributeRow } from "@/lib/parts/attributes";

export interface CardFieldOption {
  key: string;
  label: string;
  group: string;
  /** У скольких товаров на витрине поле заполнено. */
  filled: number;
}

export interface CardFieldGroup {
  id: string;
  label: string;
  hint?: string;
}

export interface CardPreviewSample {
  name: string;
  href: string;
  rows: PartAttributeRow[];
  hasVideo: boolean;
}

/**
 * Редактор полей карточки товара: что показывать и в каком порядке, с живым
 * предпросмотром на настоящем товаре. Состояние — список ключей; отправляется
 * скрытыми полями в порядке списка.
 */
export function ProductCardFieldsForm({
  options,
  groups,
  initial,
  isDefault,
  sample,
}: {
  options: CardFieldOption[];
  groups: CardFieldGroup[];
  initial: string[];
  isDefault: boolean;
  sample: CardPreviewSample | null;
}): React.ReactElement {
  const [selected, setSelected] = useState<string[]>(initial);
  const [state, saveAction, saving] = useActionState(saveProductCardFields, null);
  const [resetState, setResetState] = useState<{ error: string | null; message?: string | null } | null>(null);
  const [resetting, startReset] = useTransition();
  // Поля, которые ни у одного товара не заполнены (колёса у магазина запчастей,
  // документы), по умолчанию свёрнуты: выбирать их сейчас незачем.
  const [showEmpty, setShowEmpty] = useState(false);
  const emptyCount = options.filter((o) => !o.filled && !selected.includes(o.key)).length;

  const byKey = useMemo(() => new Map(options.map((o) => [o.key, o])), [options]);
  const labelOf = (key: string): string => byKey.get(key)?.label ?? key;
  const dirty = selected.join(",") !== initial.join(",");

  const toggle = (key: string, on: boolean): void =>
    setSelected((cur) => (on ? (cur.includes(key) ? cur : [...cur, key]) : cur.filter((k) => k !== key)));
  const move = (index: number, delta: number): void =>
    setSelected((cur) => {
      const next = [...cur];
      const target = index + delta;
      if (target < 0 || target >= next.length) return cur;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });

  const previewRows = sample ? cardAttributes(sample.rows, { fields: selected, isDefault: false }) : [];
  const previewVideo = Boolean(sample?.hasVideo && selected.includes(VIDEO_FIELD));

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_380px] gap-6">
      <form action={saveAction} className="space-y-6 min-w-0">
        {selected.map((key) => (
          <input key={key} type="hidden" name="fields" value={key} />
        ))}

        <section>
          <div className="flex items-baseline justify-between gap-3 mb-2">
            <h3 className="text-sm font-semibold">Показываются в карточке ({selected.length})</h3>
            {isDefault && !dirty ? (
              <span className="text-xs text-[var(--foreground-muted)]">набор по умолчанию</span>
            ) : null}
          </div>
          {selected.length ? (
            <ol className="card divide-y divide-[var(--border)] p-0">
              {selected.map((key, i) => (
                <li key={key} className="flex items-center gap-3 px-4 py-2">
                  <span className="text-xs text-[var(--foreground-muted)] w-5 text-right tabular-nums">{i + 1}</span>
                  <span className="text-sm flex-1 min-w-0 truncate">{labelOf(key)}</span>
                  <span className="hidden sm:inline font-mono text-xs text-[var(--foreground-muted)]">{key}</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm px-2"
                      onClick={() => move(i, -1)}
                      disabled={i === 0}
                      aria-label={`Поднять «${labelOf(key)}»`}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm px-2"
                      onClick={() => move(i, 1)}
                      disabled={i === selected.length - 1}
                      aria-label={`Опустить «${labelOf(key)}»`}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm px-2"
                      onClick={() => toggle(key, false)}
                      aria-label={`Убрать «${labelOf(key)}»`}
                    >
                      ✕
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-[var(--foreground-muted)]">
              Ни одного поля — в карточке останутся только номер детали, состояние и наличие.
            </p>
          )}
        </section>

        <section className="space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="text-sm font-semibold">Все поля</h3>
            {emptyCount ? (
              <button
                type="button"
                className="text-xs text-[var(--color-accent)] hover:underline"
                onClick={() => setShowEmpty((v) => !v)}
              >
                {showEmpty ? "Скрыть незаполненные" : `Показать незаполненные (${emptyCount})`}
              </button>
            ) : null}
          </div>
          {groups.map((g) => {
            const items = options.filter(
              (o) => o.group === g.id && (showEmpty || o.filled > 0 || selected.includes(o.key)),
            );
            if (!items.length) return null;
            return (
              <fieldset key={g.id}>
                <legend className="text-xs uppercase tracking-wide text-[var(--foreground-muted)] mb-1">
                  {g.label}
                  {g.hint ? <span className="normal-case tracking-normal"> — {g.hint}</span> : null}
                </legend>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1">
                  {items.map((o) => (
                    <label key={o.key} htmlFor={`card-field-${o.key}`} className="flex items-center gap-2 cursor-pointer select-none py-0.5">
                      <input
                        id={`card-field-${o.key}`}
                        type="checkbox"
                        checked={selected.includes(o.key)}
                        onChange={(e) => toggle(o.key, e.target.checked)}
                        className="w-4 h-4 accent-[var(--color-accent)]"
                      />
                      <span className="text-sm">{o.label}</span>
                      <span
                        className={`text-xs whitespace-nowrap text-[var(--foreground-muted)] ${o.filled ? "" : "opacity-60"}`}
                        title="У скольких товаров на витрине поле заполнено"
                      >
                        {o.filled ? `заполнено: ${o.filled}` : "пусто"}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </section>

        {state?.error ? <Alert variant="error">{state.error}</Alert> : null}
        {!dirty && state?.message ? <Alert variant="success">{state.message}</Alert> : null}
        {resetState?.message && !dirty ? <Alert variant="success">{resetState.message}</Alert> : null}

        <div className="flex flex-wrap items-center gap-3 sticky bottom-0 bg-[var(--background)] py-3">
          <Button type="submit" isLoading={saving} disabled={saving || !dirty}>
            Сохранить
          </Button>
          {dirty ? (
            <button type="button" className="btn btn-secondary" onClick={() => setSelected(initial)}>
              Отменить изменения
            </button>
          ) : null}
          {!isDefault ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={resetting}
              onClick={() =>
                startReset(async () => {
                  setResetState(await resetProductCardFields());
                })
              }
            >
              Вернуть набор по умолчанию
            </button>
          ) : null}
          {dirty ? <span className="text-xs text-[var(--foreground-muted)]">Есть несохранённые изменения</span> : null}
        </div>
      </form>

      <aside className="min-w-0">
        <div className="xl:sticky xl:top-4 space-y-2">
          <h3 className="text-sm font-semibold">Предпросмотр</h3>
          {sample ? (
            <>
              <p className="text-xs text-[var(--foreground-muted)]">
                Так «Характеристики» выглядят у товара{" "}
                <Link href={sample.href} target="_blank" className="text-[var(--color-accent)] hover:underline">
                  {sample.name}
                </Link>
                . Пустые у товара поля не показываются.
              </p>
              <div className="card divide-y divide-[var(--border)]">
                {previewRows.map((r) => (
                  <div key={r.key} className="flex justify-between gap-4 py-2.5">
                    <span className="text-sm text-[var(--foreground-muted)] shrink-0">{r.label}</span>
                    <span className="text-sm font-medium text-right break-words min-w-0">{r.value}</span>
                  </div>
                ))}
                {previewVideo ? (
                  <div className="flex justify-between gap-4 py-2.5">
                    <span className="text-sm text-[var(--foreground-muted)]">Видео</span>
                    <span className="text-sm font-medium text-[var(--color-accent)]">Смотреть</span>
                  </div>
                ) : null}
                {!previewRows.length && !previewVideo ? (
                  <p className="py-3 text-sm text-[var(--foreground-muted)]">У этого товара выбранные поля не заполнены.</p>
                ) : null}
              </div>
            </>
          ) : (
            <p className="text-sm text-[var(--foreground-muted)]">
              Товаров с характеристиками пока нет — они появятся после синхронизации с Bazon.
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}
