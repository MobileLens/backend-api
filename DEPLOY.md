# Deployment and maintenance

The API runs on Cloudflare: the Worker `mobilens-api`, a D1 database, photos in R2, thumbnails from Cloudflare Images, e-mail from Email Service.
Run the commands in the `api` folder, on a computer with Node 22, in PowerShell or Git Bash.

**Cloudflare starts with an empty database.** Accounts, phones, photos and reviews from the old server are not carried over.

- [First setup](#first-setup)
- [Ordinary deployment](#ordinary-deployment)
- [First administrator](#first-administrator)
- [Switch day](#switch-day)
- [Going back](#going-back)
- [Checklist](#checklist)
- [Settings](#settings)
- [Backups and restoring](#backups-and-restoring)
- [Logs and alerts](#logs-and-alerts)
- [Clean-up after the switch](#clean-up-after-the-switch)

The old server's guide: `git show 7370030:DEPLOY.md`. Until the switch day **don't run `git pull` on it**: this version doesn't work there.

## First setup

In the Cloudflare dashboard, on the account with the domain `mobilens.tech`:

- [ ] **Workers Paid** (5 USD a month). The free plan gives too little CPU time to check passwords.
- [ ] **R2**: turn it on.
- [ ] **Email Sending**: add the domain `mobilens.tech` and wait until it is verified. A new account has a low daily e-mail
  limit, so do this at the start.

Then:

```bash
npm ci
npx cf auth login
npx cf auth whoami                                             # account number -> ACCOUNT_ID
npx cf d1 create --name mobilens-staging --jurisdiction eu     # "uuid" -> DATABASE_ID.staging
npx cf d1 create --name mobilens --jurisdiction eu             # "uuid" -> DATABASE_ID.production
```

Put the numbers in `cloudflare.config.ts` and commit them (they are not secrets). The jurisdiction can't be changed later.

**File storage.** Creates the buckets and the rules that delete old files. It can be repeated; existing files stay:

```bash
npm run storage staging
npm run storage production
```

Each must print four `OK` lines. Rules: `tmp/` 1 day, `trash/` and database backups 28 days (`scripts/storage.ts`).

Don't turn on public access to the buckets. The API decides who can see a photo.

**Secrets.** Create `api/secrets.production.json` (git ignores it) and a separate `secrets.staging.json`:

```json
{ "BETTER_AUTH_SECRET": "…", "D1_REST_API_TOKEN": "…", "GITHUB_TOKEN": "…" }
```

- `BETTER_AUTH_SECRET`: new, different for staging and production. Changing it later signs everyone out and breaks the sign-in key in the database:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- `D1_REST_API_TOKEN`: an API token with the permission *D1: Edit* for this account only. Used for the nightly database backups.
- `GITHUB_TOKEN`: turns bug reports into GitHub issues. A fine-grained token for the organization `MobileLens`, only the repositories
  `backend-api`, `frontend-web`, `android-app` and `ios-app`, with the single permission *Issues: Read and write*. It expires: note the date.
  Without a working token the panel answers `GITHUB_NOT_CONFIGURED` or `GITHUB_FAILED`; reports still arrive.
- `EXTRA_ORIGINS`, **only in `secrets.staging.json`**: the address of the staging website, e.g. `https://name.account.workers.dev`,
  without a trailing `/`; several are separated by commas. This repository is public, so don't write the address in it.
- `SIGN_UP_EMAILS`, **only in `secrets.staging.json`**: the e-mail addresses that may create an account on staging, separated by
  commas and written in full. Everyone else gets `SIGN_UP_NOT_ALLOWED`; an empty value lets nobody in. Existing accounts keep working.

To add or change a secret later, put only its key in the file and deploy with `--secrets-file`; the other secrets stay.

They are given once, at the first deployment; later ones keep them:

```bash
npx cf d1 migrations apply b43bcf2d-bdda-4299-adb5-176036388f9a --dir drizzle
npm run deploy:staging -- --secrets-file secrets.staging.json
```

Then move the secrets to a password manager and delete both files.

## Ordinary deployment

The GitHub tests of the commit being deployed must be green. Staging first, then the same with `production` and the number of the
production database from `cloudflare.config.ts`:

```bash
npx cf d1 migrations apply b43bcf2d-bdda-4299-adb5-176036388f9a --dir drizzle      # only when there are new files in drizzle/
npm run deploy:staging
```

A migration takes effect before the new code starts, so the old code must be able to work on it: first add, then remove in the next
deployment. The previous version of the code can be brought back in the dashboard (Worker → Deployments → Rollback); that doesn't undo the database.

### Camera model rollout (0014–0016)

1. Before allowing incomplete measurements, make sure clients can display unknown crop, pixel pitch and MP as `null`
   (frontend API, section 21). Existing numeric values are not recalculated. Take a D1 backup or record a Time Travel bookmark.
2. Apply all three migrations in order before deploying the Worker. `0014` links sensor models and
   copies MP lists without guessing dimensions. `0015` snapshots existing submissions and approved specifications.
   `0016` enforces uniqueness (including rotated video modes) and adds the approved-only `camera_catalogue` view.
3. Verify `PRAGMA foreign_key_check` returns no rows and compare `SELECT count(*) FROM camera_catalogue` with
   `SELECT count(*) FROM camera WHERE status='approved'`. Test one submission and approval on staging.
   Use the matching version of `npm run data -- sql` when restoring: it suppresses automatic snapshots during the atomic import.

The `camera` table still supplies IDs for pending sample uploads and older Workers. The new Worker saves mode changes
before the camera update in the same D1 batch so each `camera_revision` contains the final modes. When a submission is
merged, `camera_submission.camera_id` follows the surviving lens while the original spec and submitter stay unchanged.
Old Workers do not maintain the new metadata; avoid editing cameras during a rollback.

### Lens equivalents (0018)

Record a D1 Time Travel bookmark, pause camera edits and apply `0018_lens_equivalence` before deploying the
matching Worker. The migration adds the lens equivalent and its source without backfilling any camera data.
Older Workers can read the schema but do not resolve the new equivalents. Keep edits paused during rollback as well.

On staging, repeat the foreign-key and catalogue count checks above. Verify that a 6.86 mm lens with a
24 mm EXIF equivalent still returns 24 mm after adding 9.6 × 7.2 mm active dimensions, including in an exact
24 mm search. Enable [new mobile submissions](docs/IOS_LENS_EQUIVALENCE.md) only after the Worker is live.

### Bug reports (0022)

The migration only adds two tables. The Worker needs the new secret `GITHUB_TOKEN`, so the first deployment of this version is
`npm run deploy:staging -- --secrets-file secrets.staging.json` with only that key in the file (then the same for production).
Deploy it before publishing the website and apps that send reports.

### Staff actions (0023)

The migration only adds a table, which starts empty. Deploy it before the website: the new first page of the admin panel needs
`/api/admin/queues` and `/api/admin/actions`.

## First administrator

In a new database nobody has any permissions, and further roles can only be given from an administrator's account. Sign up, click the link
in the e-mail and give yourself the role (`ADDRESS` = your e-mail, in lowercase):

```bash
npx cf d1 query <DATABASE_ID> --sql "UPDATE user SET role = 'admin' WHERE email = 'ADDRESS' AND email_verified = 1 RETURNING role"
```

The answer must contain `"role": "admin"`. Empty `results` means a wrong address or an unconfirmed account.

## Switch day

Installed apps only know the old address and **will stop working** until users update them.
Everyone creates an account again, and the old reviews and photos disappear. Warn the users.

**Before** (the old API can keep running):

- [ ] Staging passed the whole [Checklist](#checklist).
- [ ] Production: `npx cf d1 migrations apply <DATABASE_ID.production> --dir drizzle`, then
      `npm run deploy:production -- --secrets-file secrets.production.json`. This command also creates the address `api.mobilens.tech`.
- [ ] Production has an [administrator](#first-administrator), passed the [Checklist](#checklist), and the test data is deleted.
- [ ] The catalogue has the brands and phones you want to start with. Without them the website and apps are empty.
- [ ] Ready to release: the website, Android and iOS with the address `api.mobilens.tech`. The apps can wait in the stores approved but not published.

**On the day:**

1. Publish the website and the apps, and check sign-up and sign-in on them.
2. Stop the old API: `cd /opt/mobilens/infra && docker compose stop caddy api`.

## Going back

The VPS stays for **14 days**, stopped but not deleted. `docker compose start api caddy` in `/opt/mobilens/infra` starts it.
It comes back with the old data, and **everything saved after the switch stays only on Cloudflare**. The website and the new apps
then have to go back to the old address too. That is why small bugs are better fixed on Cloudflare.

## Checklist

- [ ] `https://api.mobilens.tech/health` answers `"status":"ok"`.
- [ ] Sign-up, the confirmation e-mail and sign-in. Password reset: the e-mail arrives (check spam too) and the link works.
- [ ] Phone list, filters, search, a phone's page and photos.
- [ ] Upload a 5 MB JPEG, a 40 MB JPEG and a HEIC. After a moment there are thumbnails; a photo over 20 MB shows the original instead.
      The downloaded JPEG has no GPS coordinates.
- [ ] An approved photo opens without signing in. After a review is hidden, its photos give 404 at once.
- [ ] Administrator's panel: queues, merging two test phones, banning a test account.
- [ ] Database backup: dashboard → Workflows → `mobilens-api-backup` → *Trigger*. `d1/YYYY-MM-DD.sql` appears in `mobilens-backups`.
- [ ] The next day: the logs have `[cron]` runs without errors, and the bucket has a new backup.

## Settings

The values are in `cloudflare.config.ts`, with descriptions. A change takes effect after a deployment.

| Setting | When to turn it on |
|---|---|
| `EMAIL_VERIFICATION` | on in staging and production; turn it off only if e-mail stops working |
| `NEW_NOTIFICATION_TYPES` | when both apps and the website support `photo_reviewed` and `review_comment` |
| `REQUIRE_IMAGE_SOURCE` | on: a new phone picture needs a source, author and licence. The website published before December 2026 doesn't send them, so moderators can't add pictures there: publish the new website right after the first deployment with this on |
| `AUTO_AGGREGATION` | on: at least 3 people who agree approve a camera, unless a moderator has submitted, corrected, reviewed or deleted that lens; turn it off if moderators should review every submission |

Cloudflare counts the per-minute limits (`api/src/lib/limits.ts`) separately in each location and approximately. Daily, sign-in and
e-mail limits are in the database and are exact.

Don't add `placement` to the Worker. Tested on 25 December 2026: with it, Cloudflare's per-minute limits let every request through.

## Backups and restoring

| What | Where | How long |
|---|---|---|
| The database at any minute | D1 Time Travel, automatic | 30 days |
| Database dump, every night at 2:40 UTC | `mobilens-backups/d1/` | 28 days |
| Deleted photos | `mobilens-media/trash/` | 28 days |

So deleted accounts, reviews and photos disappear from all backups **after 30 days** (check that the privacy policy says so).
The backups are on the same Cloudflare account as the database. Once a month, download one to an encrypted disk and delete the previous one.

**Rewinding the database** (a bad migration, a deletion by mistake). It loses everything saved later; the command prints a bookmark that
can undo it:

```bash
npx cf d1 time-travel restore <DATABASE_ID> --timestamp 2027-01-15T10:00:00Z
```

Move photos deleted in that time from `trash/<path>` back to `<path>`.

**Restoring a dump** into a new database; practise it once a quarter on a separate database:

```bash
npx cf d1 create --name mobilens-2 --jurisdiction eu
npx cf d1 migrations apply <NEW_ID> --dir drizzle        # migrations from the version of the code the dump comes from
npm run data -- sql dump.sql data.sql
npm run data -- import <NEW_ID> data.sql
npm run data -- export <NEW_ID> new.sql
npm run data -- compare dump.sql new.sql                 # must say "Same data"
```

`import` and `export` need the variables `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (a token like `D1_REST_API_TOKEN`).
The database must be empty, with only the migrations applied; `import` loads everything or nothing. Dumps contain users' data: keep them
outside the repository and delete them afterwards.

Then put `NEW_ID` in `DATABASE_ID.production` and deploy.

## Logs and alerts

```bash
npx cf observability tail --worker mobilens-api
```

Older entries are in the dashboard: Worker → Observability. Addresses in the logs have no parameters or tokens.
Look for `[cron]` and `[variants]` (failed jobs) and `[limits]` (whether the limits hit ordinary users).

Cloudflare won't tell you by itself that the API is down. Set up an external monitor on `https://api.mobilens.tech/health` (503 = the database doesn't answer),
and a cost alert in the dashboard, in *Notifications*. Once a week check that `mobilens-backups` has fresh files.

## Clean-up after the switch

After 14 days of calm operation:

- [ ] Delete the VPS, its backups (`/opt/mobilens/backups`, the restic repository, archives on computers) and the DuckDNS name.
- [ ] Remove the `prepare` command from `api/scripts/migrate.ts` (it moved the database from the VPS), and the sections about the switch day and going back from this file.
