-- CreateEnum
CREATE TYPE "HubAccess" AS ENUM ('none', 'github_app', 'token');

-- AlterTable
ALTER TABLE "Issue" ADD COLUMN     "systemId" TEXT;

-- AlterTable
ALTER TABLE "Repository" ADD COLUMN     "systemId" TEXT;

-- CreateTable
CREATE TABLE "System" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "hubRepoId" TEXT,
    "hubAccess" "HubAccess" NOT NULL DEFAULT 'none',
    "serviceMap" JSONB,
    "databases" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "System_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskPullRequest" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "url" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "mergeOrder" INTEGER NOT NULL DEFAULT 1,
    "status" "PrStatus" NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaskPullRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "System_workspaceId_idx" ON "System"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "System_workspaceId_name_key" ON "System"("workspaceId", "name");

-- CreateIndex
CREATE INDEX "TaskPullRequest_repository_number_idx" ON "TaskPullRequest"("repository", "number");

-- CreateIndex
CREATE UNIQUE INDEX "TaskPullRequest_taskId_repository_key" ON "TaskPullRequest"("taskId", "repository");

-- AddForeignKey
ALTER TABLE "System" ADD CONSTRAINT "System_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Repository" ADD CONSTRAINT "Repository_systemId_fkey" FOREIGN KEY ("systemId") REFERENCES "System"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskPullRequest" ADD CONSTRAINT "TaskPullRequest_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

