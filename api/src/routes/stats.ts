import { Hono } from "hono";
import { createHash } from "node:crypto";
import { db } from "../db/index.js";
import { visitLog } from "../db/schema.js";
import { clientIp } from "../lib/clientIp.js";
import { take } from "../lib/counter.js";
import { COUNTED_ONCE } from "../lib/limits.js";

/**
 * Visit statistics for the administrator's panel. The client (web/mobile) calls POST /api/stats/visit
 * once when a session/app starts. We store only a hash of IP + User-Agent + secret,
 * and the same visitor counts at most once per 30 minutes. services/maintenance.ts deletes old entries.
 */
const statsRouter = new Hono();

const SALT = process.env["BETTER_AUTH_SECRET"] ?? "dev-only-insecure-secret";

statsRouter.post("/visit", async (c) => {
  const ip = clientIp(c) ?? "unknown";
  const ua = c.req.header("user-agent") ?? "";
  const hash = createHash("sha256").update(`${ip}|${ua}|${SALT}`).digest("hex").slice(0, 32);

  if (await take(`visit ${hash}`, COUNTED_ONCE) !== null) return c.json({ counted: false });

  await db.insert(visitLog).values({ visitedAt: new Date(), visitorHash: hash });
  return c.json({ counted: true });
});

export { statsRouter };
