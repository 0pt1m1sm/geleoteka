-- Конфигурация карточки товара: одна на арендатора.
CREATE TABLE "ProductCardConfig" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedByUserId" TEXT,

    CONSTRAINT "ProductCardConfig_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProductCardConfig_tenantId_key" ON "ProductCardConfig"("tenantId");

-- Арендатор — внешним ключом: конфигурация без живого арендатора бессмысленна.
ALTER TABLE "ProductCardConfig" ADD CONSTRAINT "ProductCardConfig_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Изоляция: те же правила, что у остальных таблиц арендатора.
ALTER TABLE "ProductCardConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductCardConfig" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ProductCardConfig";
CREATE POLICY tenant_isolation ON "ProductCardConfig"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');
