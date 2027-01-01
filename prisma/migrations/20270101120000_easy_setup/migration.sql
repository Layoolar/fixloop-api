-- Easy setup (Phase 21): where a repository's description came from, and its main language.
ALTER TABLE "Repository" ADD COLUMN "descriptionSource" TEXT;
ALTER TABLE "Repository" ADD COLUMN "language" TEXT;
-- Descriptions written before this were typed by people.
UPDATE "Repository" SET "descriptionSource" = 'user' WHERE "description" IS NOT NULL;
