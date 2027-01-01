-- Phase 23: developer hand-off invites and the read-only progress link.
ALTER TABLE "WorkspaceInvite" ADD COLUMN "purpose" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "progressTokenHash" TEXT;
ALTER TABLE "Workspace" ADD COLUMN "progressTokenAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "Workspace_progressTokenHash_key" ON "Workspace"("progressTokenHash");
