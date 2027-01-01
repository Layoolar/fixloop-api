-- CreateEnum
CREATE TYPE "TeamAlertKind" AS ENUM ('new_issue', 'draft', 'pr', 'edit_prompt');

-- AlterTable
ALTER TABLE "Client" ADD COLUMN     "ackEnabled" BOOLEAN;

-- AlterTable
ALTER TABLE "TelegramIntegration" ADD COLUMN     "webhookVersion" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "ackEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "ackText" TEXT;

-- CreateTable
CREATE TABLE "TelegramUserLink" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "telegramUserId" TEXT NOT NULL,
    "username" TEXT,
    "displayName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramUserLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TelegramUserCode" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramUserCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamAlert" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" "TeamAlertKind" NOT NULL,
    "issueId" TEXT,
    "draftId" TEXT,
    "externalMessageId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "forTelegramUserId" TEXT,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TelegramUserLink_workspaceId_userId_key" ON "TelegramUserLink"("workspaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramUserLink_workspaceId_telegramUserId_key" ON "TelegramUserLink"("workspaceId", "telegramUserId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramUserCode_codeHash_key" ON "TelegramUserCode"("codeHash");

-- CreateIndex
CREATE INDEX "TelegramUserCode_userId_idx" ON "TelegramUserCode"("userId");

-- CreateIndex
CREATE INDEX "TeamAlert_draftId_idx" ON "TeamAlert"("draftId");

-- CreateIndex
CREATE UNIQUE INDEX "TeamAlert_conversationId_externalMessageId_key" ON "TeamAlert"("conversationId", "externalMessageId");

-- AddForeignKey
ALTER TABLE "TelegramUserLink" ADD CONSTRAINT "TelegramUserLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TelegramUserLink" ADD CONSTRAINT "TelegramUserLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamAlert" ADD CONSTRAINT "TeamAlert_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

