-- Заказ с сайта становится сделкой в Bazon.
--
-- externalQty: сколько из брони уже держит резервом сам Bazon. Остаток из Bazon
-- приходит за вычетом резервов, и без этой отметки деталь вычлась бы дважды.
ALTER TABLE "PartHold" ADD COLUMN "externalQty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PartHold" ADD CONSTRAINT "PartHold_externalQty_range" CHECK ("externalQty" >= 0 AND "externalQty" <= "qty");

CREATE TYPE "ExternalSaleStatus" AS ENUM ('QUEUED', 'OPEN', 'ATTENTION', 'DONE', 'CANCELED');

CREATE TABLE "ExternalSale" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" TEXT,
    "status" "ExternalSaleStatus" NOT NULL DEFAULT 'QUEUED',
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "externalId" TEXT,
    "externalNumber" TEXT,
    "externalState" TEXT,
    "sum" DOUBLE PRECISION,
    "paid" DOUBLE PRECISION,
    "sentAt" TIMESTAMP(3),
    "reservedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalSale_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExternalSale_connectionId_orderId_key" ON "ExternalSale"("connectionId", "orderId");
CREATE INDEX "ExternalSale_connectionId_status_idx" ON "ExternalSale"("connectionId", "status");
CREATE INDEX "ExternalSale_orderId_idx" ON "ExternalSale"("orderId");
CREATE INDEX "ExternalSale_tenantId_idx" ON "ExternalSale"("tenantId");

ALTER TABLE "ExternalSale" ADD CONSTRAINT "ExternalSale_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExternalSale" ADD CONSTRAINT "ExternalSale_tenant_connection_fkey"
  FOREIGN KEY ("tenantId", "connectionId") REFERENCES "IntegrationConnection"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ExternalSale" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ExternalSale" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ExternalSale";
CREATE POLICY tenant_isolation ON "ExternalSale"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');

-- Отправка сделок включается отдельно и только после успешной пробной. Колонками,
-- а не в settings: настройки переписывает проход синхронизации, и выключенное
-- могло бы включиться обратно.
ALTER TABLE "IntegrationConnection" ADD COLUMN "salesEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "IntegrationConnection" ADD COLUMN "salesTrialAt" TIMESTAMP(3);
