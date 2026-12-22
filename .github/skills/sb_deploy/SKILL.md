---
name: sb_deploy
description: 'Build and deploy Neonfall to Azure (web SPA + shard container apps), requiring complete test coverage and focused retries after test-only fixes instead of automatically repeating passed suites. Use when the user asks to deploy, ship, release, push to production, redeploy a shard, or asks why the deployed build reports a "-dirty" version.'
---

# Deploying Neonfall

One command owns the whole deploy: `npm run deploy` (`scripts/deploy.mjs`). It applies
Bicep when infrastructure changed and pushes both artifacts. Every shard has two permanent Azure
Container Apps, A (`neonfall-s<id>-a`) and B (`neonfall-s<id>-b`), in its Container Apps environment;
the deploy starts the stopped one on the new image, hands the running games over and stops the old one.
A running app scales to zero while idle and wakes on its first request. The first deploy of this model, or
`npm run deploy -- --cold`, redeploys A in place with downtime and loss of running games.
`npm run deploy:app` refuses changed infrastructure. Bicep still owns every Azure resource. Never update a
shard's image or settings by hand (`az containerapp update`, the portal); the deploy does it through ARM.

## Completion and authorization

For an explicitly authorized deployment, complete the release rather than stopping at the
first failed check. This workflow includes scoped repairs, commits, and normal pushes to
the confirmed upstream branch, followed by focused revalidation and guarded deployment retries until
all required tests pass and the live release is verified. Do not ask again for each routine
repair within that authorized scope. Honor explicit no-commit, no-push, or pause instructions;
resolve a conflicting constraint before taking the affected action.

Editing or reviewing this skill, planning a release, or answering a build-version question
does not authorize a commit, push, or deployment. Never include another session's unfinished
work merely to obtain a clean tree. Infrastructure, billing, access changes, and destructive
data maintenance retain their separate approval requirements; a retry cannot expand scope.

## Private deployment target

This repository is public. The site host, subscription and shared resource names come from the gitignored
`infra/deploy.local.json` (copy [infra/deploy.local.example.json](../../../infra/deploy.local.example.json)), layered over
`infra/deploy.json` by `scripts/deployTarget.mjs`. Without it the deploy stops on the placeholder site host before any
Azure call. Never copy its values into code, docs, commit messages or logs. `<siteHost>` below means its `siteHost`.

## Production authentication

Deployments require the private production environment file at
`packages/server/.env.production.local`, or the path in `NEONFALL_AUTH_ENV_FILE`.
It must contain the production `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`GOOGLE_REDIRECT_URI`, `AUTH_SESSION_SECRET`, `AUTH_SERVER_URL`,
`AUTH_ALLOWED_ORIGINS`, and `AUTH_COOKIE_DOMAIN`. Never use the localhost file.
See [docs/authentication.md](../../../docs/authentication.md) for the exact origins.

The script validates this configuration before verification, sets the public auth URL of the
sign-in shard's app that will be active after the deploy for the browser build, and passes the
allowlisted auth settings to Bicep as a secure parameter after verification succeeds (the session key and
Google client secret become Container Apps secrets). It uses short-lived private files outside the repository;
credential values must never be printed or committed. Both
sign-in shard apps (s0-a and s0-b) receive Google code-exchange credentials and share one redirect URI,
`https://<siteHost>/auth/google/callback.html` (the site's static callback page), which is the only
production URI registered in the Google console; slot changes never need a console change. Other
shards receive the shared session-verification settings. The infrastructure fingerprint includes a hash of
these settings, so changing them makes the next deploy re-apply Bicep.
This does not publish or verify the Google OAuth brand or accept owner attestations.

## Fast paths and safety

- `npm run check` is the daily feedback path: typecheck, lint, Vitest, and a small browser
  smoke suite. Add targeted tests for the affected behavior. Quick checks never create a
  release receipt; they do not replace full release verification.
- `npm run verify` runs typecheck, lint, Vitest, all ordinary browser projects (desktop,
  online, native audio, and touch), the isolated handover browser suite, and the compiled security-browser suite. Every required
  project must pass; a focused run or projects blocked by an earlier failure are not a full
  pass. When the tree is
  clean before and after, it records success in Git metadata (`git rev-parse --git-path
  neonfall/verified.json`), not in the worktree.
- On machines with at least four available CPUs, typecheck, lint and Vitest run together,
  followed by Playwright on its own. Vitest is capped at four workers (or available CPUs
  minus two, whichever is smaller), leaving capacity for static checks. Each stage's output is
  prefixed with its name and its wall time is reported.
- A failed group waits for its already-running siblings to exit and reports every failure.
  No later group, receipt, build, or deployment proceeds after a failure. Set
  `$env:NEONFALL_VERIFY_PARALLEL='0'` for serial troubleshooting; remove it with
  `Remove-Item Env:NEONFALL_VERIFY_PARALLEL` to restore automatic selection. Smaller machines
  default to serial; `'1'` explicitly opts them into parallel checks.
- Deploy commands run their configured verification themselves. Full and app-only paths may reuse a receipt ONLY for the same
  clean commit, Node runtime, dependency install manifest, and environment. Risky-fast is the explicit exception below. A different
  commit, dirty tree, changed install, or changed environment requires verification again.
  A failed verification removes the old receipt. npm lifecycle-only variables are ignored.
- Do not run full verification twice deliberately. Prefer `npm run check` and focused tests while editing,
  then commit and push the authorized release candidate and let deploy run the full gate.
  After a failure, repair and validate the affected behavior before committing, pushing,
  and following the focused retry policy below. Do not restart passed suites merely because
  one test failed or its test code was corrected. To verify separately, run it AFTER the
  release commit in the deployment environment; deploy can reuse that exact clean result.
- `npm run build` remains a standalone typechecked web build. `npm run build:verified`
  requires the receipt and runs Vite without a second `tsc`; deploy uses this guarded path.
  It still rebuilds artifacts for the current commit and never reuses an old bundle.
- Every stage reports elapsed seconds, including verification, infrastructure, builds,
  country database, packaging, publication, and live version checks.

### Focused retry policy

- **No code change:** investigate the failure and rerun only the failed tests. Preserve the
  completed run and its results; do not cancel a progressing run or restart all tests.
- **Test-only change:** rerun the failing test and any directly changed or added tests.
  A test-only repair is not a reason to rerun unrelated passing suites. Run affected
  type/lint checks when test code changes.
- **Shared test helper, fixture or runner configuration change:** rerun the affected suite,
  not every suite. For example, a shared browser fixture can affect ordinary and security
  browser tests; a unit-only helper does not invalidate browser results.
- **Game/application code change:** run the full release gate on the new clean candidate.
  Server, browser, shared core, build, dependency and verification-tool changes count as
  application/release changes, even when made while fixing a test.
- Keep track of what passed, failed and never ran. Native-audio, touch or security projects
  blocked by an earlier failure still need to run; they are not implicit passes.
- **Resumable verification:** `npm run verify` resumes an unfinished full run by default: it
  repeats typecheck, lint and Vitest, then only failed and never-run browser tests (in project
  dependency order, without re-running passed dependency projects), the handover suite if it
  had not passed, and the security suite if it had not passed. It records a receipt only when the commit, clean tree, install, runtime and
  environment are unchanged since the recorded run, which is the no-code-change retry above.
  After any commit, including a test-only repair, the resume passes without a receipt: explain
  that, and ask before `npm run verify -- --full` or a full deploy gate. Deploy's own verification
  never resumes. Never fabricate a receipt, edit the progress records, or bypass verification.
  The one explicit exception is the user-only risky-fast path below; offering it is fine, choosing it is not.

### Risky-fast deployment (user-requested only)

`npm run deploy:risky-fast` (or `npm run deploy -- --risky-fast`, optionally with `--app-only`) runs typecheck,
lint, Vitest, the `e2e:smoke` subset (including four native-touch cases) and then `e2e:security`, and skips
the full ordinary Playwright projects (desktop, online, native audio, touch) and the handover browser suite.
Server and web bundles are still built normally. Use it only when the user
explicitly asks for a risky-fast deploy of this release. Never pick it yourself to escape a slow, failing or
flaky gate, a focused-retry receipt blocker, or a missing receipt; a failed browser test is still a release
blocker for an ordinary deploy. A general deployment authorization is not a risky-fast authorization.

It writes, revokes and replaces no receipt. If a full receipt already matches the commit, that receipt and
its guards are used. Otherwise a receipt-free guard re-checks the clean commit, dependency install, runtime
and environment, as recorded when verification started, before every publish step and around the web build. Everything else is unchanged:
clean tree, Azure login, production auth, infrastructure, shard settings and live version/`-dirty` checks.
Bare `npm run deploy --risky-fast` is refused before Azure, because npm swallows the flag. When reporting,
state plainly which suites were skipped and that the release was not browser-verified.

`npm run deploy:fast-fast-risky` (`--risky-fast --no-e2e`) goes further: typecheck, lint and Vitest only, with
no smoke or security browser suite. The same rules apply, and a risky-fast request is not a fast-fast-risky
request: use it only when the user asks for it by name for this release, and report that no browser suite ran.

### App-only deployment

Use `npm run deploy:app` only for an artifact release with unchanged infrastructure.
The first deploy on a workspace must be a full `npm run deploy` to record a successful
infrastructure baseline. App-only verifies all files under `infra/`, resolved deploy
parameters, subscription and resource group against that baseline. It also checks that
Azure's `main` deployment is still the recorded successful deployment, reads current
outputs from Azure, and checks each shard container app's region, single-revision mode, 0-1 replicas and
external ingress to port 8080.

Missing or mismatched history, new shards, changed parameters, or a replaced/in-progress
Azure deployment fail closed and require a full deploy. This is not an Azure resource-drift
detector: use a full deploy to reconcile manual resource changes. App-only still verifies,
rebuilds, publishes BOTH web and server, and checks live versions. It does not change
billing, disable health checks, or scale shard instances.

### Shard switches (A/B handover)

Before verification the deploy reads each app's `runningStatus` and `/health` (which wakes a running app
scaled to zero) and plans every shard:

- Exactly one app is the ready owner: stop the idle app, start it, switch it to the new image in one new
  revision, wait for a standby on this build, transfer the games (`beginAndWaitForHandover`), and stop the
  old app only after the new site is published and checked.
- No settled owner (the first deploy of this model, or both stopped): cold deploy of A. The deploy
  stops B, confirms it is stopped, stops and starts A, puts the new image and a one-shot
  `NEONFALL_HANDOVER_RESET` nonce into one new revision, waits for the ready owner, then removes the nonce
  (one more revision). Running games are lost.
- Two owners, or a running app whose health stays unreadable: the deploy stops before
  verification. Retry shortly; `npm run deploy -- --cold` forces the cold path for every shard.

For an infrastructure-unchanged handover, the active source must remain untouched and serving while
the idle target is stopped, started, updated and checked. Each template update waits until the new revision
is ready and the only active one, so the target's health answers come from the new image; the target must report
the expected version and healthy standby state before the deploy re-confirms the source and starts handover.
A target failure before that point must not publish the web map, stop the source or run final target checks.
A full infrastructure deployment passes every existing app's running image and the account settings into Bicep,
so it changes a running source only when the template itself changes.

Every Bicep-owned setting must be backward-compatible with the oldest server image that may
still run on either A/B app. Never change an existing setting's grammar or meaning incompatibly in
place. Add a suffixed key such as `_V2`, make new code prefer it with an intentional fallback, and preserve the
legacy key unchanged until no app can run an image that reads it. Pin both parsers and exact generated
values in tests before deploying the Bicep change. Do not introduce a versioned key when the current shape is
unchanged; `NEONFALL_TOURNAMENT_SLOTS` remains the current six-slot setting.

The plan is re-read after verification and must not change, since the browser bakes in the
sign-in app. The server image builds first (`az acr build` into the configured registry), since Bicep creates any missing
app with it; the web build runs beside it; shards then roll out together, so their
log lines interleave; each carries its app or step name. `npm run deploy -- --serial-shards` rolls
them out one at a time. After any failure nothing new starts and running work finishes. A target failure before
handover leaves its source serving; a failure after another shard completed handover cannot roll that shard back.
The site publishes only after every rollout succeeds, and the next deploy re-plans from live state. Nothing is deleted by a switch. The
browser map lists both apps per shard with the active one as `url` and `sleeps: true`, and the CSP allows every app.
A stopped app, and a running one with no replica, costs nothing. Starting apps,
stopping apps, pushing images and the cold reset are part of an authorized deploy; Bicep changes
(environments, apps, DNS, certificates, identity, roles) need the usual infrastructure authorization.
Checkpoint manifests/chunks expire no later than one hour from freeze; the ownership marker is
intentionally non-expiring and carries no room/game credentials.

### Country database cache

The validated current-month DB-IP file and its checksum receipt live in ignored
`packages/server/data/`. Repeated deploys reuse it. A previous-month fallback is rechecked
after 24 hours so it can be replaced when the new release appears. Downloads have a timeout,
are validated before replacement, and retain the last good database on failure. With no
valid cache or download, countries remain unknown; the deploy does not delete a good cache.

### Browser test parallelism

Vitest runs test files in parallel, and the expensive bot simulations are split across files
so they can use separate workers. Verification overlaps unit tests with static checks, not
with browsers: overlapping the two test suites caused worker communication timeouts.
Unfiltered `npm run e2e` uses `scripts/e2e.mjs` to serve the whole run from one web server
and one backend in a single Playwright invocation. Backend specs run in `desktop-online`
(`NEONFALL_E2E_ONLINE_WORKERS`, default 3) and then the one-worker `desktop-online-serial`
lane for `@serial` cases. After every desktop lane passes, the `@native-audio` cases run in
the one-worker `desktop-audio` project, then touch runs with two gesture workers. Security
acceptance runs separately afterward. Retries and assertion timeouts are unchanged.
Set `NEONFALL_E2E_SHARDS=2-4` to choose isolated shard pairs instead, each with its own
backend, web server, optimizer cache and result directory. Filtered `npm run e2e -- ...`
commands pass through to one normal Playwright invocation, so `--workers=1` still controls
a focused troubleshooting run.
To run just touch without its scheduling dependencies, use `--project=touch --no-deps`.

Each Playwright invocation starts its own web and backend servers on automatically selected
free ports; it never reuses a development server or a server from another worktree.
`NEONFALL_E2E_WEB_PORT` and `NEONFALL_E2E_SERVER_PORT` can still pin ports, but occupied
overrides fail explicitly and use the single-invocation path. Explicit parallel sharding
with fixed ports/run IDs is rejected. Traces and screenshots live under `test-results/<run-id>/`,
so a second invocation cannot delete the first one's artifacts. Temporary optimizer caches
are removed after their owning invocation exits, including on failures.

To check every test repeatedly, use `npm run e2e -- --no-deps --repeat-each=3`.
Without `--no-deps`, Playwright only repeats touch; its desktop dependencies run once.
This stress command permits touch and desktop to overlap; normal verification keeps the
ordered scheduling above. When adding gameplay tests, use the shared drop/finish helpers
to await each placement: the engine accepts only one hard drop per simulation tick.

### On-device performance diagnostics

Open `https://<siteHost>/?debug=perf` to show local-only performance statistics
during play. The panel reports the build stamp and optimized/dev mode; pause to freeze
the last five seconds for a screenshot. `Reset stats` starts a fresh measurement window.
Drawing CPU time excludes native rasterization, GPU, and display latency, and touch
dispatch time is not total input-to-display latency. The flag does not change rendering
or gameplay; omit it to leave diagnostics disabled.

## The `-dirty` rule (the reason this skill exists)

Both build stamps are computed the same way, at build time:

- [packages/web/vite.config.ts](../../../packages/web/vite.config.ts) -> `__APP_VERSION__`
- [packages/server/build.mjs](../../../packages/server/build.mjs) -> `process.env.NEONFALL_VERSION`

Each runs `git rev-parse --short HEAD` and appends `-dirty` when `git status --porcelain`
is non-empty. **Any** file that git can see — including untracked ones — makes the deployed
build say `-dirty`, and `checkVersion` treats a dirty client as permanently stale, so players
get a "refresh before playing online" nag that a refresh cannot clear.

So the working tree MUST be clean at the moment `npm run build` runs. Known traps:

- `deploy.log` is **not** in `.gitignore`. Never tee deploy output into the repo. Log to
  `$env:TEMP` instead, or don't log to a file at all.
- `test-results/`, `playwright-report/`, `dist/`, `packages/server/dist` are already ignored,
  so running `verify` first is safe.
- `packages/web/public/shards.json` stays pointed at localhost on purpose. Deployment builds
  the SPA and writes the real shard map in a temporary directory outside the repository,
  leaving the local preview's `packages/web/dist` untouched. Do not "fix" the committed copy.

## Procedure

1. **Confirm release scope, Git destination, and Azure login.**

   ```powershell
  git status --short
  git log --oneline -1
  git branch --show-current
  git rev-parse --abbrev-ref '@{upstream}'
  $configured = (Get-Content infra/deploy.local.json -Raw | ConvertFrom-Json).subscription
  $active = az account show --query id -o tsv
  "azure_login=$([bool]$active) subscription_configured=$([bool]$configured) subscription_match=$($active -eq $configured)"
   ```

  Report only those results; never print the subscription ID or name, tenant, or signed-in user.
  With no configured subscription the deploy uses the CLI's active one, so ask the user to confirm it first.

  Inspect staged, unstaged, and non-ignored untracked changes and identify the authorized
  release paths. Validate those changes, stage only those paths, and commit them. If the
  release is already committed, do not create an empty commit. Preserve unrelated changes;
  if they prevent a clean release, ask rather than stashing, discarding, or committing them.
  Check Azure login before spending time on the full gate.

   A partial edit left behind by another agent is the likeliest thing you will find. Read the
   diff before deciding: a deletion with no counterpart (a prop dropped from a call site whose
   component still requires it) fails `tsc` and cannot be committed as-is.

  Push the reviewed candidate with a normal, non-force push to the confirmed remote and
  branch. Verify that remote branch points to the exact candidate commit. Missing or
  ambiguous upstreams, unexpected outgoing commits, rejected pushes, and concurrent remote
  changes need resolution before deployment; do not choose a new destination, force-push,
  or overwrite history. Require empty `git status` output before the release gate.

2. **Require the complete gate on the exact clean candidate.** The deploy script checks cleanliness and Azure login before deciding
  whether to reuse the verification receipt or run the configured verification groups
  (normally typecheck + lint + Vitest, then ordinary Playwright, `e2e:handover`, and `e2e:security`). There is no separate npm
  `predeploy` hook duplicating this work. Calling
  `node scripts/deploy.mjs` directly does NOT bypass verification; only the explicit, user-requested
  `--risky-fast` flag narrows it, to static, unit, smoke and security checks. Failed checks stop
  before any Azure mutation. On failure, follow the mandatory repair loop below, then return
  to this step subject to the focused retry policy; do not automatically restart the full
  gate after a test-only repair or stop at a failure report when a scoped repair is feasible.

3. **Deploy.** Redirect the output; do not let it stream back.

   ```powershell
  $log = Join-Path $env:TEMP ("neonfall-deploy-{0}-{1}.log" -f (git rev-parse --short HEAD), [guid]::NewGuid().ToString('N'))
  npm run deploy *> $log
  $code = $LASTEXITCODE
  (Get-Content -LiteralPath $log -Tail 35) -replace '[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', '<guid>'
  "EXIT=$code"
   ```

  Azure errors can quote resource paths containing the subscription ID, so mask GUIDs like this whenever
  showing any part of the log.

  Use `npm run deploy:app` instead when its unchanged-infrastructure prerequisites hold.
   The run is long and loud enough that a tool capturing it live can truncate and kill the
   process mid-Bicep. `$env:TEMP` is outside the repo, so the log cannot dirty the tree.
  Retain a separate log for each attempt. Check `EXIT=0`; a non-zero exit is incomplete
  until its cause and every unfinished release check have been resolved.

   It runs, in order:
   - Clean-tree and Azure login checks, then verification or exact-result reuse.
   - Full deploy: `az stack group create -g neonfall-rg -n main -f infra/main.bicep
     --action-on-unmanage deleteResources --deny-settings-mode none`. The stack deletes any resource the
     template no longer declares, including a removed shard's DNS records; app-only: validate the recorded
     infrastructure baseline. Read `shardUrls` and `siteUrl`
     from the stack outputs, never from a stale local shard map.
   - Validate auth settings against the resolved site/shard URLs; Bicep receives them as a secure
     parameter (secrets as Container Apps secrets), so no separate settings write follows.
   - `npm run build -w @neonfall/server`, the country database, then `az acr build` of
     `packages/server/Dockerfile` into the configured registry (`neonfall-server:<commit>-<timestamp>`), before Bicep.
   - Per shard, stop/start the target container app and PATCH its template to the new image (ARM through
     `az rest`), waiting for the new revision to be the only active one.
   - Verify every shard's clean build stamp before publishing the new browser.
   - Guarded web bundling without duplicate typechecking into a temporary directory,
     then write its `shards.json` and CSP connection origins from the resolved `shardUrls`.
   - Validate the exact installed/locked SWA CLI and the build/hash-pinned official uploader
     through `scripts/publisher.mjs` before reading the deployment token. Rehash the executable
     immediately before invoking it; pass the token only in a filtered child environment,
     never via arguments or verbose logs. No unpinned `npx` or moving uploader tag is allowed.
     Temporary auth files and SPA artifacts are cleaned up; verified uploader bytes are cached
     outside the repository under `~/.neonfall-tools`.
   - Live shard and SPA build-stamp verification, required shard settings, and a final
     clean-tree/commit check. A failed health/version check makes deployment fail.

   The target (name, resource groups, `location`, shard regions) lives in `infra/deploy.json`.
   Env vars override it for one run: `NEONFALL_NAME`, `NEONFALL_RG`, `NEONFALL_DNS_RG`,
   `NEONFALL_LOCATION` and `NEONFALL_SHARD_LOCATIONS` (`id=region` pairs, e.g. `0=canadacentral`).

4. **Confirm the deployed version has no `-dirty`.** The script now checks this itself;
  these commands are useful for independent diagnosis:

   ```powershell
   $siteHost = (Get-Content infra/deploy.local.json -Raw | ConvertFrom-Json).siteHost
   $expected = git rev-parse --short HEAD; "expected=$expected"
   (Invoke-WebRequest -Uri "https://s0-a.$siteHost/health" -TimeoutSec 60).Content
   ```

   `/health` returns `{ ok, shard, version, accepting, rooms, state, ... }`. `version` must equal
   `$expected` exactly — no suffix. Check the shard's active app (`s0-a` or `s0-b`, the published map's `url`)
   for every shard in `infra/deploy.json`; a request to an app scaled to zero waits for it to start, and a
   stopped standby does not answer.

   The SPA stamp is baked into the bundle, so read it out of the deployed asset rather than
   opening a browser:

   ```powershell
   $html = (Invoke-WebRequest -Uri "https://$siteHost/" -TimeoutSec 30).Content
   $asset = ([regex]::Matches($html, '/assets/[A-Za-z0-9_.-]+\.js') | ForEach-Object { $_.Value } | Select-Object -First 1)
   $js = (Invoke-WebRequest -Uri "https://$siteHost$asset" -TimeoutSec 60).Content
   Write-Output ("sha_present=" + ($js -match $expected)); Write-Output ("dirty_present=" + ($js -match 'dirty'))
   ```

   Keep each `Invoke-WebRequest` on its own line and assign before use — a long one-liner
   piping a multi-megabyte body comes back mangled in the terminal.

   The title screen footer reads `build <sha> · server <sha>` for a human check, but a stale
   service worker can serve the previous build to a browser that has been there before —
   hard-reload or use a private window before calling it a regression.

5. **Leave nothing behind.** `git status --short` must still be empty when you are done. A
   parallel session can dirty the tree *during* the deploy; the stamp is taken when the build
  starts, so re-check the version rather than assuming. Confirm HEAD and the pushed remote
  branch still match the verified live commit. Clean up only agent-owned server process
  trees and confirm their listeners are gone; never touch the user's reserved preview ports.

## Mandatory failure repair and retry loop

1. **Wait and inspect.** Let the failed command and its sibling checks finish before editing
  or starting another attempt. Use synchronous terminal execution for one-shot commands;
  if a tool moves one to the background, await its completion notification. Do not poll,
  sleep, or issue another command in the same active shell. Read the actual attempt log
  and newest matching error context/trace before rerunning. Compare embedded test source
  with the current file and distinguish assertion failures from service/browser failures.
2. **Repair the cause.** Make the smallest in-scope code or fixture change supported by the
  evidence. Extend an existing regression test and update `AGENTS.md` when behavior changes.
  Correct outdated test data when the intended contract changed; do not restore unwanted
  compatibility just to make a test green. For an intermittent failure, investigate its
  owning timing, input, network, or lifecycle boundary instead of blind reruns until green.
3. **Validate locally first.** Immediately rerun the failing or behavior-scoped check after
  the edit. Complete affected type/lint checks and nearby regressions before another full
  gate. Keep assertions, native clocks, meaningful pixel checks, production budgets and
  test coverage intact. Never add `.skip`, `.only`, retries, permissive timeouts, or weaker
  assertions merely to pass. Filtered tests and quick checks do not create a release receipt.
4. **Commit and push the repair.** Inspect the combined diff, stage only the release/repair
  paths, and create a descriptive commit after focused validation passes. Push normally
  to the same confirmed upstream and verify its exact commit. Require a clean tree again.
  Do not amend unrelated commits, force-push, create empty repair commits, or include
  another session's edits. If the failure needed no file changes, no new commit is needed.
5. **Continue without unnecessary repetition.** Apply the focused retry policy: test-only
  fixes rerun failures and directly changed tests; shared test changes rerun affected suites;
  game/application changes require the full gate. Complete any previously blocked projects.
  Before invoking deploy again, check whether its valid exact-commit/runtime/dependency/environment
  receipt can be reused. If current tooling cannot accept the available focused evidence,
  explain the blocker and ask rather than automatically restarting everything or modifying
  the pipeline. Never edit a receipt or bypass clean-build checks. Freeze source, HEAD and
  the index while verification and publication run.
6. **Resolve publication failures too.** After an upload or health failure, inspect which
  artifacts actually reached Azure before retrying. Use bounded read-only health/asset
  checks to distinguish a temporary post-upload failure from a failed publication; an upload
  alone is not success. Complete every remaining version, configuration, receipt, remote
  commit and clean-tree check. If publication must be retried, first ensure no earlier
  process or ARM deployment is still active. Do not repeat data resets or grant permissions.

Repeat this loop until every required test passes on the final clean, pushed commit and
the SPA plus every shard are verified on that exact version without `-dirty`. Report the
test results, deployed version/URL, repair commits and any recovered deployment errors.
An isolated green rerun does not establish a flaky test's root cause or lasting stability.

Stop only for a user pause or a genuine blocker requiring their action: missing secrets or
access, conflicting work, an unresolved push destination/conflict, an external outage that
cannot be resolved safely, or new destructive/infrastructure scope requiring approval.
Explain the blocker and partial verification honestly; never declare deployment complete.
The skill directs this agent loop; `scripts/deploy.mjs` itself still fails closed rather
than modifying application code or pushing automatically. Its only automatic commit is the
`Release contract v<N>` commit described under the constraints below.

## If the deploy is interrupted

A deployment stack update keeps running server-side after its client dies, and a second
`az stack group create -n main` collides with it. Confirm no local process survived, wait
for Azure, then resume:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'deploy.mjs' } | Select-Object ProcessId
az stack group show -g neonfall-rg -n main --query provisioningState -o tsv
```

The script is safe to re-run from the top once that reports `succeeded`. Interruption does
not roll back a stack update: removed shards may already be deleted, and hostname bindings
pass through `sslState: 'Disabled'` before TLS is rebound. Before calling service unchanged,
check each shard's `/health`, the sign-in host and HTTPS, not just the artifact uploads.

## If it went out dirty

Do not patch the deployed artifact. Commit (or revert) the working tree so it is clean, then
re-run `npm run deploy`. Players on the bad build need `forceRefresh`
([packages/web/src/net/version.ts](../../../packages/web/src/net/version.ts)), which unregisters the
service worker and drops every cache — a plain reload keeps serving the cached old build.

## Constraints that a deploy must not violate

- Each shard container app stays at **at most one replica** (`maxReplicas` 1). Rooms are in-memory, so a second
  replica splits a room's players across processes that cannot see each other. Add shards, never replicas.
- Single revision mode, external ingress to port 8080 (WebSockets) and `TRUST_PROXY=azure` are required;
  `infra/main.bicep` sets them. Do not deploy a shard configured outside Bicep.
- To drain a shard instead of deleting it, set `ACCEPTING=false`: existing rooms play on and
  `POST /rooms` returns 503.
- Production runs the esbuild single-file bundle under plain `node` in the shard image. `tsx` is dev-only.
- Every deploy, including app-only and risky-fast, runs `npm run contract:release` before verification. It regenerates
  contract output, bumps only when the wire contract differs from the newest release (ignoring annotations), sets
  `MIN_NETWORK_PROTOCOL_VERSION` to the previous version, captures the released baseline and fixtures, and commits
  `Release contract v<N>` before verification. A breaking change stops the deploy for a compatibility decision; no
  protocol bump occurs when the released contract is unchanged. Shards still publish before the browser (N-1).
  That commit moves HEAD past the pushed candidate and the deploy verifies and publishes it: push it normally to
  the same upstream before the final HEAD/remote comparison, never force-push or amend it.
