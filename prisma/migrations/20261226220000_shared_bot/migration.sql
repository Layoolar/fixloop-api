-- CreateEnum
CREATE TYPE "TelegramBotKind" AS ENUM ('own', 'shared');

-- AlterTable
ALTER TABLE "TelegramIntegration" ADD COLUMN     "kind" "TelegramBotKind" NOT NULL DEFAULT 'own',
ADD COLUMN     "startCode" TEXT;

-- CreateTable
CREATE TABLE "TelegramChatRoute" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TelegramChatRoute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TelegramLinkCode" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "clientId" TEXT,
    "audience" "ChatAudience" NOT NULL DEFAULT 'customer',
    "createdByUserId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedInChatId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramLinkCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TelegramChatRoute_chatId_key" ON "TelegramChatRoute"("chatId");

-- CreateIndex
CREATE INDEX "TelegramChatRoute_integrationId_idx" ON "TelegramChatRoute"("integrationId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramLinkCode_codeHash_key" ON "TelegramLinkCode"("codeHash");

-- CreateIndex
CREATE INDEX "TelegramLinkCode_workspaceId_idx" ON "TelegramLinkCode"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramIntegration_startCode_key" ON "TelegramIntegration"("startCode");

-- AddForeignKey
ALTER TABLE "TelegramChatRoute" ADD CONSTRAINT "TelegramChatRoute_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "TelegramIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TelegramLinkCode" ADD CONSTRAINT "TelegramLinkCode_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "TelegramIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

