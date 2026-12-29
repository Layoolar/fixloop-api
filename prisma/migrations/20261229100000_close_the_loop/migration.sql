-- CreateEnum
CREATE TYPE "DeploySignal" AS ENUM ('merge', 'deployment', 'release');

-- CreateEnum
CREATE TYPE "DraftKind" AS ENUM ('reply', 'fixed_notice');

-- AlterEnum
ALTER TYPE "TeamAlertKind" ADD VALUE 'notice';

-- AlterTable
ALTER TABLE "DraftReply" ADD COLUMN     "kind" "DraftKind" NOT NULL DEFAULT 'reply',
ADD COLUMN     "originalBody" TEXT;

-- AlterTable
ALTER TABLE "Issue" ADD COLUMN     "duplicateOfId" TEXT,
ADD COLUMN     "firstReplyAt" TIMESTAMP(3),
ADD COLUMN     "fixedAt" TIMESTAMP(3),
ADD COLUMN     "resolution" TEXT,
ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "slaAlertedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "TaskPullRequest" ADD COLUMN     "deployedAt" TIMESTAMP(3),
ADD COLUMN     "mergeSha" TEXT,
ADD COLUMN     "mergedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "deployEnvironment" TEXT NOT NULL DEFAULT 'production',
ADD COLUMN     "deploySignal" "DeploySignal" NOT NULL DEFAULT 'merge',
ADD COLUMN     "fixedNoticeText" TEXT,
ADD COLUMN     "lastWeeklySummaryAt" TIMESTAMP(3),
ADD COLUMN     "slaMinutes" INTEGER DEFAULT 30,
ADD COLUMN     "styleNotes" TEXT,
ADD COLUMN     "weeklySummary" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "KnowledgeArticle" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeArticle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Playbook" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "keywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "steps" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Playbook_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "KnowledgeArticle_workspaceId_idx" ON "KnowledgeArticle"("workspaceId");

-- CreateIndex
CREATE INDEX "Playbook_workspaceId_idx" ON "Playbook"("workspaceId");

-- CreateIndex
CREATE INDEX "Issue_duplicateOfId_idx" ON "Issue"("duplicateOfId");

-- AddForeignKey
ALTER TABLE "KnowledgeArticle" ADD CONSTRAINT "KnowledgeArticle_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Playbook" ADD CONSTRAINT "Playbook_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Issue" ADD CONSTRAINT "Issue_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES "Issue"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: first approved reply (not the acknowledgement) and resolution time of existing issues.
UPDATE "Issue" i SET "firstReplyAt" = m.first
FROM (SELECT "issueId", MIN("sentAt") AS first FROM "Message" WHERE "direction" = 'outbound' AND "idempotencyKey" LIKE 'out:%' AND "issueId" IS NOT NULL GROUP BY "issueId") m
WHERE m."issueId" = i."id";
UPDATE "Issue" SET "resolvedAt" = "updatedAt" WHERE "status" IN ('resolved', 'closed');
-- Existing workspaces: the first weekly summary comes a week from now, not right away.
UPDATE "Workspace" SET "lastWeeklySummaryAt" = NOW();
