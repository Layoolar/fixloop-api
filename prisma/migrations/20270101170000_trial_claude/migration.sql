-- AlterTable
ALTER TABLE "TaskAttempt" ADD COLUMN     "modelTokenExpiresAt" TIMESTAMP(3),
ADD COLUMN     "modelTokenHash" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "trialPassEnc" TEXT,
ADD COLUMN     "trialPassHash" TEXT,
ADD COLUMN     "trialStartedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ModelUsage" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModelUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ModelUsage_workspaceId_createdAt_idx" ON "ModelUsage"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "ModelUsage_attemptId_idx" ON "ModelUsage"("attemptId");

-- CreateIndex
CREATE UNIQUE INDEX "TaskAttempt_modelTokenHash_key" ON "TaskAttempt"("modelTokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "Workspace_trialPassHash_key" ON "Workspace"("trialPassHash");

-- AddForeignKey
ALTER TABLE "ModelUsage" ADD CONSTRAINT "ModelUsage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

