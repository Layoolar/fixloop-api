-- CreateEnum
CREATE TYPE "ChatType" AS ENUM ('private', 'group');

-- CreateEnum
CREATE TYPE "ChatAudience" AS ENUM ('customer', 'internal');

-- CreateEnum
CREATE TYPE "ContactRole" AS ENUM ('unknown', 'end_customer', 'client_staff', 'internal');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "audience" "ChatAudience" NOT NULL DEFAULT 'customer',
ADD COLUMN     "chatType" "ChatType" NOT NULL DEFAULT 'private',
ADD COLUMN     "clientId" TEXT,
ADD COLUMN     "title" TEXT;

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "issueId" TEXT,
ADD COLUMN     "replyToExternalId" TEXT,
ADD COLUMN     "senderName" TEXT,
ADD COLUMN     "senderRef" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "clientScopeHint" TEXT;

-- CreateTable
CREATE TABLE "Client" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "externalRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Client_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Contact" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'telegram',
    "externalRef" TEXT NOT NULL,
    "displayName" TEXT,
    "username" TEXT,
    "role" "ContactRole" NOT NULL DEFAULT 'unknown',
    "clientId" TEXT,
    "customerRef" TEXT,
    "verifiedByUserId" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Contact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Client_workspaceId_idx" ON "Client"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "Client_workspaceId_name_key" ON "Client"("workspaceId", "name");

-- CreateIndex
CREATE INDEX "Contact_workspaceId_idx" ON "Contact"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "Contact_workspaceId_source_externalRef_key" ON "Contact"("workspaceId", "source", "externalRef");

-- CreateIndex
CREATE INDEX "Message_issueId_sentAt_idx" ON "Message"("issueId", "sentAt");

-- CreateIndex
CREATE INDEX "Message_conversationId_externalMessageId_idx" ON "Message"("conversationId", "externalMessageId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Client" ADD CONSTRAINT "Client_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: every existing message belongs to the newest issue of its conversation that existed when it arrived.
UPDATE "Message" m SET "issueId" = (
  SELECT i."id" FROM "Issue" i
  WHERE i."conversationId" = m."conversationId" AND i."createdAt" <= m."createdAt" + interval '5 seconds'
  ORDER BY i."createdAt" DESC LIMIT 1
);
-- Before groups, every inbound message came from the conversation's one end user.
UPDATE "Message" m SET "senderRef" = c."endUserRef", "senderName" = c."endUserName"
FROM "Conversation" c
WHERE m."conversationId" = c."id" AND m."direction" = 'inbound';
