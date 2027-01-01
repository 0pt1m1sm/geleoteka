-- Остатки без складского модуля.
--
-- Складской модуль (ячейки, журнал движений, инвентаризация) ушёл в отдельный
-- продукт. Сайту от склада нужны две вещи: сколько штук есть и сколько из них
-- уже обещано. Первое — Part."onHand" (у товаров Bazon его ведёт синхронизация),
-- второе — таблица PartHold, одна строка на обещание.
--
-- Старые складские таблицы НЕ удаляются и не меняются: код их больше не читает
-- и не пишет, это архив и путь назад. Удаление — отдельной миграцией.

-- CreateEnum
CREATE TYPE "PartHoldSource" AS ENUM ('ORDER', 'ESTIMATE_LINE');

-- CreateEnum
CREATE TYPE "PartHoldStatus" AS ENUM ('HELD', 'AWAITING_WRITE_OFF', 'CLOSED', 'RELEASED');

-- AlterTable
ALTER TABLE "Part" ADD COLUMN "onHand" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Part" ADD CONSTRAINT "Part_onHand_nonnegative" CHECK ("onHand" >= 0);

-- CreateTable
CREATE TABLE "PartHold" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "status" "PartHoldStatus" NOT NULL DEFAULT 'HELD',
    "sourceType" "PartHoldSource" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "documentType" TEXT,
    "documentId" TEXT,
    "actorUserId" TEXT,
    "issuedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PartHold_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PartHold_qty_positive" CHECK ("qty" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "PartHold_sourceType_sourceId_partId_key" ON "PartHold"("sourceType", "sourceId", "partId");

-- CreateIndex
CREATE INDEX "PartHold_partId_status_idx" ON "PartHold"("partId", "status");

-- CreateIndex
CREATE INDEX "PartHold_status_idx" ON "PartHold"("status");

-- CreateIndex
CREATE INDEX "PartHold_documentType_documentId_idx" ON "PartHold"("documentType", "documentId");

-- CreateIndex
CREATE INDEX "PartHold_tenantId_idx" ON "PartHold"("tenantId");

-- AddForeignKey
ALTER TABLE "PartHold" ADD CONSTRAINT "PartHold_partId_fkey" FOREIGN KEY ("partId") REFERENCES "Part"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Архивная карточка остатка больше не мешает удалить пустой черновик товара.
ALTER TABLE "StockItem" DROP CONSTRAINT "StockItem_partId_fkey";
ALTER TABLE "StockItem" ADD CONSTRAINT "StockItem_partId_fkey" FOREIGN KEY ("partId") REFERENCES "Part"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StockItem" DROP CONSTRAINT IF EXISTS "StockItem_partId_tenant_fkey";
ALTER TABLE "StockItem" ADD CONSTRAINT "StockItem_partId_tenant_fkey"
  FOREIGN KEY ("partId", "tenantId") REFERENCES "Part"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Бронь не может сослаться на товар ЧУЖОГО арендатора.
ALTER TABLE "PartHold" ADD CONSTRAINT "PartHold_tenant_parent_fkey"
  FOREIGN KEY ("partId", "tenantId") REFERENCES "Part"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartHold" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartHold" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "PartHold";
CREATE POLICY tenant_isolation ON "PartHold"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');

-- ── ПЕРЕНОС ДАННЫХ ───────────────────────────────────────────────────────────
-- Идемпотентен: повторный запуск ничего не меняет. Правила таблиц принудительны
-- и для владельца, поэтому на время переноса нужен явный обход.
SELECT set_config('app.rls_bypass', 'on', false);

-- Остаток: сумма по складам (на практике склад один).
UPDATE "Part" p SET "onHand" = s.qty
FROM (SELECT "partId", GREATEST(SUM("quantity"), 0)::int AS qty FROM "StockItem" GROUP BY "partId") s
WHERE s."partId" = p.id AND p."onHand" <> s.qty;

-- Отдано, но в Bazon ещё не списано. Источник: «<документ>:<id>:<строка>:out»,
-- строка — id товара (заказ с сайта) либо id строки сметы.
INSERT INTO "PartHold" ("tenantId", "id", "partId", "qty", "status", "sourceType", "sourceId", "documentType", "documentId", "actorUserId", "issuedAt", "createdAt", "updatedAt")
SELECT p."tenantId", gen_random_uuid()::text, p.id, m."reservedDelta", 'AWAITING_WRITE_OFF',
       CASE WHEN split_part(m."sourceId", ':', 3) = p.id THEN 'ORDER' ELSE 'ESTIMATE_LINE' END::"PartHoldSource",
       CASE WHEN split_part(m."sourceId", ':', 3) = p.id THEN split_part(m."sourceId", ':', 2) ELSE split_part(m."sourceId", ':', 3) END,
       split_part(m."sourceId", ':', 1), split_part(m."sourceId", ':', 2), m."actorUserId", m."createdAt", m."createdAt", CURRENT_TIMESTAMP
FROM "StockMovement" m
JOIN "StockItem" si ON si.id = m."itemId"
JOIN "Part" p ON p.id = si."partId" AND p."tenantId" IS NOT NULL
WHERE m."sourceType" = 'ExternalWriteOff' AND m.reason = 'RESERVATION' AND m."reservedDelta" > 0
  AND NOT EXISTS (SELECT 1 FROM "StockMovement" c WHERE c."sourceType" = 'ExternalWriteOff' AND c."sourceId" = m."sourceId" AND c.reason IN ('RELEASE', 'CONSUMPTION'))
ON CONFLICT ("sourceType", "sourceId", "partId") DO NOTHING;

-- Уже израсходованные строки смет: чтобы повторное закрытие старого наряда не
-- списало деталь второй раз.
INSERT INTO "PartHold" ("tenantId", "id", "partId", "qty", "status", "sourceType", "sourceId", "documentType", "documentId", "actorUserId", "issuedAt", "closedAt", "createdAt", "updatedAt")
SELECT DISTINCT ON (l.id) p."tenantId", gen_random_uuid()::text, p.id, GREATEST(ROUND(l.qty)::int, 1), 'CLOSED', 'ESTIMATE_LINE', l.id,
       d.doc_type, d.doc_id, d.actor, d.at, d.at, d.at, CURRENT_TIMESTAMP
FROM (
  SELECT m."sourceType" AS doc_type, split_part(m."sourceId", ':', 1) AS doc_id, split_part(m."sourceId", ':', 2) AS line_id, m."actorUserId" AS actor, m."createdAt" AS at
  FROM "StockMovement" m WHERE m."sourceType" IN ('RepairOrder', 'PartShipment') AND m.reason = 'CONSUMPTION'
  UNION ALL
  SELECT split_part(m."sourceId", ':', 1), split_part(m."sourceId", ':', 2), split_part(m."sourceId", ':', 3), m."actorUserId", m."createdAt"
  FROM "StockMovement" m WHERE m."sourceType" = 'ExternalWriteOff' AND m.reason IN ('RELEASE', 'CONSUMPTION')
) d
JOIN "EstimateLine" l ON l.id = d.line_id AND l."partId" IS NOT NULL
JOIN "Part" p ON p.id = l."partId" AND p."tenantId" IS NOT NULL
ORDER BY l.id, d.at
ON CONFLICT ("sourceType", "sourceId", "partId") DO NOTHING;

-- Живые брони заказов с сайта. Заказа больше нет (удалили сделку) — держать
-- нечего: раньше такая бронь оставалась навсегда.
INSERT INTO "PartHold" ("tenantId", "id", "partId", "qty", "status", "sourceType", "sourceId", "actorUserId", "createdAt", "updatedAt")
SELECT p."tenantId", gen_random_uuid()::text, p.id, m."reservedDelta", 'HELD', 'ORDER', split_part(m."sourceId", ':', 1), m."actorUserId", m."createdAt", CURRENT_TIMESTAMP
FROM "StockMovement" m
JOIN "StockItem" si ON si.id = m."itemId"
JOIN "Part" p ON p.id = si."partId" AND p."tenantId" IS NOT NULL
WHERE m."sourceType" = 'PartShipmentHold' AND m.reason = 'RESERVATION' AND m."reservedDelta" > 0
  AND EXISTS (SELECT 1 FROM "PartOrder" o WHERE o.id = split_part(m."sourceId", ':', 1))
  AND NOT EXISTS (
    SELECT 1 FROM "StockMovement" c WHERE c."sourceId" = m."sourceId"
      AND ((c."sourceType" = 'PartShipmentHold' AND c.reason IN ('RELEASE', 'CONSUMPTION')) OR (c."sourceType" = 'PartShipment' AND c.reason = 'CONSUMPTION')))
ON CONFLICT ("sourceType", "sourceId", "partId") DO NOTHING;

-- Живые брони строк смет: сколько строка держит на самом деле, по журналу.
INSERT INTO "PartHold" ("tenantId", "id", "partId", "qty", "status", "sourceType", "sourceId", "createdAt", "updatedAt")
SELECT p."tenantId", gen_random_uuid()::text, p.id, h.qty, 'HELD', 'ESTIMATE_LINE', l.id, h.at, CURRENT_TIMESTAMP
FROM (
  SELECT split_part(m."sourceId", ':', 1) AS line_id, SUM(m."reservedDelta")::int AS qty, MIN(m."createdAt") AS at
  FROM "StockMovement" m WHERE m."sourceType" = 'EstimateLine' GROUP BY 1
) h
JOIN "EstimateLine" l ON l.id = h.line_id AND l."partId" IS NOT NULL
JOIN "Part" p ON p.id = l."partId" AND p."tenantId" IS NOT NULL
WHERE h.qty > 0
ON CONFLICT ("sourceType", "sourceId", "partId") DO NOTHING;

-- «Разложен по ячейкам больше, чем остаток» больше не бывает.
UPDATE "IntegrationIssue" SET status = 'RESOLVED', "resolvedAt" = CURRENT_TIMESTAMP WHERE kind = 'BINS_EXCEED_STOCK' AND status = 'OPEN';

SELECT set_config('app.rls_bypass', '', false);
