-- CreateEnum
CREATE TYPE "WhatsAppKind" AS ENUM ('shared');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "lastInboundAt" TIMESTAMP(3),
ADD COLUMN     "whatsappIntegrationId" TEXT;

-- CreateTable
CREATE TABLE "WhatsAppIntegration" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "WhatsAppKind" NOT NULL DEFAULT 'shared',
    "startCode" TEXT NOT NULL,
    "listenOnly" BOOLEAN NOT NULL DEFAULT false,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppIntegration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppRoute" (
    "waId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppRoute_pkey" PRIMARY KEY ("waId")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppIntegration_workspaceId_key" ON "WhatsAppIntegration"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppIntegration_startCode_key" ON "WhatsAppIntegration"("startCode");

-- CreateIndex
CREATE INDEX "WhatsAppRoute_integrationId_idx" ON "WhatsAppRoute"("integrationId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_whatsappIntegrationId_externalChatId_key" ON "Conversation"("whatsappIntegrationId", "externalChatId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_whatsappIntegrationId_fkey" FOREIGN KEY ("whatsappIntegrationId") REFERENCES "WhatsAppIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppIntegration" ADD CONSTRAINT "WhatsAppIntegration_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppRoute" ADD CONSTRAINT "WhatsAppRoute_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "WhatsAppIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A conversation still belongs to exactly one channel.
ALTER TABLE "Conversation" DROP CONSTRAINT "Conversation_one_channel";
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_one_channel" CHECK (num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId", "whatsappIntegrationId") = 1);

-- Backfill the end user's latest message time.
UPDATE "Conversation" c SET "lastInboundAt" = m.latest
FROM (SELECT "conversationId", MAX("sentAt") AS latest FROM "Message" WHERE "direction" = 'inbound' GROUP BY "conversationId") m
WHERE m."conversationId" = c."id";
