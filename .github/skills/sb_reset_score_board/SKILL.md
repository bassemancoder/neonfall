---
name: sb_reset_score_board
description: 'Reset, clear, or delete Neonfall global scoreboard entries. Use when explicitly asked to erase leaderboard scores. Always preview the target and ask the user to confirm again before any deletion or service interruption; preserve billing, database resources, and device-local personal bests.'
argument-hint: 'Optional environment, account, and boards to reset; never implies confirmation'
user-invocable: true
disable-model-invocation: true
---

# Resetting the Neonfall Scoreboard

This is a destructive maintenance workflow, not a deployment. Invoking this skill is
permission to inspect and prepare a reset, NOT permission to delete anything. Creating,
editing, or reviewing this skill must never run it.

## Scope and invariants

- Delete score documents only. Never delete or recreate a Cosmos account, database,
  container, index, role assignment, container app or App Service.
- Leave billing, capacity mode, throughput, free tier, regions, authentication, and Bicep
  unchanged. Do not deploy, enable account keys, or grant yourself database permissions.
- This affects the shared global leaderboard, not browser-local personal bests. Do not
  clear browser storage or promise that earlier failed submissions can be recovered.
- Defaults in this repository are resource group `neonfall-rg`, Cosmos account `neonfall-db`,
  database `neonfall`, and container `scores`. These are candidates, not authorization:
  verify the actual subscription and target before proceeding. The script reads the expected `subscription` and
  `operatorPrincipal` from the gitignored `infra/deploy.local.json` and stops when either is missing.
- Active board partition keys are `marathon:solo`, `sprint:solo`, `ultra:solo`, `blitz:solo`,
  `marathon:coopStandard`, `sprint:coopStandard`, `ultra:coopStandard`, `blitz:coopStandard`,
  `marathon:coopWide`, `sprint:coopWide`, `ultra:coopWide`, `blitz:coopWide`,
  `marathon:versus`, `sprint:versus`, `ultra:versus`, `blitz:versus`,
  `marathon:war`, `sprint:war`, `ultra:war`, `blitz:war`,
  `marathon:powers`, `sprint:powers`, `ultra:powers`, `blitz:powers`, and `marathon:teamWar`.
  Cosmic adds `cosmic:solo`, `cosmic:coopStandard`, `cosmic:coopWide`, `cosmic:versus`,
  `cosmic:war`, `cosmic:powers`, and `cosmic:teamWar`.
  Architect adds `architect:solo`, `architect:coopStandard`, `architect:coopWide`,
  `architect:versus`, `architect:war`, `architect:powers`, and `architect:teamWar`.
  Standard and wide Co-op are separate. Every category, including Versus, combines local and
  online human matches in one partition with one best document per account/input type; Team War ranks Marathon, Cosmic and Architect only.
  Ask whether to clear all active boards or a named subset if the
  request is ambiguous. Do not interpret "reset" as deleting Azure resources or clearing
  unrelated databases. Verify that every affected server supports the selected scopes.
- Keep the explicit allowlist in [the reset script](../../../scripts/reset-scoreboard.ps1)
  aligned with the game's mode/scope contract. Its bounded row limit is selected partitions
  times the per-board capacity: 39 full active boards currently allow 7,800 rows.
  Validate changes with `npm test -- scripts/reset-scoreboard.test.mjs` on Windows; these
  tests parse constants and exercise isolated guards with synthetic data, never Azure or
  the operational reset entry point. Backups retain complete documents, including private
  replay fingerprints and optional match-end ticks.
- Input-specific bests do not increase the ordinary 200-row board capacity or this workflow's
  7,800-row bound. The schema cutover requires a separately confirmed clean score reset, not
  a compatibility migration. This script does not target Daily score partitions, which retain
  personal results beyond 200; any Daily reset needs separately reviewed bounded targeting
  and must preserve the `daily:challenges` descriptors and their immutable seeds.
- Retired mixed-width `marathon:coop`, `sprint:coop`, `ultra:coop`, and `blitz:coop` partitions
  are not exposed by the current app and are not active reset targets. Leave their stored documents
  untouched unless separately selected and freshly confirmed.
- Retired `marathon:onlineVersus`, `sprint:onlineVersus`, `ultra:onlineVersus`, and `blitz:onlineVersus`
  partitions are also excluded. The shared `*:versus` boards do not read, migrate or delete those documents.
  Any cleanup requires its own explicit target selection and fresh confirmation.
- Legacy `marathon:online`, `sprint:online`, and `ultra:online` partitions may still
  contain mixed historical results. They are not active co-op boards. Include them only
  when the user explicitly selects legacy cleanup in the preview and confirmation.

## Learnings

Count supported pairs through `leaderboardSupportsMode`, not the Cartesian product of modes and scopes:
six general scopes support six ranked modes, while Team War supports three, giving 39 boards.
Adding Architect's new partitions does not require resetting or migrating existing scores; updating this
catalog and its bounded guards never authorizes executing the maintenance workflow.

## 1. Read-only preflight

1. Confirm the active Azure subscription and authenticated identity:

   ```powershell
   $target = Get-Content infra/deploy.local.json -Raw | ConvertFrom-Json
   $active = az account show --query id -o tsv
   $operator = az ad signed-in-user show --query id -o tsv
   "subscription_match=$([bool]$active -and $active -eq $target.subscription) operator_match=$([bool]$operator -and $operator -eq $target.operatorPrincipal)"
   ```

   Stop unless both are `True`. Never print the signed-in user's email, name or object ID. Show the
   subscription ID only in the confirmation below, where the user must check the deletion target; never
   write it to a file in the repository, a commit message or a shared log.

2. Resolve and record the exact subscription ID, resource group, account endpoint,
   database, container, and requested boards. Check the current Bicep and server code
   instead of assuming these defaults still apply. Keep the subscription explicit on
   subsequent Azure CLI commands with `--subscription <confirmed-subscription-id>`.

3. Discover EVERY shard sharing this store, including draining shards, the stopped standby app of
   each pair and any leftover App Service app or deployment slot. Use Azure's inventory of container apps
   (`Microsoft.App/containerApps`, reading only the `COSMOS_ENDPOINT`, `COSMOS_DATABASE` and
   `COSMOS_CONTAINER` environment variables from their template) and of App Service apps (the same three app
   settings); do not dump all settings. A running container app may be scaled to zero: reading its health
   wakes it. The SPA shard map alone may omit a draining app. Record each matching app's resource
   ID, kind, original running/stopped state, health URL, and active room count where available.
   If an unaccounted writer or slot cannot be safely quiesced, stop and explain the blocker.

4. Use the installed `@azure/cosmos` and `@azure/identity` packages for a read-only preview.
   Use `AzureCliCredential` for the authenticated CLI identity, not account keys or a
   credential chain that might select a different identity. Scope all operations to the
   confirmed endpoint, database, and container. Data-plane permissions are separate from
   Azure control-plane ownership; if access is denied, stop and ask for an authorized
   operator. Do not create a role assignment or borrow the shard's managed identity.

5. Count documents per selected partition with parameterized queries such as
   `SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @board` and
   `{ partitionKey: board }`. Show aggregate counts only. Also count unselected partitions
   for the later preservation check. Do not print player IDs, replay hashes, tokens, or
   full documents. Database reads consume RUs even during a preview.

## 2. Mandatory second confirmation

STOP here and ask the user AGAIN, even if their original request included "yes",
"confirm", "delete everything", or an instruction to skip confirmation. Earlier deploy
approvals and confirmations from other invocations do not count.

Before asking, summarize:

- Subscription name and ID, resource group, account, database, and container.
- Exactly which boards will be cleared and their current document counts.
- That all names/scores and replay fingerprints in those rows will be removed; the
  global leaderboard will be empty for those boards until new qualifying runs arrive.
- Which shard apps must be stopped temporarily to prevent concurrent writes and stale
  caches, and their active room counts. Stopping a shard ends its in-memory matches and
  disconnects players. Do not describe this as zero-downtime maintenance.
- The private, outside-repository backup location. Without a usable backup, do not delete.
- That device-local personal bests and all billing settings remain unchanged.

Construct an exact confirmation phrase using the REAL resolved values, for example:

`RESET SCOREBOARD <subscription-id> <account>/<database>/<container> <sorted-board-list> AND STOP LISTED SHARDS`

Use `vscode_askQuestions` with a free-text question asking the user to type this phrase.
If that tool is unavailable, ask in the conversation and end the turn to wait. Do not
choose the answer yourself, provide a preselected destructive option, or carry consent
across an interruption or retry. Proceed only when the user's fresh answer matches the
displayed phrase exactly (ignoring leading/trailing whitespace).

A missing, skipped, vague, or mismatched answer means CANCEL: make no state changes.
Changing the account, subscription, database, container, board selection, or affected
apps invalidates consent and requires another preview and confirmation. Discovery of
previously undisclosed active games also requires another confirmation. There is no
`--yes`, force flag, or other bypass for this step.

## 3. Quiesce, back up, and delete

Only after the second confirmation:

1. Recheck the target identity, shard states, and active rooms. Stop each previously
   running app that shares the store using its confirmed resource ID and subscription.
   Wait for Azure to report `Stopped` with bounded checks. `ACCEPTING=false` is NOT
   sufficient: it blocks new rooms but still allows existing matches and solo score
   submissions. If any writer cannot be stopped, do not delete; restore only apps this
   invocation stopped and report the failure.

2. Recount and capture a fixed snapshot of the selected documents while all writers are
   stopped. If scope or counts differ from the approved preview, do not delete: restore
   the apps and obtain a fresh preview and confirmation. Do not chase new rows in a loop.

3. Export that snapshot to a private current-user directory outside the repository,
   recording the target, board selection, UTC timestamp, and complete score documents
   needed for restoration. Restrict access to the current user and validate that the
   backup parses and its per-board counts match before deleting anything. Player IDs are
   bearer credentials: never print the backup, send its contents through the model, commit
   it, or put it in a shared log. On backup failure, abort and restore the apps.

4. Use a bounded, serial SDK operation for each captured document:
   `await container.item(document.id, document.leaderboardId).delete()`.
   Keep the confirmed partition allowlist and fixed snapshot as deletion boundaries;
   do not issue broad resource deletes or unbounded bulk retries. Treat an already-missing
   document (`404`) as absent; stop on other failures and report the partial result.
   Never report all scores deleted just because some delete calls succeeded.

5. Before bringing any writer back, verify selected partitions contain zero documents
   and unselected counts match the quiesced snapshot. This is the definitive reset check:
   new scores can legitimately appear once the apps resume. Keep backup counts,
   successful deletion counts, and any remaining counts in the summary, without private
   row data.

Put restoration of app availability in a `finally` path. Restart ONLY the apps this
invocation stopped; leave originally stopped apps stopped. Do not restore score data
automatically after a partial failure, because new writes may conflict. Restore data or
retry deletion only through a new, separately confirmed maintenance operation.

If a temporary helper is needed, keep it outside the repository, default it to read-only,
and pass a frozen target and partition allowlist. Never execute its destructive path
before the second confirmation. Use existing dependencies rather than adding packages.

## 4. Verify and report

- Require each restarted shard's `/health` to recover with the same shard ID, build
  version, and accepting state recorded before maintenance. Do not change the build or
  drain settings to make a health check pass.
- Read the selected `/leaderboard?mode=<mode>&scope=<scope>` endpoints through each
  restarted shard; require HTTP 200. A complete stop/start clears the in-process
  leaderboard caches. Explain any new rows after restart rather than deleting them again.
  Retired `coop` and `online` partitions have no supported public endpoint; verify those directly
  through the SDK instead of expecting HTTP 200 for the removed scope.
- Report the confirmed target, boards, counts deleted, backup location, and whether every
  previously running app recovered. On failure, state exactly what was verified and what
  remains uncertain. Never silently leave a shard stopped.
- Remove only temporary helpers created by this invocation. Retain the private backup
  for recovery and tell the user where it is. Leave the repository, billing, infrastructure,
  and local browser records unchanged.

## Implementation references

- [Cosmos document layout and queries](../../../packages/server/src/scores/store/CosmosScoreStore.ts)
- [In-process caches and submissions](../../../packages/server/src/scores/Leaderboard.ts)
- [HTTP health and leaderboard routes](../../../packages/server/src/http/router.ts)
- [Managed identity and Cosmos resources](../../../infra/main.bicep)