import "server-only";

import { cache } from "react";
import { tenantDb } from "@/lib/tenant/scoped-db";
import { cardConfigFrom, type CardFieldsConfig } from "@/lib/parts/card-fields";

/**
 * Конфигурация карточки текущего арендатора. Один запрос на рендер: карточка
 * и метаданные страницы делят результат через React cache.
 */
export const loadCardFieldsConfig = cache(async (): Promise<CardFieldsConfig> => {
  const db = await tenantDb();
  const row = (await db.productCardConfig.findFirst({ select: { fields: true } })) as { fields: unknown } | null;
  return cardConfigFrom(row ? row.fields : undefined);
});
