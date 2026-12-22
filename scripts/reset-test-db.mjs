// Applies pending migrations to the TEST database (non-destructive: `prisma migrate deploy`).
// Tests empty their own tables between runs (test/helpers.ts resetDb), only against TEST_DATABASE_URL.
// Refuses to run against DATABASE_URL so the dev database is never touched by accident.
// If you ever need a full wipe of the test DB, run `prisma migrate reset` yourself against it.
import "dotenv/config";
import { execSync } from "node:child_process";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) {
  console.error("TEST_DATABASE_URL is not set.");
  process.exit(1);
}
if (process.env.DATABASE_URL && process.env.DATABASE_URL === testUrl) {
  console.error("TEST_DATABASE_URL must differ from DATABASE_URL. Refusing.");
  process.exit(1);
}

execSync("pnpm exec prisma migrate deploy", {
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: testUrl },
});
