import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.js";

export const db = drizzle(env.DB, { schema });

/** Checks that the database answers (GET /health); throws when it doesn't. */
export async function pingDatabase(): Promise<void> {
  await env.DB.prepare("SELECT 1 FROM user LIMIT 1").run();
}
