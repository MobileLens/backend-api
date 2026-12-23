// Sites whose pages may call the API: both CORS (app.ts) and better-auth (auth.ts) use this list.
// EXTRA_ORIGINS is a secret, for addresses that must not be in the public repository (the staging website).
// better-auth would treat "*" as a pattern, so entries with it are dropped: every site has to be named in full.
export const allowedOrigins = [process.env["ALLOWED_ORIGINS"], process.env["EXTRA_ORIGINS"]]
  .flatMap((list) => (list ?? "").split(","))
  .map((o) => o.trim())
  .filter((o) => o && !o.includes("*"));
