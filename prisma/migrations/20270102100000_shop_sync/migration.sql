-- DropIndex
DROP INDEX "KnowledgeArticle_workspaceId_source_idx";

-- AlterTable
ALTER TABLE "ShopConnection" ADD COLUMN     "pageCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "productCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "syncId" TEXT,
ADD COLUMN     "syncSeenAt" TIMESTAMP(3),
ADD COLUMN     "syncStartedAt" TIMESTAMP(3),
ADD COLUMN     "syncedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "KnowledgeArticle_workspaceId_source_sourceRef_idx" ON "KnowledgeArticle"("workspaceId", "source", "sourceRef");

