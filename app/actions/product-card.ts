"use server";

/**
 * Конфигурация карточки товара (/admin/settings/product-card): какие
 * характеристики видит покупатель. Одна на витрину, действует сразу на все
 * товары. Доступ — «Настройки» (settings.manage), каждое изменение — в журнал.
 */

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/authz";
import { recordAudit } from "@/lib/audit";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { DEFAULT_CARD_FIELDS, parseCardFields } from "@/lib/parts/card-fields";

const PAGE = "/admin/settings/product-card";

export interface ProductCardActionState {
  error: string | null;
  message?: string | null;
}

async function store(fields: string[] | null, actor: Awaited<ReturnType<typeof requirePermission>>): Promise<void> {
  const db = await tenantDb();
  const existing = (await db.productCardConfig.findFirst({ select: { id: true, fields: true } })) as {
    id: string;
    fields: unknown;
  } | null;
  const before = existing ? (parseCardFields(existing.fields) ?? []) : [...DEFAULT_CARD_FIELDS];
  let id = existing?.id ?? "";
  if (fields === null) {
    // Сброс: строки нет — действует умолчание из кода.
    if (existing) await db.productCardConfig.delete({ where: { id: existing.id } });
  } else if (existing) {
    await db.productCardConfig.update({ where: { id: existing.id }, data: { fields, updatedByUserId: actor.id } });
  } else {
    // tenantId проставляет шов изоляции (lib/tenant/scope.ts) — тип Prisma
    // об этом не знает и требует поле явно.
    type CreateData = Parameters<typeof db.productCardConfig.create>[0]["data"];
    const created = (await db.productCardConfig.create({
      data: { fields, updatedByUserId: actor.id } as unknown as CreateData,
      select: { id: true },
    })) as { id: string };
    id = created.id;
  }
  await recordAudit({
    actor,
    action: "settings.product_card_update",
    targetType: "ProductCardConfig",
    targetId: id || "default",
    targetLabel: "Карточка товара",
    metadata: { from: before, to: fields ?? [...DEFAULT_CARD_FIELDS], reset: fields === null },
  });
  revalidatePath(PAGE);
}

export async function saveProductCardFields(
  _prev: ProductCardActionState | null,
  formData: FormData,
): Promise<ProductCardActionState> {
  const session = await requirePermission("settings.manage");
  // Порядок отмеченных полей = порядок строк в карточке.
  const fields = parseCardFields(formData.getAll("fields").map(String)) ?? [];
  await store(fields, session);
  return { error: null, message: "Сохранено. Карточки товаров уже показывают новый набор полей." };
}

export async function resetProductCardFields(): Promise<ProductCardActionState> {
  const session = await requirePermission("settings.manage");
  await store(null, session);
  return { error: null, message: "Возвращён набор полей по умолчанию." };
}
