// Zasoby Cloudflare dostępne w kodzie jako `env` z "cloudflare:workers". Nazwy muszą się zgadzać z cloudflare.config.ts.
// Zwykłe zmienne i sekrety kod czyta z process.env (wypełnia je flaga nodejs_compat).
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    MEDIA: R2Bucket;
    BACKUPS: R2Bucket;
    IMAGES: ImagesBinding;
    /** Brak = maile trafiają tylko do logu (praca lokalna i testy). */
    EMAIL?: SendEmail;
    BACKUP: Workflow;

    LIMIT_API: RateLimit;
    LIMIT_SIGNED_MEDIA: RateLimit;
    LIMIT_CATALOGUE: RateLimit;
    LIMIT_CAMERA_FILTERS: RateLimit;
    LIMIT_COUNTERS: RateLimit;
    LIMIT_COMMENTS: RateLimit;
    LIMIT_WRITES: RateLimit;
    LIMIT_FAVORITES: RateLimit;
  }
}
