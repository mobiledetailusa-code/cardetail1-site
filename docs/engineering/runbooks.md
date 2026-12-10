# Runbooks

All commands run from the repository root. Every production step needs the owner's explicit approval (`AGENTS.md` §3).

## 1. Local tests (isolation is mandatory)
```bash
npm ci
node --require ./tests/support/test-isolation.cjs --test tests/<file>.test.js
npm test            # full suite, same preload
```
- The preload (`tests/support/test-isolation.cjs` + `netlify/lib/test-isolation.js`) blocks production Blobs and remote DBs. This exists because, in Aug 2026, tests wrote keys into the production slot index.
- **Never** run tests in a checkout whose `.env` holds production values.
- A local Postgres is allowed only on loopback with a database name containing `ci` or `test`, e.g. `cardetail1_ci` on `127.0.0.1:55432`.
- Expected local-only failures:
  - Postgres-dependent suites when no local PG is running (e.g. `twilio-readiness-pr5`);
  - `brand-consolidation` #16 on CRLF checkouts (it pins LF hashes).

  Compare by test name with `master`.
- **Inventory tests.** A new file in `netlify/functions` or `netlify/lib` must be added to:
  - `tests/pre-commit-stabilization.test.js`
  - `tests/ai-chat-public-pricing.test.js`
  - `tests/encoding-chat-pricing-correction.test.js`
  - `tests/state-hub-accordion-header.test.js`
  - `tests/home-service-areas.test.js`

  A new admin tab under More must be added to `tests/admin-lite-navigation.test.js`.
- Test idioms:
  - Blob concurrency tests need an in-memory adapter with the real `onlyIfNew`/etag contract (the local BlobsServer ignores it).
  - Token libraries use the real clock.

## 2. CI
`.github/workflows/integration.yml` runs on push. All six checks are required on the final head:
- `netlify-build`
- `stripe-test-mode`
- `portal-parity`
- `financial-invariants`
- `migrations`
- `full-test` (includes Postgres 16)

```bash
gh pr checks <PR> --repo mobiledetailusa-code/cardetail1-site --watch
```

## 3. Release (production)
`stop_builds=true`, so production is released by a CLI build. This procedure was repeated successfully more than 15 times (Nov–Dec 2026).

1. **Prepare.**
   - Merge with owner approval: `gh pr merge <PR> --squash --match-head-commit <sha>`.
   - Fetch, then create a fresh worktree on a **local branch** at the master commit (`git worktree add -b release/<sha8> …/worktrees/release-<sha8> origin/master`).
2. **Install.** Run a **real** `npm ci`, never a junctioned or symlinked `node_modules`. Assert `fs.lstatSync('node_modules').isSymbolicLink() === false`. Then `npm ci --ignore-scripts --prefix .github/netlify-build`, which pins Netlify CLI 27.1.0.
3. Write `.netlify/state.json` as `{"siteId":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0"}`.
4. **Concurrency check.** List the site deploys. Stop if another deploy started in the last 30 minutes.
5. **Dry run.**
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify build --context production
   ```
   The generator line must show `CONTEXT=production`, `BRANCH=master` and `customerPayments=false`. Then check the build:
   - `.netlify/functions/manifest.json`: v2 functions have `invocationMode:"stream"` and routes;
   - `node sandbox/square-webhook/scripts/verify-build-isolation.mjs`;
   - zip scan: `unzip -Z -l <zip> | grep '^l'` must print nothing;
   - no function shrank compared with the previous production deploy.
6. **Release.** Takes 12–20 min; run it in the background:
   ```bash
   BRANCH=master HEAD=master .github/netlify-build/node_modules/.bin/netlify deploy --prod --build --context production --message "<PR> <sha8>"
   ```
7. **Verify.**
   - `getDeploy`: every function has a non-null `bd`, and `function_schedules` includes all four schedules.
   - `GET /.netlify/functions/recent-work` returns 200.
   - `POST tech-auth {"action":"validate","token":"<random>"}` returns 401 (storage reachable, no crash).
   - Public pages work. `/book` returning 404 is normal: booking is the homepage modal.
8. **Restore the worktree.** The CLI rewrites `netlify/lib/deploy-runtime-env.generated.js`; restore it after the release.
9. Record the deploy id, the previous deploy (the rollback target) and the master SHA in `state.md`.

Never ship prebuilt `.netlify/functions` zips. Netlify cannot reuse function zips, and a prebuilt deploy once dropped v2 metadata.

## 4. Rollback
Restore the previous production deploy. This is instant and does not rebuild.
```bash
.github/netlify-build/node_modules/.bin/netlify api restoreSiteDeploy --data '{"site_id":"d7e5f77c-1f0b-4209-a9df-3d6aae380dd0","deploy_id":"<previous deploy id>"}'
```
- A flag-only change rolls back by restoring the previous env value and republishing.
- Revoking a credential breaks rollback targets that baked it.
- A DB migration has no automatic rollback. `LedgerEntry` is append-only, so never delete rows to roll back.

## 5. Security incident
1. **Contain.**
   - Pause auto-confirmation in Owner Studio.
   - Set non-production visitor access to Private (already done).
   - Restore the last good deploy.
2. **Credential exposure.**
   - Rotate at the provider.
   - Update the production env scope only.
   - Republish.
   - Expect older deploys to break.
3. **Never paste secret values into chats, docs or PRs.** Track rotation as a checklist naming the variables only.
4. **Open item:** five `all`-context secrets are still masked or shared. Planned containment is a "Phase B" credential rotation (owner); see `roadmap-handoff.md`.

## 6. Backup and recovery (**NOT READY — activation blocker**)
- The repo has no backup tooling for Postgres or Blobs.
- The production migration lineage is unverified. Never `prisma migrate dev` / `migrate reset` / `db push` against shared databases.
- Required before CRM activation or any schema change (owner):
  1. Confirm the provider's automated Postgres backups and point-in-time restore. Perform one test restore to a **separate** database and record the date.
  2. On that restored copy (read-only), run `npx prisma migrate status` and the financial preflight. If the lineage differs, baseline with `prisma migrate resolve --applied <name>`.
  3. Blob export: a read-only script that lists and downloads the critical stores (`cd1-bookings`, `cd1-slot-index`, `cd1-ops-settings`, `revenue-leads`, `cd1-notification-claims`, `cd1-sms-suppression`) to encrypted owner storage. **To be written.** It must run only with explicit owner approval and never commit data.
  4. Write the restore procedure for both stores and test it once.
