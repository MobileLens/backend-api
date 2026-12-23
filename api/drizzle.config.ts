import type { Config } from "drizzle-kit";

// Only for generating migrations (npm run generate). They are applied with: cf d1 migrations apply (DEPLOY.md).
export default {
  schema:  "./src/db/schema.ts",
  out:     "./drizzle",
  dialect: "sqlite",
} satisfies Config;
