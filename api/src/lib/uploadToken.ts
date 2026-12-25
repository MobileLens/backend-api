import { createHmac, timingSafeEqual } from "node:crypto";

// Lets someone without an account add files to the bug report they have just sent, and only to that one.
const SECRET = process.env["BETTER_AUTH_SECRET"] ?? "dev-only-insecure-secret";
const TTL_S = 60 * 60;

/** The prefix keeps these signatures apart from those of links to private files (lib/storage.ts). */
const signature = (reportId: string, exp: string) =>
  createHmac("sha256", SECRET).update(`bug-report-upload:${reportId}:${exp}`).digest();

/** "<expiry in seconds>.<signature>" */
export function signUploadToken(reportId: string, now = Date.now()): string {
  const exp = String(Math.floor(now / 1000) + TTL_S);
  return `${exp}.${signature(reportId, exp).toString("hex")}`;
}

export function verifyUploadToken(reportId: string, token: string, now = Date.now()): boolean {
  const [, exp, sig] = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token) ?? [];
  if (!exp || !sig || Number(exp) < Math.floor(now / 1000)) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), signature(reportId, exp));
}
