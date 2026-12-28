-- AlterTable
ALTER TABLE "DraftReply" ADD COLUMN     "identityCandidates" JSONB,
ADD COLUMN     "ifVerifiedBody" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "identityLookupHint" TEXT;

-- CreateTable
CREATE TABLE "ClientInvite" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "uses" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClientInvite_codeHash_key" ON "ClientInvite"("codeHash");

-- CreateIndex
CREATE INDEX "ClientInvite_workspaceId_idx" ON "ClientInvite"("workspaceId");

-- CreateIndex
CREATE INDEX "ClientInvite_clientId_idx" ON "ClientInvite"("clientId");

-- AddForeignKey
ALTER TABLE "ClientInvite" ADD CONSTRAINT "ClientInvite_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientInvite" ADD CONSTRAINT "ClientInvite_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "TelegramIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

