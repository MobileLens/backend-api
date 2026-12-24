# CLAUDE.md

Guidance for AI agents working in this repository: the REST API of Mobilens, a catalogue of phone cameras with photos and reviews.
It serves the website and the Android and iOS apps (sibling repositories `../frontend-web`, `../android-app`, `../ios-app`).

## Workflow

### Tests first

Write the tests before the implementation, for new features and for bug fixes alike.

1. **State the behaviour** as observable rules: inputs, answers, error codes, who is allowed, edge cases.
2. **Write the tests from those rules and run them.** They must fail, and for the right reason (the behaviour is missing, not a typo in
   the test). A bug fix starts with a test that reproduces the bug.
3. **Implement** until they pass. Don't change a test to fit the code. If a test turns out to be wrong, say why and change it as a separate,
   visible step.
4. **Look for what the tests miss** (permissions, limits, two requests at once, invalid input) and add it, again test first.

A change that adds no behaviour (renaming, comments, documentation) needs no new test, but the existing ones must pass.

### Before you say it is done

Run all three in `api/`, and report failures with their output:

```bash
npm run typecheck
npm run lint
npm test
```

### Rules

- Commit, push and deploy only when the user asks. Deployment is manual: staging first, then production (`DEPLOY.md`).
- Never commit secrets or users' data: `secrets*.json`, `.dev.vars*`, `.env`, database dumps. The ids in `cloudflare.config.ts` are not secrets.
- Everything in the repository is in English: code, comments, messages, documentation, commits. The exception is text for users, which is
  in Polish and English: error messages (`src/lib/i18n.ts`) and e-mails (`src/lib/auth.ts`, `src/lib/mailer.ts`). Polish letters in tests are deliberate.
- Comments say why, not what. Keep them short.
- When the API changes, update `docs/MOBILENS_API_FOR_FRONTEND.md` in the same change. Installed apps can't be updated at once, so
  add fields instead of renaming or removing them.

## Commands

Node 22, all commands in `api/`. No Cloudflare account is needed for local work.

```bash
npm ci
npm run migrate:local      # create or update the local database
npm run dev                # http://localhost:3000; e-mails go to the log
npm run generate           # a migration from changes in src/db/schema.ts
npm run build              # builds the Worker

node --import tsx --import ./test/workers-stub.ts --test test/limits.test.ts                        # one test file
node --import tsx --import ./test/workers-stub.ts --test --test-name-pattern="ban" test/auth.test.ts   # tests by name
TEST_LOG=1 npm test        # with the API's logs
```

On Windows, `npx cf … --rules '<JSON>'` loses the quotes. Pass JSON from a script instead, as `scripts/storage.ts` does.

## Architecture

Hono + TypeScript on Cloudflare Workers, D1 (SQLite) with Drizzle ORM, better-auth, R2 for files, Cloudflare Images for thumbnails, Email Service.

| In `api/` | What |
|---|---|
| `cloudflare.config.ts` | all resources and settings, for local, staging and production |
| `src/index.ts` | Worker entry: requests and cron jobs (every 5 minutes, and daily) |
| `src/app.ts` | middleware, limits, routes, error handling |
| `src/routes/` | endpoints: validation, permissions, answers |
| `src/services/` | logic shared by endpoints and jobs |
| `src/lib/` | helpers: auth, images, storage, limits, errors, i18n |
| `src/db/` | schema, `atomically()`, D1 helpers |
| `src/backup.ts` | the nightly database backup (a Workflow) |
| `drizzle/` | migrations |
| `scripts/` | `npm run storage` (buckets), `npm run data` (restoring a backup) |

### Database

- **D1 has no transactions that read and then write.** When a write depends on an earlier read, use `atomically()` (`src/db/atomically.ts`).
  Its function may run more than once and doesn't see its own writes, so send e-mails, notifications and file changes after it returns.
- **Every query needs `await`.** A forgotten one loses the write or its error; the lint finds it.
- **D1 allows 100 parameters per query.** Use `inList()` for lists and `insertRows()` for many rows (`src/db/helpers.ts`).
- **`LIKE` patterns are limited to 50 bytes.** Use `instr(lower(…), lower(?))` for text from users.
- **`meta.changes` also counts rows changed by triggers.** Use `changed()` for yes or no, and `returning()` for a number.
- SQLite doesn't enforce the text lengths in the schema: check them in the route.

### Migrations

- Change `src/db/schema.ts`, run `npm run generate` and read the generated SQL.
- Never change the statements of a migration that has already been applied; add a new one.
- A migration runs before the new code starts, so the old code must work on it: add first, remove in the next deployment.
- A migration that recreates a table drops its version triggers and has to add them again (see `drizzle/0012_cloudflare.sql`).
  A new table that `atomically()` should protect needs triggers and an entry in `SCOPES`.

### Files and photos

- The buckets are private. The database decides who can see a file (`src/routes/media.ts`), so hiding content works at once.
- Files are up to 60 MB and a Worker has 128 MB of memory: stream them, never read a whole upload into memory.
- GPS, serial numbers and owner data are removed from JPEG, PNG and WebP files. Keep it that way; camera data in EXIF stays.
- A deleted file goes to `trash/` for 28 days. Delete files after the database write, not before.

### Errors, limits, logs

- Return errors with `fail(c, status, CODE, message)`. Clients depend on `code`, so never change an existing one; add a Polish message for a
  new one in `src/lib/i18n.ts`.
- Limits are in `src/lib/limits.ts`. Per-minute limits are approximate; daily ones are in the database and exact.
- Don't log tokens, e-mail addresses or query strings.

## Testing

- Tests use `node:test` and send requests to the real app with a local D1, R2 and Images. Check what the API answers, not how it is built.
- `startApi()` in `test/helpers.ts` starts the app and has helpers for users, phones, cameras, uploads and limits. Each file gets its own database.
- `test/races.test.ts` shows how to test two requests at once. Add a case there when you use `atomically()` in a new place.
- `test/worker.test.ts` runs the built Worker in Cloudflare's runtime. Extend it when something can work differently there than in Node.
