-- CreateTable
CREATE TABLE "SetupOAuthSession" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetupOAuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SetupOAuthSession_expiresAt_idx" ON "SetupOAuthSession"("expiresAt");

-- AddForeignKey
ALTER TABLE "SetupOAuthSession" ADD CONSTRAINT "SetupOAuthSession_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

