-- Интеграция с внешними учётными системами (Bazon).
--
-- Четыре таблицы, все принадлежат арендатору: подключение (секреты только
-- шифротекстом), связи «наша запись ↔ внешняя», задачи на разбор и журнал
-- проходов синхронизации. Миграция аддитивная: существующие таблицы не
-- меняются, новые пустые и ничего не делают, пока подключение не включено.
-- План: docs/integrations/bazon-integration-plan.md

-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('BAZON');

-- CreateEnum
CREATE TYPE "IntegrationMode" AS ENUM ('OFF', 'SHADOW', 'READ_APPLY', 'PAUSED');

-- CreateEnum
CREATE TYPE "IntegrationIssueStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateTable
CREATE TABLE "IntegrationConnection" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "mode" "IntegrationMode" NOT NULL DEFAULT 'OFF',
    "credentialsEnc" TEXT,
    "accessTokenEnc" TEXT,
    "refreshTokenEnc" TEXT,
    "accessExpiresAt" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "settings" JSONB NOT NULL DEFAULT '{}',
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "syncRequestedAt" TIMESTAMP(3),
    "lastSyncStartedAt" TIMESTAMP(3),
    "lastSyncFinishedAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastShadowSuccessAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalLink" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "localId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "applied" JSONB NOT NULL DEFAULT '{}',
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IntegrationIssue" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "externalId" TEXT NOT NULL DEFAULT '',
    "message" TEXT NOT NULL,
    "status" "IntegrationIssueStatus" NOT NULL DEFAULT 'OPEN',
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "IntegrationIssue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IntegrationRun" (
    "tenantId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "mode" "IntegrationMode" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "errorCode" TEXT,
    "stats" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "IntegrationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IntegrationConnection_tenantId_idx" ON "IntegrationConnection"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationConnection_tenantId_provider_key" ON "IntegrationConnection"("tenantId", "provider");

-- CreateIndex
CREATE INDEX "ExternalLink_entityType_localId_idx" ON "ExternalLink"("entityType", "localId");

-- CreateIndex
CREATE INDEX "ExternalLink_tenantId_idx" ON "ExternalLink"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalLink_connectionId_entityType_externalId_key" ON "ExternalLink"("connectionId", "entityType", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalLink_connectionId_entityType_localId_key" ON "ExternalLink"("connectionId", "entityType", "localId");

-- CreateIndex
CREATE INDEX "IntegrationIssue_connectionId_status_idx" ON "IntegrationIssue"("connectionId", "status");

-- CreateIndex
CREATE INDEX "IntegrationIssue_tenantId_idx" ON "IntegrationIssue"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationIssue_connectionId_kind_externalId_key" ON "IntegrationIssue"("connectionId", "kind", "externalId");

-- CreateIndex
CREATE INDEX "IntegrationRun_connectionId_startedAt_idx" ON "IntegrationRun"("connectionId", "startedAt");

-- CreateIndex
CREATE INDEX "IntegrationRun_tenantId_idx" ON "IntegrationRun"("tenantId");

-- AddForeignKey
ALTER TABLE "ExternalLink" ADD CONSTRAINT "ExternalLink_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationIssue" ADD CONSTRAINT "IntegrationIssue_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IntegrationRun" ADD CONSTRAINT "IntegrationRun_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Арендатор — внешним ключом, как у TenantCounter: строка подключения без
-- живого арендатора бессмысленна.
ALTER TABLE "IntegrationConnection" ADD CONSTRAINT "IntegrationConnection_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Дочерние строки не могут сослаться на подключение ЧУЖОГО арендатора:
-- составной ключ (арендатор, подключение) вместо одиночного.
CREATE UNIQUE INDEX "IntegrationConnection_tenantId_id_key" ON "IntegrationConnection"("tenantId", "id");
ALTER TABLE "ExternalLink" ADD CONSTRAINT "ExternalLink_tenant_connection_fkey"
  FOREIGN KEY ("tenantId", "connectionId") REFERENCES "IntegrationConnection"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IntegrationIssue" ADD CONSTRAINT "IntegrationIssue_tenant_connection_fkey"
  FOREIGN KEY ("tenantId", "connectionId") REFERENCES "IntegrationConnection"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IntegrationRun" ADD CONSTRAINT "IntegrationRun_tenant_connection_fkey"
  FOREIGN KEY ("tenantId", "connectionId") REFERENCES "IntegrationConnection"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Изоляция: те же правила, что у остальных таблиц арендатора.
ALTER TABLE "IntegrationConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationConnection" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "IntegrationConnection";
CREATE POLICY tenant_isolation ON "IntegrationConnection"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "ExternalLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ExternalLink" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ExternalLink";
CREATE POLICY tenant_isolation ON "ExternalLink"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "IntegrationIssue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationIssue" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "IntegrationIssue";
CREATE POLICY tenant_isolation ON "IntegrationIssue"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "IntegrationRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationRun" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "IntegrationRun";
CREATE POLICY tenant_isolation ON "IntegrationRun"
  USING ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on')
  WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)
         OR current_setting('app.rls_bypass', true) = 'on');
