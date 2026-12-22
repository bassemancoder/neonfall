# Security Controls

## HTTP and WebSockets

Malformed request targets return HTTP 400 before routing or allocating rooms. Raw request
targets, cookies, account markers, and private identities must not be logged on rejection.

Server logs are JSON lines from [log.ts](../packages/server/src/log.ts), written to stdout/stderr by the shard
container apps and sent through their Container Apps environment's diagnostic setting to the `neonfall-logs`
Log Analytics workspace (`ContainerAppConsoleLogs`, 30 days, capped at 0.1 GB of ingestion a day). They record fixed route labels, status codes, room codes,
handover transitions, store failures and score outcomes, never owner IDs, device IDs, tokens,
tickets, cookies, IP addresses, request bodies or query strings. Accounts appear only as a 12-hex
keyed pseudonym, optionally beside their public leaderboard name, so repeated integrity rejections
from one account can be linked without exposing its identity. Online game summaries (`gameFinished`) list the
same keyed pseudonyms for every human participant, guests included, so a guest's device can be linked across
its games for the 30-day retention; names and raw client IDs are never written. Anyone with access to the App
Service logs can read those public names and room codes.

[SocketServer](../packages/server/src/net/SocketServer.ts) owns admission before upgrade,
connection lifetime, and ingress budgets. HTTP 403 rejects a foreign browser origin, 429
rejects per-IP limits, and 503 rejects global capacity. Origin headers are not authentication
for native clients. Guest multiplayer remains supported.

| Setting | Default | Meaning |
| --- | --- | --- |
| `WS_MAX_CONNECTIONS` | 256 | Concurrent sockets per shard, including unjoined sockets. |
| `WS_MAX_CONNECTIONS_PER_IP` | 16 | Concurrent sockets per trusted client address. |
| `WS_UPGRADE_BURST` | 20 | Per-IP connection-attempt burst. |
| `WS_UPGRADE_REFILL_MS` | 1000 | Time to restore one upgrade token. |
| `WS_JOIN_TIMEOUT_MS` | 10000 | Initial membership deadline; invalid messages cannot extend it. |
| `WS_HEARTBEAT_TIMEOUT_MS` | 15000 | Deadline for the outstanding application ping. |
| `WS_MAX_MESSAGES_PER_SECOND` | 300 | Per-socket messages/control frames before parsing. |
| `WS_MAX_BYTES_PER_SECOND` | 131072 | Per-socket incoming payload bytes, including control frames. |
| `WS_MAX_BUFFERED_BYTES` | 262144 | Outgoing queued bytes plus the next payload. |

Overrides must be positive safe integers. These are conservative resource ceilings, not a
measured B1 gameplay capacity guarantee. Evaluate legitimate shared-NAT usage before changing
them. Each incoming message is also limited to 8 KiB, with 128 fragments/buffered chunks and
WebSocket compression disabled. Room messages are binary frames of raw-deflated JSON; the shard
inflates each client frame with an 8 KiB output limit, so a small frame cannot expand into a large
one, and drops undecodable or oversized frames. Text frames come only from outdated pages: they get a
text `versionMismatch` reply and the socket closes. The compression hides traffic from a casual look in
browser developer tools; it is not encryption or authentication, since the browser bundle decodes it.
The heartbeat sweep runs at most every second. Active multiplayer rooms
also own a cancellable five-second deadline from the last valid heartbeat confirmation, rather
than waiting for another sweep or the longer transport ceiling. Lobby and solo retain the
configured outstanding-ping timeout. A slow, expired, or over-budget socket is terminated without
waiting for its peer to complete a close handshake. Reconnect retains the existing membership
rules; duplicate/late pongs cannot extend a deadline or revive an old socket.

Room creation over HTTP precedes socket admission. A never-joined room has a 30-second
creation-based grace against the room sweeper, so cleanup cannot remove it immediately
before its first host joins. Unclaimed rooms still consume the normal room capacity,
remain unlisted, and are reclaimed by the first sweep at or after the grace expires.
Once a human has joined, empty rooms get no new grace. The existing idle retention for
solo/lobby idle retention, creation rate limits and moderation rules are unchanged. An active
multiplayer room is removed immediately when no human players or spectators remain connected;
CPUs cannot keep an abandoned room alive.

Only Co-op and Team War temporarily substitute a Normal CPU for an absent human. Explicit
Leave/socket loss starts a five-second grace; heartbeat expiry has already consumed that grace.
The original membership, seed, seat/team and preferences remain frozen. A return cancels the
substitute before accepting human input. Versus/War never substitute an opponent, and no return
revives an eliminated board. A first actual substitution permanently disqualifies ranked Co-op or Team War.

Same-browser recovery uses one versioned private `neonfall.room-resume.v1` local-storage ticket
containing an opaque room resume credential, round ID and private resume generation, with the
original account session marker for account-owned seats. It contains no account owner ID, public
name, email, cookie or replay. It survives Leave/page teardown but never reconnects by itself.
Strict recovery rejects an unavailable round rather than falling through to a fresh join/watcher.
Automatic retries from replaced browser lifetimes are fenced, while explicit recovery can retry
after a lost acknowledgement. Compare-and-clear storage guards run under one exclusive browser Web Lock,
including account invalidation, so a stale tab cannot erase a newer accepted ticket between its read and
removal. A membership updates its storage lease inside that critical section. Lock acquisition is bounded
to one second of active browser time; unavailable locking/storage reports unsaved recovery without an
unlocked fallback or interruption of gameplay and in-memory reconnect.
These are same-origin bearer credentials, not hardware attestation or cross-device recovery;
keep them out of URLs, public DTOs, diagnostics and logs. Original account verification remains
required. Clearing browser credentials, account invalidation, lobby pruning, room closure and
shard restart can make recovery unavailable.

Lobby communication uses protocol version 12's fixed `lobbyFeedback` preset IDs, not free text.
[Connection](../packages/server/src/net/Connection.ts) rejects extra text, sender, recipient,
identity or timestamp fields. Only the current connected human membership in the current lobby
revision can send, including spectators. The server derives the public sender ID and broadcasts
the preset/revision only within that room; names, private identities and resume tokens are not
part of the feedback event. Sending does not change readiness, configuration or lobby revision.
[Room](../packages/server/src/rooms/Room.ts) enforces one accepted preset per membership every
three seconds, retaining the cooldown through seat changes and replacement sockets. Rejected
requests do not extend it. This is not an identity-wide limit across fresh joins; ordinary
admission, ingress and backpressure limits still apply. No messages are stored or replayed on
join/reconnect. Browsers retain only each current sender's latest accepted preset, at most nine,
for ten seconds from receipt, and clear it when the lobby revision, phase or connection changes.
This adds no score/replay data, persistent transcript, storage resource or background upload.

`TRUST_PROXY=direct` ignores `X-Forwarded-For`. `TRUST_PROXY=azure` trusts only the last hop,
which the Azure front end appends: Container Apps ingress appends the address it saw and documents that only the
rightmost entry is its own. The shard apps set `TRUST_PROXY=azure` explicitly in Bicep. Without an override,
`WEBSITE_INSTANCE_ID` selects Azure mode on App Service; other environments, Container Apps included, default to
direct, where every client would share the ingress address's limits. Never select Azure mode for
a directly exposed Node process or a proxy that does not append the verified client address.
The isolated E2E backend explicitly selects Azure mode for synthetic test IPs; direct-mode
socket tests verify that forged headers do not evade limits.

## Planned Instance Handover

Handover is an opt-in transfer of one complete room-code ownership partition between physical
instances in the same logical shard. It is not automatic failover, active-active replication,
cross-shard movement, or proof of recovery from an operating-system or machine crash. Only one
instance may actively own and admit a partition. The instance ID and disjoint room-code namespace
are stable; each transfer is bound to the configured source and target deployment generations and a
unique handoff ID. The finite inventory allows at most eight instance candidates per logical shard.
A checkpoint covers the full room registry, including private membership and
resume state, real-time rounds, and Tactics rounds.

The internal handover endpoints accept only allowlisted peers and signed management requests.
The HMAC key is derived from `AUTH_SESSION_SECRET` with the separate `neonfall-handover-v1` HKDF
purpose. Signatures bind the exact method, path, timestamp, nonce, and request body; proofs expire
after 60 seconds and nonces are replay-checked. Request size and management traffic are bounded.
Peer descriptors contain no secret. Health state reports readiness and admission status; it is a
rollout gate, not an independent gameplay authority.

Checkpoint manifests and chunks carry an absolute expiry no later than one hour after the registry
is frozen, and the reader validates that expiry and the content hashes before restoring. Cosmos
item expiry is asynchronous. A separate, per-partition ownership control record intentionally has
no TTL so expiration of checkpoint data cannot silently bootstrap another owner; it contains
ownership/phase metadata, not room state or game/private credentials. These item-specific rules do
not mean that every document in the scores container expires, and they do not establish a 24-hour
container TTL.

### Active Owner Restarts

A separate process-lease record per physical instance prevents an overlapping restart from admitting
work alongside the old process. Each boot generates its own internal random process ID. Renewals use
ETag conditions and extend a 30-second local monotonic deadline measured from the request's start,
not its completion. Normal renewals are at most one small metadata write per 10 seconds per running
owner or transferring instance; the maintenance loop runs every 5 seconds. This adds Cosmos request
costs outside the score-store budget but does not periodically persist games or raise score budgets.
Standby/restarting processes may read ownership metadata on that loop. These metadata records have
no Cosmos TTL and are bounded by the configured instance inventory.

On restart, the same configured owner and deployment generation can reclaim only an active ownership
record. It must observe the same process-lease ETag for at least 31 seconds on its own monotonic clock
and then win a conditional replacement. A renewal resets that observation. No machine-to-machine clock
comparison is needed; the algorithm assumes progressing monotonic clocks with a one-second margin.
The recovering process also conditionally replaces the owner record to invalidate stale writes.
Readiness, socket input, each simulation tick, room commands and deadline callbacks check the local
deadline, including before work resumes after an event-loop stall. Expired/conflicting leases retire
the registry and sockets. Late writes cannot reactivate them; a fenced process needs a fresh restart.

Recovery starts with empty rooms and does not restore games from old handover checkpoints. It repairs
service availability after an unplanned restart, not lost in-memory games. A record naming the other
instance and interrupted handover phases remain fenced. Missing/malformed lease data,
including ownership records created by a pre-lease prototype, requires explicit reconciliation; absence
never grants ownership. Local controlled-clock tests cover timing, competing starts and stale responses,
but do not establish live Cosmos behavior or operating-system crash recovery.

Treat checkpoint data as private runtime credentials: it includes room resume tokens and account
session identifiers. Never expose it through public room listings, logs, URLs, browser storage, or
  diagnostics. `/rooms/resume-status` is private/no-store and rate-limited. A `ready` result proves
  the saved room member and resume token; account-owned seats also require the original account
  session. Round recovery requires the exact match ID and resume generation. A `restoring` result
  only directs the client to check the successor; it is not proof of
  membership. Socket admission rechecks the saved player/spectator role, and a caller-supplied role
  cannot grant or change membership. Keep resume tokens in the request body only; never log them.
  Failed or ambiguous ownership/generation evidence remains non-admitting and requires explicit
  resolution; do not assume an automatic rollback or activate a second owner.

The local `npm run e2e:handover` test uses four bound HTTP listeners in one Node process and a
shared `MemoryHandoverStore`. It verifies browser reconnect and state continuity across a planned
transfer, but does not prove process-crash isolation, Cosmos behavior under live concurrency, or
an Azure deployment. Repository configuration alone does not establish that the feature is enabled.

### Permanent A/B Apps and Cold Recovery

Each shard has two permanent apps on its one plan; exactly one runs. Startup role comes from the
ownership record: without one, only app A may create it; a record naming this app reclaims after the
lease wait; a record naming the sibling starts it as a standby handover target. Each boot draws a new
generation, so a restart of the same app with a new build reclaims normally.

`NEONFALL_HANDOVER_RESET=<nonce>` claims the partition whatever the record says, once per distinct
nonce. The deploy sets it only on the cold path (the first deploy of this model, no settled owner, or
`npm run deploy -- --cold`) after stopping the sibling and confirming it is stopped, and removes it
once the owner is ready. A cold deploy accepts downtime and loss of in-progress games; it does not
authorize erasing scores or other Cosmos data. Two ready owners or an unreadable running app stop an
ordinary deploy instead of guessing. Handover never deletes an app: the old one is stopped after the
new site, with every app origin in its CSP, is published and checked, so old pages keep signing in
through the drained app until then.

## Daily Competitions

Daily Ultra and Marathon use shared immutable server descriptors and separate date/objective
partitions. The deadline is fixed EST midnight (05:00 UTC year-round). Authentication and full
payload validation must complete before admission; client clocks, arbitrary seeds, identity
fields, and duration overrides cannot establish eligibility. Bounded verification requires a
completed canonical solo run, recalculates totals, and shares the existing queue/store limits.
Admitted jobs may finish after the deadline; later requests can reconcile a saved result but
cannot create a new admission. A running local game can continue unranked after reset.

Each account's best daily result for each input type remains available through Yesterday, even
outside the public top 200 score rows. Keyboard, Touch, Controller and explicit Unknown permit
at most four rows per account/date/objective. Cosmos create/ETag conditions prevent concurrent
lower same-input results from overwriting higher
ones. Equal scores favor earlier server receipt, then a stable private document-ID tie-breaker.
Public responses omit private IDs and replay fingerprints; own-rank requests use existing
signed account cookies and the expected session marker, with private/no-store responses.
The authenticated page returns zero to four personal entries with distinct required input types;
guests receive an empty personal array. Personal metadata reads and overall rank counts use the
existing shared store budget. Input selects the personal summary locally; All shows the best overall.

Daily-specific TTL ends at the fixed-EST midnight after Yesterday. Enabling container
`defaultTtl: -1` permits per-item expiry without expiring ordinary records, which have no TTL.
The daily ranking index and TTL setting require an explicitly authorized infrastructure rollout;
daily storage fails closed until they exist. API visibility excludes older dates immediately,
even when Cosmos physical expiry lags. No scoreboard reset or scheduled deletion job is used.
Keeping all participants' two-day standings and counting an owner's rank has storage/query cost;
bounded retention and operation limits are not a spending cap.

Identical legal daily input logs from separate accounts are allowed because the seed is shared.
Daily idempotency is account/challenge-scoped across input slots and does not relax ordinary
replay-copy guards. Retrying a saved run with a different input label returns the original row's
rank without adding or relabelling a result.
This reconciliation is not an atomic cross-shard fingerprint lock: simultaneous copies with different
input labels on separate shards can race into separate slots. The four-slot account/board bound
still holds. Clients freeze the input label across retries.
Replay verification cannot establish human-only play or prevent external practice. Gameplay-rule
releases must preserve a published daily rules version or coordinate a new-day transition.

### Winning Replays

New verified daily bests retain an allowlisted input recording, canonical settings and immutable
challenge descriptor. Scores and gzip/base64 recordings share one conditional Cosmos document
write and its original absolute expiry. Same-run retries retain the first saved public replay ID.
Private account IDs and replay hashes remain separate from this random public ID. Original solo
frame identities are normalized to `p1`; input order is preserved through the verified terminal
tick. Raw submission objects, extra nested fields and claimed scores are never published.

`GET /daily/replay?day=YYYY-MM-DD&mode=ultra|marathon&replayId=PUBLIC_ID` is public, including
for guests, but serves only the selected observed #1 recording from Today or Yesterday. It reads
the current leader rather than authorizing against a cached standings page. A changed ID returns
409; missing, unsupported or expired recordings return 404. Visibility is checked after asynchronous
reads/decoding. A concurrent new leader can appear after a coherent read; this is not a globally
linearizable ranking guarantee. Responses are no-store and expose no account identifiers or private
fingerprints. The browser uses trusted shards, omits credentials and aborts revoked or superseded
downloads. Existing scores are not backfilled, removed or re-ranked.

Compressed recordings are capped at 1 MiB; decoded responses at 4 MiB plus 128 KiB. Encoding
reserves 8 KiB of that envelope allowance for public metadata. Decoding and browser stream reads
enforce byte bounds, and complete Cosmos documents are capped at 1,900,000 serialized bytes.
Recordings are excluded from ordinary top-200 query projections and page caches. A replay read
returns at most one leader result and projects its recording only when the requested public ID
matches. Stale-ID lookups return metadata without transferring another recording; a single query
keeps the observed score and recording paired. It uses the shared store/HTTP read budgets and performs no
simulation. Identical in-flight requests coalesce, with at most four distinct replay reads shared
by Daily and ordinary leaderboard services on each shard. Recording retention covers all daily participants' bests, not only 200 accounts, and
expires after Yesterday; additional storage, indexed writes and bandwidth are not a spending cap.
No new resource, index, retention job or permission change is required for this storage format.

Playback uses the existing deterministic engine in a worker, has no owned gameplay seat, and
cannot record or submit scores. Speeds change ticks per clock pulse, not the simulated rules;
all recorded input ticks remain ordered. Pauses in the original attempt are absent from the
recording. Already downloaded recordings can continue Offline, and public data cannot be revoked
after download or expiry. Publishing Today's #1 moves makes its strategy available during the
competition; it does not add human-input proof or change equal-score admission ordering.

### Ordinary Leaderboard Replays

The same viewer and bounded codec support 39 active ordinary boards: Marathon, Sprint, Ultra,
Blitz, Cosmic and Architect across solo, standard Co-op, wide Co-op, Versus, War and Powers, plus
Marathon, Cosmic and Architect Team War.
Every category combines local and online results in the same `mode:scope` database partition and
per-account/input document. There is one best per account and input type across both sources,
under the existing conditional-write rules. Document IDs append the input category; partitions
are unchanged. Four allowlisted categories bound each account to four rows per board. The
board still retains 200 rows total, not 200 accounts, and cutoff trimming can remove input bests.
The required public `source` field describes that saved best: the verified browser-upload path assigns
`local`, and the authoritative room path assigns `online`. Clients cannot choose it. It is stored with
the score and recording, included in the bounded metadata projection, and validated on public reads.
Ordinary stored and public rows require explicit source and input metadata; the store also requires player
counts, without legacy defaults or backfills. Unattributed input can be `unknown`, but source cannot.
Input labels retain the existing dominant-gameplay-action attribution, including shared-team
aggregation. They are not hardware attestation: browser uploads report the category and hosted
rooms aggregate client-reported action sources. Replay verification proves legal gameplay, not
that a physical keyboard, touchscreen or controller was used.
Source does not participate in partition keys, ranks or replay fingerprints, and a weaker result cannot relabel it.
Source and Input filters narrow the existing downloaded top 200, retaining its overall ranks. They do
not issue new database queries or retain separate per-source bests. Every retained input-specific
row belonging to the account is highlighted. Saved-run retry receipts locate the matching private
fingerprint, not merely the first row for the account; replay hashes remain input-independent.
Daily uses the same four-input bound with its own date/objective partitions and expiry.
This key change has no legacy fallback, migration or dual writes. Rollout requires a separately
authorized clean score reset: preview selected targets/counts, quiesce all writers, obtain fresh
confirmation, take a private recoverable backup, and reset only approved score documents.
The existing reset script targets ordinary boards only; Daily needs separately reviewed bounded
targeting because it retains personal rows beyond 200. Preserve Daily challenge descriptors/seeds,
accounts, browser-local records, resources and infrastructure. Upgrade all writers before the
browser. No reset or deployment is performed by implementing this feature. Daily may retain up to
four recordings per account, increasing storage and personal-rank query costs without raising budgets.
All ranked multiplayer is human-only. Local scoring belongs to P1 or
P1's Team War well; hosted scoring belongs to the original account host's player/team, never
the winner or a later host. A spectator has no competitive scoring board. New complete verified recordings are saved with
each retained best-score row under its existing create/ETag condition. Eligible hosted play
captures the authoritative input log before round disposal; the frozen original account host
remains the owner. The recorder stops and discards its log after either the existing tick cap or
120,000 input frames, without stopping gameplay. Guest-host, bot-assisted and other unranked
matches do not start a leaderboard recorder.
An initially eligible Co-op or Team War round discards its recorder when a temporary CPU takes control,
and final score delivery checks the frozen assistance flag even if that human returned.

`GET /leaderboard/replay?mode=MODE&scope=SCOPE&replayId=PUBLIC_ID` is public and accepts exactly
those three fields. Like Daily, it reads one observed current leader with conditional payload
projection and never uses cached standings as authorization. It returns 409 when the requested
ID no longer names that leader, including a replacement with no recording; an empty board or
a matching ID with unavailable/unsupported recording data returns 404. List responses expose a random
replay ID only for #1; replay bodies remain outside list queries and caches. Both endpoints use
the shared HTTP/store/read-concurrency and compression/stream/document limits described above.

Version 3 contains canonical factory options, the actual seed, co-op width, competitive category, seat/team order,
per-seat rotation/soft-drop preferences and every pilot's ordered gameplay inputs. It excludes
original room IDs, participant names, private account/device identifiers, session credentials
and replay hashes. The viewer uses canonical player labels and the already-public score-owner
name. Competitive replays show every board, even when the ranked result stopped early or
did not win. Live room configurations still mask their seeds and never broadcast recordings.
Only the current version-3 ordinary format is accepted. Retired mixed-width `*:coop` and
transport-specific `*:onlineVersus` partitions are not exposed by the app or its standings/replay
endpoints. Co-op scores use `coopStandard` or `coopWide`; all Versus scores use `versus`.
There are no old-scope aliases, merged legacy reads or dual writes. Removing compatibility does not
reclassify, delete or move existing rows. HTTP clients cannot select a category or scoring seat for local uploads. Team War objectives other than Marathon, Cosmic or Architect
are rejected at both read and write boundaries. Upgrade all verifiers before new clients.

Cosmic hazards are reconstructed from its fixed mode rules, seed, canonical board order and inputs;
clients cannot supply hazard seeds, timing, warnings or board edits. Each well has a separate seeded
stream, preserving the existing piece deal. Only current warning coordinates/ticks are public in live
snapshots, never private RNG state or future schedules. Protocol 12 prevents older clients joining
Cosmic rooms; HTTP verifiers must also be upgraded before publishing the browser. The additive Cosmic
mode uses the current version-3 recording envelope with the other modes' immediate-clear timing.
Later incompatible Cosmic rule changes need explicit replay compatibility handling. No new index,
TTL setting, database resource or score migration/reset is required; extra partitions and permanent
recordings can still increase storage and bandwidth costs.

Architect is a regular score-based mode in all seven ordinary categories. Its objective bags are
reconstructed from the match seed on a separate random stream; independent wells receive the same order
without consuming piece, garbage or power randomness. A shared well has one objective state, and a
qualifying placement credits its reward once to the board and completing pilot. Score-account ownership
remains P1/original-host based, not the pilot who completed the latest blueprint. The verifier reconstructs
all objective progress and rewards from canonical inputs rather than trusting client blueprint totals.
Purge extras and incoming effects do not independently grant objective progress; normal CPU/substitute
play remains unranked. Public snapshots expose current/next objectives and display progress, not the private
future queue or random stream. Public v3 recordings add Architect using the established immediate-clear rules;
future incompatible Architect tuning requires explicit replay compatibility handling.
Protocol 12 gates the newly supported room mode. Upgrade all score-writing verifiers before publishing
Architect-capable clients. Its seven new ordinary partitions need no score reset, migration, index or TTL
change; preserving existing budgets does not make added recording traffic or storage free.

Ordinary recordings have no daily TTL and remain with their best row until replacement or
top-200 trimming. A metadata-only improvement removes any obsolete recording atomically;
same-run retries retain the original stored ID. Existing scores cannot be backfilled. Partial
solo, missing, oversized or unsupported recordings remain eligible for scores without playback.
Ordinary ranking order, same-version fingerprint normalization and score-verification budgets are unchanged.
Replay-rule incompatibilities require a new format version, not a build-ID validity check.

All new games resolve line clears immediately. Ordinary uploads require `SCORE_RULES_VERSION` 2;
Daily uploads require `DAILY_RULES_VERSION` 2. Missing, older, future or malformed `rulesVersion`
markers are rejected before receipt lookup or verification, and fingerprints include the rules version.
Ordinary public replay version 3, Daily public replay version 2 and room protocol 12 gate the supported rules;
old recordings are unavailable rather than interpreted under new rules. Daily descriptors and seeds
are immutable: an old-version descriptor fails explicitly, never gets overwritten or recreated.
Activating the new Daily rules at a fresh fixed-EST date is a separate rollout operation with all old
writers stopped before descriptor creation. Code changes do not delete scores or authorize a reset.

Active recordings can approach 25 x 200 x 1 MiB of compressed data, plus base64, metadata and index
overhead. Retained retired documents add storage; bounded conditional trimming may leave transient overflow. These and download/write
costs are not a spending cap. There is no per-run historical replay archive or new local replay
library. Downloaded public seeds and inputs cannot be revoked. No new container, index, TTL
setting, infrastructure deployment or score reset is needed for this format.

## Ranked Run Integrity

Replay verification proves that an input log is legal, not that a person produced it or that it
was played when claimed. Two further server checks bound what such logs can rank.

**Pace caps.** [pace.ts](../packages/core/src/net/pace.ts) allows each player at most 50
hard-drop ticks in any 5-second window, 180 in any 30 seconds and 1,350 in any 5 minutes: roughly
elite human rates at each duration plus about 10%, from a 10-per-second burst ceiling to 6 and 4.5
per second sustained. Only ticks containing a hard drop count, so held movement, soft drop,
rotation and hold cannot trip them. Local and Daily uploads fail with `SCORE_REPLAY_IMPLAUSIBLE`
before simulation. Hosted rounds check every seat's authoritative recording, or each board's
placed pieces when no recording exists, and report the same code to the score owner without saving.

**Run tickets.** A signed-in Online browser starting a ranked local run (solo, all-human local
multiplayer or Daily) first calls `POST /account/run-tickets`. The endpoint requires the account
session and an allowed origin, shares the per-IP read limit, issues 30 tickets per account with one
restored every 2 seconds, and returns 409 for a Daily challenge that is not open.
[RunTickets](../packages/server/src/scores/RunTickets.ts) signs claims with HMAC-SHA256 under a key
derived by HKDF from `AUTH_SESSION_SECRET`, so every shard can verify a ticket and none can pass as a
session. Claims are readable by the page: they bind a keyed digest of the account rather than its
private owner ID, the match options, issue and expiry times, a random ID and, for ordinary runs, the
server-chosen seed the browser must play. Daily keeps its descriptor seed.

An upload that presents a ticket must match its account, options and seed (`SCORE_TICKET_INVALID`).
Each shard admits one ticket only for retries of the same replay; this is not a cross-shard lock.
A shard remembers at most 20,000 unexpired claims and forgets the oldest first beyond that, so a
flood of uploads within one ticket lifetime can let an older ticket be claimed again.
The upload must arrive no sooner than the replay's played time after issue, less 2% and 2 seconds of
clock tolerance, and no later than its expiry or its played time plus 10 minutes (Sprint, Ultra and
Blitz) or 20 minutes (other modes) for countdowns, pauses and retries (`SCORE_TICKET_TIMING`).
Saved-result reconciliation precedes the expiry check, so lost acknowledgements still resolve.
Tickets are in-memory bearer data for the browser that received them; keep them out of URLs, logs,
storage and public DTOs.

Tickets are optional until a later release sets `required: true` in
[main.ts](../packages/server/src/main.ts), after the ticket-aware browser is live; until then a
ticketless upload still chooses its own seed. Required tickets reject ticketless uploads with
`SCORE_TICKET_REQUIRED` and prevent re-uploading another player's published seed and inputs. No
storage, index, TTL or protocol change is involved. Human-speed bots, assisted play, collusion,
client-reported input categories and copying Today's published Daily replay remain possible.

Every rejection by these checks is logged as `scoreIntegrityRejection` with the check, its detail
(the exceeded pace window, or the ticket failure: missing, unreadable, mismatch, reclaimed, expired
or timing) and the account pseudonym; no ticket or owner ID is written.

**Deleting an account.** A signed-in player can delete their account from Settings.
`POST /account/delete` takes no body: the owner comes only from the
verified session, behind the allowed-origin check, the shared per-IP write limit and a per-account
limit of two sweeps per 30 seconds, and it is refused (409) while the account is registered in an
open or running tournament. It deletes the account's known row IDs on every board, which
also removes their stored replays, then its tournament rating and last its gamer tag records, and
clears the session cookie; it never touches Daily descriptors or handover records. Sessions compare
their tag and account incarnation with the account registry (cached 30 seconds per shard, failing
open during a registry outage), so the deleted account's other sessions stop working within that
window and stay refused if the account is created again, even with the same tag.
Copies that other players already downloaded cannot be recalled.

## Browser Policy

[The SWA configuration](../packages/web/public/staticwebapp.config.json) enforces an explicit
CSP: same-origin scripts and workers, no inline scripts/eval/plugins/framing/form submission,
and exact backend HTTP/WebSocket origins. Inline styles remain allowed for React and the
existing visual components. Local assets, image/blob URLs, and audio remain supported.
`nosniff`, frame denial, a referrer policy, and restrictions on unused permissions accompany CSP.
`Cross-Origin-Resource-Policy: same-origin` stops other sites embedding the music, effects, icons or
bundle through `<audio>`/`<img>`/`<script>` tags; navigations, including the Google callback, are unaffected.
It does not stop direct downloads or server-side copying.

[web-security.mjs](../scripts/web-security.mjs) writes backend origins into the built artifact.
Deployment uses resolved production shard URLs; `npm run fast` uses its configured local
backend and applies the policy to preview responses. The tracked policy never includes local
origins or development nonces. Ordinary Vite development does not enforce the production CSP;
its injected development scripts are not representative of the release artifact.

Do not weaken `script-src` to accommodate development tooling. Google returns to the site's static
`/auth/google/callback.html`, whose external same-origin script only relays the query to its same-origin
`window.opener`; keep that popup `window.opener` flow intact, with no inline script and a no-referrer meta
policy on that page. Do not add a blanket opener-isolation
header or disable gamepad/clipboard permissions. Do not apply immutable caching to HTML,
service workers, or the shard map. Deployment header checks remain necessary because the SWA
emulator is not an exact substitute for the Azure edge.

### Test Control Isolation

Deterministic rendering tests use an explicitly enabled, loopback-only Vite development
server in `e2e` mode with an isolated runner ID. Only that server accepts the
`testClock=manual` query to install the browser coordinator and worker clock commands.
Normal development and all builds replace the control flag with `false`; building mode
`e2e` is rejected. The normal build also rejects emitted JavaScript containing the
coordinator or clock-command identifiers, including worker assets. Compiled CSP gameplay
tests deliberately supply the query and require controls to be absent while ticks advance.

The test adapter advances the real simulation through the existing host clock. It cannot
assign board cells, scores or account state. Input checks still use actual keyboard or
pointer handling, and render acknowledgements still require separate pixel assertions.
Its bounded diagnostics contain local session/tick/frame/input metadata, not credentials,
private account identities or uploaded replays. Test clock commands are not accepted by
server sockets or score endpoints. The existing read-only `?e2e=1` snapshot observer is
separate from these controls and remains necessary for compiled acceptance tests.

This is not an anti-cheat boundary: players control their browsers. Server-owned room
simulation, authentication and canonical replay verification remain authoritative. Test
controls must never be added to release artifacts to make a failing test pass.

## Dependencies and Publishing

`npm ci` installs the exact lockfile. Vitest is on the patched 4.1 release line. The SWA CLI
is pinned exactly; its `adm-zip` and `devcert`/`tmp` dependencies have narrow patched overrides.
Its unused `selfsigned` dependency is overridden to 5.5.0, which removes `node-forge` and
GHSA-86w9-cpqp-85rv from this toolchain. This is not a general API-compatible upgrade:
selfsigned 5 uses an asynchronous API, while the pinned CLI's certificate code uses `pem`
and never imports selfsigned. The installed-tool checks in [release.test.mjs](../scripts/release.test.mjs)
pin that assumption and reject a returning Forge dependency. Reassess these overrides when
upgrading the CLI and run compiled-security acceptance. Do not use `npm audit fix --force`.

[publisher.mjs](../scripts/publisher.mjs) pins the official Microsoft StaticSitesClient build,
immutable download URLs, and each supported platform's SHA-256. It verifies cached/downloaded
bytes and rehashes immediately before execution, with no moving-tag or registry fallback.
The uploader is cached under `~/.neonfall-tools`, not committed. Changing the pin requires
reviewing the official Microsoft release metadata and hashes; a failed checksum is not a
reason to bypass verification. The pinned binary currently supports x64 Windows/Linux/macOS.

The release script validates the installed CLI against its exact manifest/lockfile version,
then calls the verified official uploader directly using its documented CLI invocation
environment. The deployment token is supplied only in that child environment, never in
arguments. Unrelated account/Azure settings and verbose/debug overrides are not inherited.
No deployment binary runs in unit tests, and downloading it for checksum validation is not a
deployment. Clean-tree, verification-receipt, server-first, and live-version gates still apply.

## Verification

- `npm run check`: day-to-day typecheck, lint, unit tests, and a small startup/gameplay/rematch
  browser suite. Add targeted E2E for the changed behavior. This quick profile never creates
  a release-verification receipt; failed quick checks invalidate any previous receipt.
- `npm run e2e:smoke`: the browser smoke subset alone.
- `npm run e2e:handover`: isolated four-listener room-transfer browser integration. All listeners run in one Node process and share a memory store; it does not prove crash isolation, live Cosmos concurrency, or Azure deployment.
- `npm run audit:runtime`: every deploy mode runs this production-dependency audit before Azure access,
  including when reusing a verification receipt. Moderate or higher production advisories and audit failures
  block deployment; development-only advisories do not. It uses `npm audit --omit=dev --audit-level=moderate`.
- `npm run audit:security`: the separate full dependency audit for manual review, failing at moderate or above.
  Known development-tool findings can remain here without blocking deployment. npm's dependency classification
  is not bundle-reachability analysis: code emitted by a development build tool into a browser/service-worker
  bundle is not automatically added to the production audit.
- `npm run e2e:security`: compiled SPA under the pinned SWA emulator with isolated ports,
  a test-only backend, real CSP enforcement, gameplay pixels, popup/Offline checks, and PWA
  caching. This suite intentionally permits service workers; ordinary E2E keeps them blocked.
- `npm run verify`: typecheck, lint, unit tests, ordinary E2E, handover E2E, then the security E2E suite.
  Unfiltered E2E uses up to four independent desktop server pairs with per-pair browser
  workers scaled from available cores. Backend-dependent cases stay single-worker per pair.
  After the desktop shards pass, the two native countdown-audio cases run in their own
  single-worker `desktop-audio` stage; touch shards follow only after it succeeds.
  Every case is selected exactly once, with the same order enforced by project dependencies
  in single-invocation runs. Each pair
  has isolated ports, artifacts, and a temporary optimizer cache. Use `NEONFALL_E2E_SHARDS=1`
  for the original single-run mode. Filtered E2E commands retain normal Playwright behavior.
  Failed security acceptance cannot produce a reusable verification receipt. Run this full
  gate once for broad integration/release readiness, not after each edit. For an authorized
  release, commit after quick/targeted checks and let deployment verify the final clean commit.

Native audio timing remains a real-device acceptance check, not a deterministic clock test.
Its isolated stage reduces competing test load without relaxing frequency, synchronization,
cancellation or production warmup bounds. The test-only diagnostic log records native
context clocks/states and page visibility, not credentials or account identities; no new
runtime control is exposed by this scheduling change.

Measured locally on 2026-09-14, `npm run check` took 52 seconds and the complete parallel
verification gate took 13 minutes 12 seconds. These are observations, not timeout targets or
performance guarantees. Full-suite parallelization alone is a modest improvement; the quick
profile is what removes the full-suite wait from ordinary editing.

The dependency workflow audits lockfile installs without lifecycle scripts, with read-only
permissions and commit-pinned Actions. Automatic dependency-update PRs are disabled; upgrades
require explicit review and testing. Scheduled production and development dependency audits
remain enabled. The workflow does not deploy, change cloud permissions, or access production
credentials.