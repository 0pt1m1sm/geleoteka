-- Сделкой в Bazon становится и согласованная смета (заказ-наряд).
--
-- Колонки "orderId" и "orderNumber" теперь означают источник вообще; имена не
-- меняем: во время обновления с таблицей ещё работает прежняя версия сайта.
CREATE TYPE "ExternalSaleSource" AS ENUM ('ORDER', 'ESTIMATE');
ALTER TABLE "ExternalSale" ADD COLUMN "sourceType" "ExternalSaleSource" NOT NULL DEFAULT 'ORDER';

-- На одну смету сделок может быть несколько: часть деталей приезжает позже.
DROP INDEX "ExternalSale_connectionId_orderId_key";

-- Какой сделке принадлежит бронь. Строка сметы может исчезнуть вместе со
-- сметой, а отданную деталь всё равно должна закрыть выдача сделки.
ALTER TABLE "PartHold" ADD COLUMN "saleId" TEXT;
CREATE INDEX "PartHold_saleId_idx" ON "PartHold"("saleId");
SELECT set_config('app.rls_bypass', 'on', false);
UPDATE "PartHold" h SET "saleId" = s."id"
  FROM "ExternalSale" s
  WHERE h."sourceType" = 'ORDER' AND h."sourceId" = s."orderId" AND h."tenantId" = s."tenantId"
    -- Собственные товары сайта в сделку не входят.
    AND EXISTS (SELECT 1 FROM "ExternalLink" l
                WHERE l."connectionId" = s."connectionId" AND l."entityType" = 'PART' AND l."localId" = h."partId");
SELECT set_config('app.rls_bypass', '', false);
