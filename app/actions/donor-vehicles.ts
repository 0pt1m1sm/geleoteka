"use server";

/**
 * Правила «донор → справочник кузовов» (/admin/settings/donor-vehicles).
 * Сохранение сразу пересчитывает совместимость б/у деталей — фильтр по машине
 * на витрине меняется без ожидания синхронизации. Доступ — «Настройки»
 * (settings.manage), изменения — в журнал.
 */

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/authz";
import { recordAudit } from "@/lib/audit";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { choiceToRule, donorKey, ruleToChoice } from "@/lib/parts/donor-fitment";
import { applyDonorFitments, loadDonorRules, loadFitmentCatalog } from "@/lib/parts/donor-fitment-sync";

const PAGE = "/admin/settings/donor-vehicles";
const MAX_ROWS = 2000;
const MAX_TEXT = 200;

export interface DonorRulesActionState {
  error: string | null;
  message?: string | null;
}

interface SubmittedRow {
  mark: string;
  model: string;
  body: string;
  choice: string;
}

function parseRows(raw: FormDataEntryValue | null): SubmittedRow[] | null {
  if (typeof raw !== "string" || raw.length > 1_000_000) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(data) || data.length > MAX_ROWS) return null;
  const out: SubmittedRow[] = [];
  for (const r of data) {
    if (!r || typeof r !== "object") return null;
    const { mark, model, body, choice } = r as Record<string, unknown>;
    if ([mark, model, body, choice].some((v) => typeof v !== "string" || v.length > MAX_TEXT)) return null;
    out.push({ mark: mark as string, model: model as string, body: body as string, choice: choice as string });
  }
  return out;
}

export async function saveDonorRules(
  _prev: DonorRulesActionState | null,
  formData: FormData,
): Promise<DonorRulesActionState> {
  const actor = await requirePermission("settings.manage");
  const rows = parseRows(formData.get("rules"));
  if (!rows) return { error: "Не удалось прочитать изменения — обновите страницу и попробуйте снова." };

  const db = await tenantDb();
  const [catalog, existing] = await Promise.all([loadFitmentCatalog(db), loadDonorRules(db)]);
  const generationIds = new Set(catalog.generations.map((g) => g.id));
  const modelIds = new Set(catalog.generations.map((g) => g.modelId));

  const changes: Array<{ donor: string; from: string; to: string }> = [];
  for (const row of rows) {
    const key = donorKey(row);
    if (key === "||") continue;
    const rule = choiceToRule(row.choice);
    if (rule === null) return { error: "Неизвестный вариант соответствия." };
    if (rule?.generationId && !generationIds.has(rule.generationId)) {
      return { error: "Выбранного поколения больше нет в справочнике — обновите страницу." };
    }
    if (rule?.modelId && !modelIds.has(rule.modelId)) {
      return { error: "Выбранной модели больше нет в справочнике — обновите страницу." };
    }
    const before = existing.get(key);
    const from = ruleToChoice(before);
    if (from === row.choice) continue;
    const label = [row.mark, row.model, row.body].filter(Boolean).join(" ");
    changes.push({ donor: label, from, to: row.choice });

    if (rule === undefined) {
      if (before) await db.donorVehicleRule.delete({ where: { id: before.id } });
    } else if (before) {
      await db.donorVehicleRule.update({
        where: { id: before.id },
        data: { modelId: rule.modelId, generationId: rule.generationId, updatedByUserId: actor.id },
      });
    } else {
      // tenantId проставляет шов изоляции (lib/tenant/scope.ts) — тип Prisma
      // об этом не знает и требует поле явно.
      type CreateData = Parameters<typeof db.donorVehicleRule.create>[0]["data"];
      await db.donorVehicleRule.create({
        data: {
          donorKey: key,
          mark: row.mark.trim(),
          model: row.model.trim(),
          body: row.body.trim(),
          modelId: rule.modelId,
          generationId: rule.generationId,
          updatedByUserId: actor.id,
        } as unknown as CreateData,
      });
    }
  }

  if (!changes.length) return { error: null, message: "Изменений не было." };

  const stats = await applyDonorFitments(db);
  await recordAudit({
    actor,
    action: "settings.donor_rules_update",
    targetType: "DonorVehicleRule",
    targetId: "donor-rules",
    targetLabel: "Доноры и кузова",
    metadata: { changes: changes.slice(0, 50), fitment: stats },
  });
  revalidatePath(PAGE);
  return {
    error: null,
    message: `Сохранено. В подборе по машине ${stats.linked} из ${stats.withDonor} товаров с донором; совместимость обновлена у ${stats.changed}.`,
  };
}
