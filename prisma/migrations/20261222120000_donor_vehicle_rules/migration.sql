-- Совместимость б/у деталей по донору.

-- Происхождение связи товар↔комплектация: пересчёт по донору трогает только
-- свои строки. Существующие строки заводили люди (карточка, импорт, сид).
ALTER TABLE "PartTrim" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'MANUAL';

-- Ручные правила «группа доноров → поколение/модель справочника».
CREATE TABLE "DonorVehicleRule" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "donorKey" TEXT NOT NULL,
    "mark" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "modelId" TEXT,
    "generationId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedByUserId" TEXT,

    CONSTRAINT "DonorVehicleRule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DonorVehicleRule_tenantId_donorKey_key" ON "DonorVehicleRule"("tenantId", "donorKey");
CREATE INDEX "DonorVehicleRule_tenantId_idx" ON "DonorVehicleRule"("tenantId");

-- Модель или поколение убрали из справочника — правило теряет смысл, группа
-- возвращается к автоматическому подбору.
ALTER TABLE "DonorVehicleRule" ADD CONSTRAINT "DonorVehicleRule_modelId_fkey"
  FOREIGN KEY ("modelId") REFERENCES "VehicleModel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DonorVehicleRule" ADD CONSTRAINT "DonorVehicleRule_generationId_fkey"
  FOREIGN KEY ("generationId") REFERENCES "VehicleGeneration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DonorVehicleRule" ADD CONSTRAINT "DonorVehicleRule_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DonorVehicleRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DonorVehicleRule" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "DonorVehicleRule";
CREATE POLICY tenant_isolation ON "DonorVehicleRule"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');
