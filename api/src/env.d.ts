// Cloudflare resources available in code as `env` from "cloudflare:workers". The names must match cloudflare.config.ts.
// Code reads plain variables and secrets from process.env (the nodejs_compat flag fills it).
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    MEDIA: R2Bucket;
    BACKUPS: R2Bucket;
    IMAGES: ImagesBinding;
    /** Missing = e-mails only go to the log (local work and tests). */
    EMAIL?: SendEmail;

    LIMIT_API: RateLimit;
    LIMIT_SIGNED_MEDIA: RateLimit;
    LIMIT_PUBLIC_MEDIA: RateLimit;
    LIMIT_CATALOGUE: RateLimit;
    LIMIT_CAMERA_FILTERS: RateLimit;
    LIMIT_COUNTERS: RateLimit;
    LIMIT_COMMENTS: RateLimit;
    LIMIT_WRITES: RateLimit;
    LIMIT_FAVORITES: RateLimit;
  }
}
