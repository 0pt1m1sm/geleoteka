export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { roleHasPermission } from "@/lib/authz";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader } from "@/components/ui";
import { parseSettings } from "@/lib/integrations/bazon/catalog";
import { GROUP_LABELS, listBazonFields, type BazonFieldGroup } from "@/lib/integrations/bazon/fields";
import { loadBazonConnection } from "@/lib/integrations/bazon/runtime";
import { readPartAttributes } from "@/lib/parts/attributes";
import { VIDEO_FIELD } from "@/lib/parts/card-fields";
import { loadCardFieldsConfig } from "@/lib/parts/card-fields-config";
import {
  ProductCardFieldsForm,
  type CardFieldGroup,
  type CardFieldOption,
  type CardPreviewSample,
} from "@/components/admin/ProductCardFieldsForm";

const GROUP_ORDER: BazonFieldGroup[] = ["part", "donor", "logistics", "wheel", "compliance", "service", "internal"];
const GROUP_HINT: Partial<Record<BazonFieldGroup, string>> = {
  service: "для объявлений и выгрузок, покупателю обычно не нужны",
  internal: "покупателю показывать не стоит",
};

/** Сколько товаров просматриваем для счётчиков и примера. */
const SCAN_LIMIT = 5000;

export default async function ProductCardSettingsPage(): Promise<React.ReactElement> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!(await roleHasPermission(session.permissionRole, "settings.manage"))) redirect("/");

  const db = await tenantDb();
  const [config, conn, parts] = await Promise.all([
    loadCardFieldsConfig(),
    loadBazonConnection(db),
    db.part.findMany({
      where: { isActive: true },
      select: { name: true, slug: true, sku: true, attributes: true, videoUrl: true, reference: { select: { oem: true } } },
      orderBy: { updatedAt: "desc" },
      take: SCAN_LIMIT,
    }) as Promise<
      Array<{ name: string; slug: string; sku: string; attributes: unknown; videoUrl: string | null; reference: { oem: string } | null }>
    >,
  ]);

  // Каталог полей: всё, что знает Bazon (реестр + словарь + замеченное в товарах).
  const settings = parseSettings(conn?.settings);
  const catalog = listBazonFields(settings.fieldDefs, settings.seenFields);

  // Заполненность по живым товарам и пример для предпросмотра — товар, у
  // которого заполнено больше всего полей.
  const filled = new Map<string, number>();
  let sample: CardPreviewSample | null = null;
  let sampleSize = 0;
  for (const p of parts) {
    const rows = readPartAttributes(p.attributes);
    for (const r of rows) if (r.key) filled.set(r.key, (filled.get(r.key) ?? 0) + 1);
    if (p.videoUrl) filled.set(VIDEO_FIELD, (filled.get(VIDEO_FIELD) ?? 0) + 1);
    const size = rows.length + (p.videoUrl ? 1 : 0);
    if (size > sampleSize) {
      sampleSize = size;
      sample = {
        name: p.name,
        href: p.reference ? `/parts/oem/${p.reference.oem}?v=${encodeURIComponent(p.sku)}` : `/parts/${p.slug}`,
        rows,
        hasVideo: Boolean(p.videoUrl),
      };
    }
  }

  const known = new Set(catalog.map((f) => f.key));
  const options: CardFieldOption[] = [
    ...catalog.map((f) => ({ key: f.key, label: f.label, group: f.group, filled: filled.get(f.key) ?? 0 })),
    // Выбранное раньше, но сейчас неизвестное источнику, — чтобы его можно было снять.
    ...config.fields
      .filter((k) => !known.has(k))
      .map((k) => ({ key: k, label: k, group: "service", filled: filled.get(k) ?? 0 })),
  ];
  const groups: CardFieldGroup[] = GROUP_ORDER.map((g) => ({ id: g, label: GROUP_LABELS[g], hint: GROUP_HINT[g] }));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Настройки · Витрина"
        title="Карточка товара"
        description="Какие характеристики видит покупатель на странице запчасти. Одна настройка на весь магазин: действует сразу на все товары."
      />
      <Card>
        <CardHeader>
          <CardTitle>Характеристики</CardTitle>
          <CardDescription>
            Значения берутся из Bazon при синхронизации и хранятся у товара полностью — здесь выбирается только, что из них
            показать и в каком порядке. Номер детали, состояние (новая или б/у), цена и наличие показываются всегда.
            {conn ? null : (
              <>
                {" "}
                Bazon ещё не подключён — <Link href="/admin/settings/bazon" className="text-[var(--color-accent)] hover:underline">подключить</Link>.
              </>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ProductCardFieldsForm
            // Пересоздать форму после сохранения или сброса: её состояние
            // начинается с сохранённой конфигурации.
            key={`${config.isDefault}:${config.fields.join(",")}`}
            options={options}
            groups={groups}
            initial={[...config.fields]}
            isDefault={config.isDefault}
            sample={sample}
          />
        </CardContent>
      </Card>
    </div>
  );
}
