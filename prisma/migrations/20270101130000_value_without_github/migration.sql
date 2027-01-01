-- Phase 22: website import, quick answers, one-click Slack.
ALTER TABLE "Workspace" ADD COLUMN "siteUrl" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "siteStatus" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "siteCrawledAt" TIMESTAMP(3);
ALTER TABLE "Workspace" ADD COLUMN "sitePages" INTEGER;
ALTER TABLE "Workspace" ADD COLUMN "siteError" TEXT;

ALTER TABLE "KnowledgeArticle" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE "KnowledgeArticle" ADD COLUMN "sourceRef" TEXT;
CREATE INDEX "KnowledgeArticle_workspaceId_source_idx" ON "KnowledgeArticle"("workspaceId", "source");

ALTER TABLE "SlackIntegration" ADD COLUMN "shared" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "DraftReply" ADD COLUMN "origin" TEXT;
ALTER TABLE "DraftReply" ADD COLUMN "teamNote" TEXT;
UPDATE "DraftReply" SET "origin" = 'investigation' WHERE "taskId" IS NOT NULL;
