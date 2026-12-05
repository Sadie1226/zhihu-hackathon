# Autonomous trips and formal chat candidate

This is a branch delivery, not a production cutover receipt. Start from production
5460195a4e74aaeddd73f2196b56a8020b8556da. Keep the existing code/database pair and
all OAuth configuration. Do not delete/reset the real database or rewrite old Trip times.

## Fixed behavior

- Asia/Shanghai slots 08:00 and 18:00. A 15-second worker scan and bounded batch can
  introduce processing latency. Deterministic 0–5-minute spreading applies to upstream
  discovery requests, not nominal departure. Enrollment after a slot waits for the next
  slot. Slots missed by more than 15 minutes are skipped, never replayed in a burst.
- At most five actual starts per dog and Shanghai calendar day, shared by manual and
  autonomous starts. There is no six-hour minimum gap. Only one pending/running Trip.
- Normal return uses actual started_at plus at least 30 minutes. Search may prepare
  early; running/private results are hidden. If preparation is unfinished at due time,
  remain truthful and retry boundedly. Original Message/done/material transaction remains.
- Logging out ends the front-end session, not the durable autonomous plan. Settings
  exposes the authenticated plan switch. Disabled plans stop autonomous claims and
  revoke in-flight autonomous authorization; explicit manual journeys may still finish.
- Owner chat save and AI generation are independent operations. Missing model configuration
  reports saved/unavailable. Actual AI replies and generation claims persist; model failure
  retries the same saved message, at most five attempts. Current blocked topics filter saved
  AI projections and subsequent AI context. Chat does not create wishes or tasks.
- Return sharing retains the validated deterministic B5 composer over persisted findings;
  it is not the chat model. The returned page labels this accurately. Personality dimensions
  without semantic analysis and pre-rendered illustrative scenes keep their source labels.

## Isolated development

PowerShell, from the candidate checkout:

```powershell
$env:NODE_ENV='development'
$env:APP_IDENTITY_PROVIDER='development'
$env:APP_DATABASE_MODE='autonomy-v13'
$env:DATABASE_PATH='E:\your-isolated-dir\a5-development-autonomy-demo.sqlite'
$env:AUTONOMY_TEST_EARLY_RETURN='1'
npm.cmd run dev
```

Run `node scripts/autonomy/worker.mjs` in a second terminal with the same environment.
Use private real provider settings when testing real search/model calls. Without them,
the application reports actual unavailable/failed states; it does not invent results.
`--once` performs one bounded tick. `--health` reports schema/plan/task counts only.

The clearly labeled test early-return control requires development identity, the actual
isolated filename, v13 mode and explicit test permission together. It changes only the
private task override, not Trip timestamps, operating-system time, session expiry or cache
TTL. Production direct requests return404 even if someone sets the test flag.

## Reviewed offline cutover procedure

The commands below are deployment instructions requiring separate integration acceptance.
They were not executed against the activity database by this delivery.

1. Fix the reviewed candidate SHA and verify its complete tree. Record the old service
   SHA, actual DATABASE_PATH/schema, upload path and worker/application process inventory.
2. Stop all application and worker writers. Confirm they are stopped. Take a consistent
   SQLite backup with `scripts/backup-sqlite-consistent.mjs`; retain its hash and receipt.
   Keep any original WAL/SHM files with their original database; never delete them casually.
3. With Node24, run `node scripts/autonomy/migrate-copy.mjs OLD-V12.sqlite NEW-V13.sqlite`.
   The destination must not exist. This copies consistently, applies only appended013,
   checks integrity/FKs/counts/Trip history and writes NEW-V13.sqlite.migration.json + hash.
   The source stays v12. Do the same exercise on a disposable copied snapshot first.
4. Independently compare every old table/row, identities, Dog appearance, Trip/Find/Message,
   Exchange/Reply/material rows and uploaded-photo linkage. Reject unexpected differences.
5. Point the candidate's private environment to the new v13 copy using autonomy.env.example.
   Preserve all existing OAuth/provider keys. Check configured chat endpoint/model privately.
   Verify the Node binary path in BOTH service units before installation. This target
   currently resolves Node24.11.1 to `/usr/local/bin/node`, as used by the worker template.
6. Start one application instance; health/OAuth/session/private-read checks first, then
   install/start kanshan-autonomy.service. `--health`, journal logs and exact SHA must agree.
   Prove the worker progresses with every browser closed. Complete real30-minute and
   human dual-phone acceptance on the fixed release; an accelerated test is separate.

Runtime opens fresh or matching v13 only. Existing v12 cannot upgrade implicitly. This
candidate keeps production-v12 reads but refuses its new journey write/advance entry until
the explicit upgrade. Do not run the candidate on a live v12 DB expecting old new-trip behavior.

## Paired recovery

Before allowing new production writes, rehearse stopping candidate app + worker and
restoring the prior code/environment with the retained v12 snapshot. Verify hash,
integrity/FK and real reads, then start only the old code/database pair. Never point old
code at v13. After v13 has accepted new real writes, a v12 rollback loses those new facts;
stop and make a fresh consistent v13 backup, then choose forward repair or an explicitly
approved data reconciliation. This tool does not claim automatic reverse migration.

## Validation and outstanding human work

Run `npm ci`, serial Node24 tests, typecheck/lint, `next build --webpack`, and check-all
on the exact release. `scripts/a13/verify-candidate.mjs` covers actual Next + Chromium with
explicit controlled providers; `scripts/a13/verify-real-wait.mjs` observes actual wall time
in a fresh isolated DB. Set PLAYWRIGHT_MODULE to an installed Playwright module for the
browser runner. Neither supplies human OAuth or physical-phone evidence. Linux startup,
real public provider configuration and human static approval must be recorded separately.
