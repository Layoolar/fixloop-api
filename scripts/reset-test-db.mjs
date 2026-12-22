// Wipes the TEST database and pushes the current Prisma schema into it.
// Refuses to run against DATABASE_URL, so the dev database is never wiped by accident.
import "dotenv/config";
import { execSync } from "node:child_process";

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) {
  console.error("TEST_DATABASE_URL is not set.");
  process.exit(1);
}
if (process.env.DATABASE_URL && process.env.DATABASE_URL === testUrl) {
  console.error("TEST_DATABASE_URL must differ from DATABASE_URL. Refusing to wipe.");
  process.exit(1);
}

execSync("pnpm exec prisma db push --force-reset --skip-generate", {
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: testUrl },
});
