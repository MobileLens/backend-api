import type { Config } from "drizzle-kit";

// Tylko do generowania migracji (npm run generate). Na bazę nakłada je: cf d1 migrations apply (DEPLOY.md).
export default {
  schema:  "./src/db/schema.ts",
  out:     "./drizzle",
  dialect: "sqlite",
} satisfies Config;
