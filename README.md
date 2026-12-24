# Mobilens Backend

A REST API on **Hono + TypeScript**, running on Cloudflare Workers: a D1 (SQLite) database with Drizzle ORM, better-auth, photos in R2,
thumbnails from Cloudflare Images, e-mail from Email Service.

| Where | What |
|---|---|
| `api/` | code, migrations (`drizzle/`) and tests (`test/`) |
| `api/cloudflare.config.ts` | all settings, with descriptions |
| `api/scripts/migrate.ts` | restoring a D1 database backup |
| `docs/MOBILENS_API_FOR_FRONTEND.md` | description of the API for the apps and the website |
| [iOS camera guide](docs/IOS_CAMERA_MODEL.md) | Swift, AVFoundation, Image I/O and migration checks |
| [Android camera guide](docs/ANDROID_CAMERA_MODEL.md) | Kotlin, Camera2, ExifInterface and migration checks |
| `DEPLOY.md` | deployment, switch day, backups, restoring |
| `CLAUDE.md` | rules for AI agents working in this repository |

## Running locally

You need Node 22. No Cloudflare account is needed: the database and files are on your computer, in `api/.cloudflare/`.

```bash
cd api
npm ci
npm run migrate:local
npm run dev           # http://localhost:3000
```

The text of e-mails appears in the log.

## Tests

Write the test first, then the code: see "Tests first" in [CLAUDE.md](CLAUDE.md).

```bash
npm run typecheck
npm run lint                                          # finds a forgotten await, among others
npm test                                              # all of them
node --import tsx --import ./test/workers-stub.ts --test test/limits.test.ts     # one file
TEST_LOG=1 npm test                                   # with the API's logs
```

The tests send requests to the real API on a local D1 database and R2. `worker.test.ts` builds the Worker and runs it the way
Cloudflare does. GitHub runs everything on every push and pull request.

## Writing to the database

D1 has no transactions that can both read and write. When a write depends on an earlier read, use `atomically()`
(`src/db/atomically.ts`): the writes go together at the end, and if someone changed the data meanwhile, the whole thing is computed again.

## Changing the database

Change `api/src/db/schema.ts`, run `npm run generate` and read the file it creates in `api/drizzle/`. A migration takes effect on the
server before the new API starts, so the old one must be able to work on it: first add, then remove in the next deployment.
