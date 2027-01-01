export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { getActiveModelsWithTrims } from "@/lib/vehicle-catalog";
import { PartEditForm } from "@/components/admin/PartEditForm";
import { PartStock } from "@/components/admin/PartStock";
import { isExternallyManaged } from "@/lib/stock/holds";
import { DONOR_SOURCE } from "@/lib/parts/part-trims";

interface Props {
  params: Promise<{ id: string }>;
}

export default async function EditPartPage({ params }: Props) {
  // Через шов изоляции: условие по арендатору добавляется само.
  const db = await tenantDb();
  await requireRole(["ADMIN", "MANAGER"]);
  const { id } = await params;

  const [part, categories, models, externallyManaged] = await Promise.all([
    db.part.findUnique({
      where: { id },
      include: {
        partTrims: {
          select: {
            trimId: true,
            source: true,
            trim: { select: { generation: { select: { code: true, model: { select: { name: true } } } } } },
          },
        },
        reference: { select: { name: true } },
      },
    }),
    db.partCategory.findMany({ orderBy: { sortOrder: "asc" } }),
    getActiveModelsWithTrims(),
    isExternallyManaged(db, id),
  ]);

  if (!part) notFound();

  const p = part as Record<string, unknown>;
  const partTrims =
    (p.partTrims as Array<{
      trimId: string;
      source: string;
      trim: { generation: { code: string; model: { name: string } } };
    }>) ?? [];
  // В выборе — только ручные связи; связи по донору пересчитываются сами и
  // показаны отдельной строкой (lib/parts/part-trims.ts).
  const manualTrims = partTrims.filter((pt) => pt.source !== DONOR_SOURCE);
  const donorFitment = partTrims
    .filter((pt) => pt.source === DONOR_SOURCE)
    .map((pt) => `${pt.trim.generation.model.name} ${pt.trim.generation.code}`);
  const serialized = {
    id: p.id as string,
    article: p.article as string,
    name: p.name as string,
    description: (p.description as string) ?? "",
    price: p.price as number,
    compareAtPrice: (p.compareAtPrice as number) ?? 0,
    weightGrams: (p.weightGrams as number | null) ?? null,
    quantity: p.onHand as number,
    isOEM: p.isOEM as boolean,
    isActive: p.isActive as boolean,
    categoryId: (p.categoryId as string) ?? "",
    trimIds: manualTrims.map((pt) => pt.trimId),
    donorFitment,
    photos: ((p.photos as string[]) ?? []),
    condition: (p.condition as "NEW" | "USED" | "REFURBISHED") ?? "NEW",
    conditionNote: (p.conditionNote as string | null) ?? "",
    originNote: (p.originNote as string | null) ?? "",
    officialName: (p.reference as { name: string } | null)?.name ?? null,
  };

  const cats = categories.map((c: Record<string, unknown>) => ({
    id: c.id as string,
    name: c.name as string,
  }));

  return (
    <div className="max-w-2xl">
      <h1 className="text-display text-2xl font-bold mb-6">Редактировать запчасть</h1>
      <PartEditForm part={serialized} categories={cats} models={models} externallyManaged={externallyManaged} />
      <PartStock partId={p.id as string} onHand={p.onHand as number} inBazon={externallyManaged} />
    </div>
  );
}
