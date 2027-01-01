-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "lastNudgeAt" TIMESTAMP(3),
ADD COLUMN     "nudgesSent" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "SetupEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetupEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SetupEvent_step_kind_idx" ON "SetupEvent"("step", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "SetupEvent_workspaceId_step_kind_key" ON "SetupEvent"("workspaceId", "step", "kind");

-- AddForeignKey
ALTER TABLE "SetupEvent" ADD CONSTRAINT "SetupEvent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Demo data ("See it with demo data") has no channel: nothing is ever sent.
ALTER TABLE "Conversation" DROP CONSTRAINT "Conversation_one_channel";
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_one_channel" CHECK (
  ("source" = 'demo' AND num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId", "whatsappIntegrationId") = 0)
  OR num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId", "whatsappIntegrationId") = 1
);
