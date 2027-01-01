export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { roleHasPermission } from "@/lib/authz";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader } from "@/components/ui";
import { groupDonors, ruleToChoice, type DonorGroup } from "@/lib/parts/donor-fitment";
import { loadDonorRules, loadFitmentCatalog, loadPartDonors } from "@/lib/parts/donor-fitment-sync";
import { DonorVehicleRulesForm, type DonorRulesModel } from "@/components/admin/DonorVehicleRulesForm";

export default async function DonorVehiclesPage(): Promise<React.ReactElement> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!(await roleHasPermission(session.permissionRole, "settings.manage"))) redirect("/");

  const db = await tenantDb();
  const [catalog, rules, donors] = await Promise.all([loadFitmentCatalog(db), loadDonorRules(db), loadPartDonors(db)]);
  const { groups, withoutDonor } = groupDonors(donors.map((d) => d.donor));

  // Правила групп, которых сейчас нет среди товаров (донор продан, переименован), —
  // тоже в списке: иначе их не увидеть и не снять.
  const present = new Set(groups.map((g) => g.key));
  const orphaned: DonorGroup[] = [...rules.values()]
    .filter((r) => !present.has(r.donorKey))
    .map((r) => ({ key: r.donorKey, mark: r.mark, model: r.model, body: r.body, parts: 0, years: [] }));
  const allGroups = [...groups, ...orphaned];

  const initial: Record<string, string> = {};
  for (const [key, rule] of rules) initial[key] = ruleToChoice(rule);

  const byModel = new Map<string, DonorRulesModel>();
  for (const g of catalog.generations) {
    const m = byModel.get(g.modelId) ?? { id: g.modelId, name: g.modelName, generations: [] };
    m.generations.push(g);
    byModel.set(g.modelId, m);
  }
  const models = [...byModel.values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Настройки · Витрина"
        title="Доноры и кузова"
        description="Как машины-доноры из Bazon ложатся на справочник кузовов сайта. От этого зависит, найдётся ли б/у деталь в подборе по машине."
      />
      <Card>
        <CardHeader>
          <CardTitle>Соответствие</CardTitle>
          <CardDescription>
            В Bazon у б/у детали записан донор свободным текстом — марка, модель, кузов, год. Фильтр каталога работает по
            справочнику сайта (модель → поколение), поэтому каждую группу доноров нужно сопоставить с поколением.
            Обычно это происходит автоматически — по коду кузова и году. Если автоматика ошиблась или не справилась,
            выберите поколение вручную; «поколение по году донора» подходит, когда кузов в Bazon записан неточно.
            Изменения применяются сразу, без ожидания синхронизации. Деталь привязывается к поколению целиком.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {allGroups.length === 0 ? (
            <p className="text-sm text-[var(--foreground-muted)]">
              Товаров с донором пока нет. Они появятся после синхронизации с{" "}
              <Link href="/admin/settings/bazon" className="text-[var(--color-accent)] hover:underline">
                Bazon
              </Link>
              .
            </p>
          ) : (
            <DonorVehicleRulesForm
              // Без key: после сохранения выбор в форме уже равен сохранённому,
              // а пересоздание стёрло бы сообщение об итоге.
              groups={allGroups}
              catalog={catalog.generations}
              models={models}
              initial={initial}
            />
          )}
          {withoutDonor > 0 ? (
            <p className="mt-4 text-xs text-[var(--foreground-muted)]">
              Товаров из Bazon без донора: {withoutDonor}. Bazon не отдаёт применимость деталей через API, поэтому для них
              совместимость с машиной задаётся вручную в карточке товара.
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
