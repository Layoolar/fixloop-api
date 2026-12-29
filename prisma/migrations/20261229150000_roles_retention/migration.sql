-- Roles: "member" becomes "agent" (support agent); new admin, developer and viewer.
ALTER TYPE "Role" RENAME VALUE 'member' TO 'agent';
ALTER TYPE "Role" ADD VALUE 'admin';
ALTER TYPE "Role" ADD VALUE 'developer';
ALTER TYPE "Role" ADD VALUE 'viewer';
ALTER TABLE "Membership" ALTER COLUMN "role" SET DEFAULT 'agent';

-- Invites carry the role the new member gets.
ALTER TABLE "WorkspaceInvite" ADD COLUMN "role" "Role" NOT NULL DEFAULT 'agent';

-- Retention and PII masking.
ALTER TABLE "Workspace" ADD COLUMN "retentionDays" INTEGER,
ADD COLUMN "piiRedactCards" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "piiRedactContacts" BOOLEAN NOT NULL DEFAULT false;
