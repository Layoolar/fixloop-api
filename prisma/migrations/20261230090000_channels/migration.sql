-- CreateEnum
CREATE TYPE "HelpdeskKind" AS ENUM ('zendesk', 'intercom', 'freshdesk', 'hubspot');

-- CreateEnum
CREATE TYPE "TrackerKind" AS ENUM ('linear', 'jira', 'github');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "helpdeskId" TEXT,
ADD COLUMN     "slackIntegrationId" TEXT,
ALTER COLUMN "integrationId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Issue" ADD COLUMN     "trackerKind" "TrackerKind",
ADD COLUMN     "trackerRef" TEXT,
ADD COLUMN     "trackerUrl" TEXT;

-- CreateTable
CREATE TABLE "SlackIntegration" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "teamName" TEXT,
    "botUserId" TEXT NOT NULL,
    "botTokenEnc" TEXT NOT NULL,
    "signingSecretEnc" TEXT NOT NULL,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SlackIntegration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HelpdeskConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "HelpdeskKind" NOT NULL,
    "domain" TEXT,
    "credentialsEnc" TEXT NOT NULL,
    "webhookSecretHash" TEXT NOT NULL,
    "autoNote" BOOLEAN NOT NULL DEFAULT true,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HelpdeskConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackerConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "TrackerKind" NOT NULL,
    "credentialsEnc" TEXT,
    "settings" JSONB NOT NULL,
    "status" "IntegrationStatus" NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackerConnection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SlackIntegration_teamId_idx" ON "SlackIntegration"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "SlackIntegration_workspaceId_teamId_key" ON "SlackIntegration"("workspaceId", "teamId");

-- CreateIndex
CREATE UNIQUE INDEX "HelpdeskConnection_workspaceId_kind_key" ON "HelpdeskConnection"("workspaceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "TrackerConnection_workspaceId_kind_key" ON "TrackerConnection"("workspaceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_slackIntegrationId_externalChatId_key" ON "Conversation"("slackIntegrationId", "externalChatId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_helpdeskId_externalChatId_key" ON "Conversation"("helpdeskId", "externalChatId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_slackIntegrationId_fkey" FOREIGN KEY ("slackIntegrationId") REFERENCES "SlackIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_helpdeskId_fkey" FOREIGN KEY ("helpdeskId") REFERENCES "HelpdeskConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SlackIntegration" ADD CONSTRAINT "SlackIntegration_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HelpdeskConnection" ADD CONSTRAINT "HelpdeskConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackerConnection" ADD CONSTRAINT "TrackerConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Every conversation belongs to exactly one channel.
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_one_channel" CHECK (num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId") = 1);
