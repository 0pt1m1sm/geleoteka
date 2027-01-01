"use client";

import { useActionState, useMemo, useState } from "react";
import { Alert, Badge, Button } from "@/components/ui";
import { saveDonorRules } from "@/app/actions/donor-vehicles";
import {
  choiceToRule,
  resolveFitment,
  type CatalogGeneration,
  type DonorGroup,
  type FitmentResult,
  type RuleChoice,
} from "@/lib/parts/donor-fitment";

export interface DonorRulesModel {
  id: string;
  name: string;
  generations: CatalogGeneration[];
}

interface Props {
  groups: DonorGroup[];
  catalog: CatalogGeneration[];
  models: DonorRulesModel[];
  /** Сохранённый выбор по ключу группы; нет ключа — «auto». */
  initial: Record<string, RuleChoice>;
}

const REASON: Record<NonNullable<FitmentResult["reason"]>, string> = {
  NO_DONOR: "донор не указан",
  NO_BRAND: "марки нет в справочнике",
  NO_CANDIDATES: "в справочнике нет такого кузова",
  AMBIGUOUS: "подходит несколько поколений",
  NO_YEAR_MATCH: "год донора не попадает ни в одно поколение",
};

function yearsLabel(from: number, to: number | null): string {
  return `${from}–${to ?? "н.в."}`;
}

/**
 * Соответствие групп доноров справочнику кузовов. Итог по годам считается
 * прямо в браузере той же функцией, что и на сервере (lib/parts/donor-fitment.ts),
 * поэтому предпросмотр совпадает с тем, что получит витрина.
 */
export function DonorVehicleRulesForm({ groups, catalog, models, initial }: Props): React.ReactElement {
  const [choices, setChoices] = useState<Record<string, RuleChoice>>(initial);
  const [state, action, saving] = useActionState(saveDonorRules, null);
  const genById = useMemo(() => new Map(catalog.map((g) => [g.id, g])), [catalog]);

  const choiceOf = (key: string): RuleChoice => choices[key] ?? "auto";
  const dirtyKeys = groups.filter((g) => choiceOf(g.key) !== (initial[g.key] ?? "auto")).map((g) => g.key);
  const dirty = dirtyKeys.length > 0;

  const genLabel = (id: string | null): string => {
    const g = id ? genById.get(id) : undefined;
    return g ? `${g.modelName} ${g.code} (${yearsLabel(g.yearFrom, g.yearTo)})` : "—";
  };

  const rows = groups.map((group) => {
    const choice = choiceOf(group.key);
    const rule = choiceToRule(choice) ?? undefined;
    const perYear = group.years.map((y) => ({
      ...y,
      result: resolveFitment({ mark: group.mark, model: group.model, body: group.body, year: y.year }, rule, catalog),
    }));
    const auto = group.years.map((y) =>
      resolveFitment({ mark: group.mark, model: group.model, body: group.body, year: y.year }, undefined, catalog),
    );
    const linkedParts = perYear.filter((y) => y.result.generationId).reduce((s, y) => s + y.parts, 0);
    return { group, choice, perYear, auto, linkedParts };
  });

  const total = groups.reduce((s, g) => s + g.parts, 0);
  const linked = rows.reduce((s, r) => s + r.linkedParts, 0);
  const ignored = rows.filter((r) => r.choice === "none").reduce((s, r) => s + r.group.parts, 0);
  const unmatched = total - linked - ignored;

  // Автоподбор одной строкой для пункта «Автоматически»: «→ G-Class W463» или «→ не подобрано».
  function autoSummary(auto: FitmentResult[]): string {
    const ids = [...new Set(auto.map((a) => a.generationId))];
    if (ids.length === 1 && ids[0]) return `→ ${genLabel(ids[0])}`;
    if (ids.every((id) => id)) return "→ по году донора";
    if (ids.some((id) => id)) return "→ частично";
    return "→ не подобрано";
  }

  const payload = JSON.stringify(
    groups.map((g) => ({ mark: g.mark, model: g.model, body: g.body, choice: choiceOf(g.key) })),
  );

  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="rules" value={payload} />

      <div className="flex flex-wrap gap-2 text-sm">
        <Badge variant="success">В подборе по машине: {linked}</Badge>
        {unmatched > 0 ? <Badge variant="warning">Не сопоставлено: {unmatched}</Badge> : null}
        {ignored > 0 ? <Badge variant="neutral">Не связывать: {ignored}</Badge> : null}
        <span className="text-[var(--foreground-muted)] self-center">из {total} товаров с донором</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-[var(--foreground-muted)] border-b border-[var(--border)]">
              <th className="py-2 pr-4 font-medium">Донор в Bazon</th>
              <th className="py-2 pr-4 font-medium">Товаров</th>
              <th className="py-2 pr-4 font-medium min-w-[16rem]">Соответствие</th>
              <th className="py-2 font-medium">Итог по годам донора</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ group, choice, perYear, auto }) => {
              const id = `donor-rule-${group.key.replace(/[^A-Za-z0-9А-Яа-яЁё]/g, "-")}`;
              const changed = choice !== (initial[group.key] ?? "auto");
              const missing = perYear.some((y) => !y.result.generationId) && choice !== "none";
              return (
                <tr key={group.key} className="border-b border-[var(--border)] align-top">
                  <td className="py-3 pr-4">
                    <label htmlFor={id} className="font-medium">
                      {[group.mark, group.model].filter(Boolean).join(" ") || "—"}
                    </label>
                    <div className="text-xs text-[var(--foreground-muted)]">
                      кузов: {group.body || "не указан"}
                    </div>
                  </td>
                  <td className="py-3 pr-4 tabular-nums">{group.parts}</td>
                  <td className="py-3 pr-4">
                    <select
                      id={id}
                      className={`input ${changed ? "border-[var(--color-accent)]" : ""}`}
                      value={choice}
                      onChange={(e) => setChoices((prev) => ({ ...prev, [group.key]: e.target.value }))}
                    >
                      <option value="auto">Автоматически {autoSummary(auto)}</option>
                      <option value="none">Не связывать с машиной</option>
                      {models.map((m) => (
                        <optgroup key={m.id} label={m.name}>
                          <option value={`model:${m.id}`}>{m.name}: поколение по году донора</option>
                          {m.generations.map((g) => (
                            <option key={g.id} value={`gen:${g.id}`}>
                              {m.name} {g.code} ({yearsLabel(g.yearFrom, g.yearTo)})
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </td>
                  <td className="py-3">
                    {choice === "none" ? (
                      <span className="text-[var(--foreground-muted)]">в подборе по машине не участвует</span>
                    ) : (
                      <ul className="space-y-1">
                        {perYear.map((y) => (
                          <li key={String(y.year)} className="flex flex-wrap gap-x-2">
                            <span className="text-[var(--foreground-muted)] tabular-nums">
                              {y.year ?? "год не указан"} · {y.parts} шт.
                            </span>
                            {y.result.generationId ? (
                              <span>→ {genLabel(y.result.generationId)}</span>
                            ) : (
                              <span className="text-[var(--color-warning)]">
                                не сопоставлено
                                {y.result.reason ? ` — ${REASON[y.result.reason]}` : ""}
                                {y.result.candidates?.length
                                  ? ` (${y.result.candidates.map((c) => genById.get(c)?.code ?? "?").join(", ")})`
                                  : ""}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {missing ? (
                      <p className="mt-1 text-xs text-[var(--foreground-muted)]">
                        Выберите поколение или модель вручную, иначе эти товары не найдутся по машине.
                      </p>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {state?.error ? <Alert variant="error">{state.error}</Alert> : null}
      {!dirty && state?.message ? <Alert variant="success">{state.message}</Alert> : null}

      <div className="flex flex-wrap items-center gap-3 sticky bottom-0 bg-[var(--background)] py-3">
        <Button type="submit" isLoading={saving} disabled={saving || !dirty}>
          {dirty ? `Сохранить (${dirtyKeys.length})` : "Нет изменений"}
        </Button>
        {dirty ? (
          <Button type="button" variant="ghost" onClick={() => setChoices(initial)} disabled={saving}>
            Отменить изменения
          </Button>
        ) : null}
      </div>
    </form>
  );
}
