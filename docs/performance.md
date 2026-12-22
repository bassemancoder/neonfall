# Performance Measurements

## Server Diagnostics

`NEONFALL_PERF=1` enables aggregate JSON reports every 10 seconds. It is off by default.
No endpoint, cloud sink, infrastructure setting, or gameplay rule is changed. Configure it
only for a locally launched server or a separately authorized deployment.

Reports contain active room, connected human/spectator and CPU-difficulty counts; tick
duration; timer gaps and discarded catch-up time; event-loop delay; verification queue
depth, waiting and execution duration; store operation duration, errors and throttling;
and process memory, CPU usage and GC duration. No names, room codes, account IDs, resume
tokens or replay data are included. Closing the server stops the report timer, event-loop
histogram and GC observer.

Duration collectors retain the latest 1,024 observations each. Counts, totals and maxima
are cumulative since collector creation; percentiles describe that bounded recent sample,
not every historical observation. The Node event-loop histogram uses 20ms resolution and
is cumulative. Store counts represent logical operations, not Cosmos requests or RU costs:
a conditional write may perform several reads/replacements and up to 20 conditional deletes.
The serial verification queue still has depth four, and production operation budgets are unchanged.

## Local Workloads

Run from the desired worktree:

```powershell
npm run bench:capacity
npm run bench:capacity -- --scenario=humans-8 --duration=5000
npm run bench:capacity -- --scenario=verification --duration=5000 --long
npm run bench:capacity -- --scenario=replay
```

The command accepts only named scenarios and a 100-30,000ms observation period per scenario.
There is no configurable remote endpoint. It does not connect to a database, authenticate,
upload a score, create a cloud resource, or change operational limits.

| Scenario | Workload |
| --- | --- |
| `humans-1`, `humans-4`, `humans-8` | Two synthetic human pilots per room, normal inputs and 20Hz broadcasts. |
| `hard-versus` | Four rooms, each with one human, three Hard CPUs and one viewer. |
| `ace-wide` | Two wide co-op rooms, each with one human, three Ace CPUs and one viewer. |
| `ace-team` | Two four-Ace Team War rooms, each with a spectator host and one viewer. |
| `verification` | Four human rooms sharing the event loop with four queued legal replay verifications. |
| `reconnect` | Eight human rooms with two viewers each; every client reconnects halfway through. |
| `slow-readers` | Two four-human rooms with two simulated non-draining viewers each. |

The harness runs the real `Connection`, `Room`, `MatchHost`, bot and socket-sender paths
in one process. Clients consume messages synchronously; slow clients simulate accumulating
unsent byte counts so the real sender's 256KiB backpressure guard can terminate them.
It does not model TCP/TLS, OS buffers, connection-upgrade quotas, network latency, browser
rendering or mobile hardware. Dispatch latency means server input dispatch to a subsequent
snapshot, not measured end-to-end input acknowledgement. Use SocketServer tests and isolated
browser tests for actual transport and input acceptance.

Room setup is included in aggregate measurements. Match ticks and active-room counts help
identify early completion or insufficient simulation progress. Pending verification jobs
are awaited before cleanup and remain subject to the ordinary two-second execution budget;
queue wait and fixture generation can extend total command duration. Every room clock,
connection, driver and collector is disposed before the scenario returns.

A fixed-deal Hard CPU generates a legal Ultra replay before measurement. `--long` instead
generates Marathon inputs up to its accepted tick cap, stopping earlier on top-out. Output
reports the actual replay tick/frame counts; do not equate the configured cap with work
actually executed. Fixture generation yields periodically and is excluded from timing.
The replay microbenchmark warms both paths, alternates execution order, and checks exact
final-state equality while comparing snapshot-producing `advance()` with headless `step()`.

## Real Network Benchmark

`npm run bench:network` runs a separate, bounded HTTPS/WebSocket client against one explicit
instance. Unlike `bench:capacity`, it exercises real HTTP creation, socket admission, heartbeat,
input, snapshot and rematch paths. It does not deploy or start a server. It makes **no requests
without `--run`**, including no Azure calls when a metrics resource is supplied in a dry run.

```powershell
npm run bench:network -- --help
# No traffic: replace the target with the selected shard's current active A/B app.
npm run bench:network -- --target=https://s1-a.neonfall.example.com --origin=https://neonfall.example.com --shard=1 --rooms=4 --duration=300
# Local execution against an independently started, isolated test server, not the reserved fast ports.
npm run bench:network -- --target=http://127.0.0.1:55321 --origin=http://127.0.0.1:55322 --rooms=1 --duration=30 --run
```

For an **explicitly authorized remote test only**, append `--run` and
`--confirm-target=https://s1-a.neonfall.example.com` to the matching dry-run command. This acknowledges
the exact target, not permission to change limits, provision resources or test another shard.
Remote targets must be the selected `sN-a`/`sN-b` HTTPS origin under the host of the
required `--origin` site. The tool neither discovers nor fails over to another app.
Use a quiet approved window: it refuses a nonempty shard, unreadable/incompatible health,
unconfirmed remote ownership, and a running tournament or one scheduled within the entire
requested run plus 20 minutes. The sibling A/B app is the stopped standby of the same shard, not isolated staging.
Guest play avoids score/profile submissions, but logs, egress and normal background Cosmos work
still have costs. Keep production limits and logging quotas unchanged.

The tool deliberately permits only **1-6 rooms, two guest players each**, Marathon
`--mode=war` (default, no powers) or `--mode=versus`, and **10-900 seconds including setup**.
Room creation is sequential, with one second between rooms; rounds rematch after a one-second
results gap, at most 100 rounds per room. Existing Hard planners run in the client process using
only decoded public snapshots at their 20Hz delivery cadence, not in server CPU seats. This cadence
can be slower than an in-process Hard bot and is not hardware-human attestation. Rooms are private,
unranked and use no account cookies, run tickets, Daily or score endpoints. Printed
`networkBenchmarkRoom` codes allow an optional browser spectator; protect these active room access
codes when sharing logs. Resume tokens, device/account IDs, names, seeds and replay bodies are not
printed. A spectator consumes a socket and increases outgoing traffic; record that extra load.

Start with 1, then 2, then 4 rooms in separate 3-5 minute runs and compare only active periods.
The maximum six rooms use twelve sockets, below the default 16-per-IP limit with space for a browser.
The global default is 256 sockets, not a tested capacity. Larger workloads, more player counts,
server CPU scenarios, distributed generators, reconnect bursts and deliberate slow readers are
not implemented by this command; they need separately reviewed bounds and authorization.

The runner polls health every five seconds and the public tournament catalog every 30 seconds.
It stops on errors, unexpected disconnects, instance/build changes, unexpected room-count changes,
client send backpressure, three seconds without server messages, two seconds without gameplay
snapshots, or three consecutive five-second windows below 58 simulation ticks/second. There are
no retry or reconnect storms. These are conservative tripwires, not established gameplay SLOs.
Client overload or network problems can trigger them too. Ctrl+C/SIGTERM cancels work and drains
owned sockets. Normal cleanup sends Leave before closing every socket. Cleanup can add two seconds
plus a five-second health check; the result distinguishes graceful closes from a verified return
to zero rooms. An uncertain/lost creation response may leave an unclaimed room until its normal
30-second grace and sweep; the tool reports cleanup unconfirmed, never deletes unrelated rooms or
restarts the shard. Process kill, machine failure and unreachable servers cannot guarantee cleanup.

JSON lines report start/progress/result, effective tick rate, snapshot gaps, observed server-measured
ping, placements/clears, round counts, active seconds, application-payload bytes, client planning time,
generator process CPU (100% = one core), RSS and generator event-loop delay. Snapshot/health timing
is **not** input acknowledgement or input-to-pixel latency. Use a real browser for visual response.
Successful completion requires each client to have placed a piece and confirmed room cleanup;
it is not a capacity certification. Check active time and line clears rather than interpreting a
finished or idle room as sustained gameplay. Timing samples retain only the last 1,024 values;
counts/totals/maxima and the generator event-loop histogram are cumulative for the run.

### Azure CPU and Memory

`--azure-plan=<full container app resource ID>` (the flag kept its name from the App Service plan it once read)
optionally reads existing Azure Monitor
**CpuPercentage** and **MemoryPercentage** of that app's own allocation, with Average/Maximum at **PT1M** resolution, using
the current `az login` identity. The resource must be the `neonfall-sN-<slot>` container app behind the selected remote
target. It reads a two-minute baseline before load, then the result's timestamp window after cleanup;
there is no app-setting write, restart, new telemetry agent, resource or increased logging quota. Minutes with no
replica have no values, which stay unknown rather than zero.
Missing CLI/login/monitoring read access fails before load. A failed post-load read is reported and
does not repeat the workload. These metrics describe the **whole shared A/B plan**, not a single
Node process. They are distinct from the generator's CPU usage and are not realtime stop signals.

Azure samples may be delayed or partial. Null/missing values remain unknown, never zero. Recover
them later with a read-only query over the exact UTC `startedAt`/`endedAt` result timestamps:

```powershell
az monitor metrics list --resource <plan-resource-id> --metric CpuPercentage MemoryPercentage --interval PT1M --aggregation Average Maximum --start-time <startedAt> --end-time <endedAt> --output json --only-show-errors
```

Local tests use a real HTTP router, SocketServer, MatchHost and in-memory store on ephemeral
loopback listeners, with a test-only tournament catalog. They cover actual placements/clears,
rematch, heartbeat, rejection/cancellation/disconnect cleanup, no client account/score traffic,
dry-run and argument guards. Azure parsing/commands are tested offline, not against Azure Monitor.
Run `npm test -- packages/server/src/benchmark` and the server typecheck/lint after changes.

## Retained Azure Worker Pool

Implemented and provisioned with explicit approval on 2026-10-03. The user requested that the
resources **not be deleted** after testing. VMs are deallocated after a run; disks, public IPs,
storage and networking remain. The screening ramp is 12, 16, 20 and 24 two-player games,
two measured minutes per stage, stopping at the first unhealthy stage. If 24 passes, report
the limit as not reached. Further runs still require approval.

[scripts/loadtest.mjs](../scripts/loadtest.mjs) prints a plan without Azure writes by default.
`--provision-and-run` creates a new isolated pool; `--resume-and-run <private-state.json>`
reuses only the exact retained group after checking its run/purpose tags and archives its
previous manifest. Neither execution mode is permission to run itself. The separate template
is [infra/loadtest.bicep](../infra/loadtest.bicep), with `loadTest` settings in
[infra/deploy.json](../infra/deploy.json). These additions alter a future release's infrastructure
fingerprint, but this workflow never invokes the production deployment stack.

### Resources and Isolation

- A new, uniquely named `neonfall-loadtest-<run-id>` resource group in Canada Central, separate
	from `neonfall-rg` and the production deployment stack. Never invoke the production deploy
	script or add these workers to its stack. Keep template settings in the shared infrastructure
	configuration, with the separate load-test provisioning/deallocation workflow.
- Four regular-pay-as-you-go `Standard_D2as_v5` Linux VMs: two vCPUs and 8 GiB RAM each,
	using a pinned, tested Ubuntu LTS image and Node 24. No Spot eviction or burst-credit
	throttling. One of these VMs also hosts the small coordinator; no fifth VM is planned.
- One 32-GiB E4 Standard SSD LRS OS disk and one Standard IPv4 address per VM, four NICs,
	one private subnet/VNet and an NSG. Each VM's own NIC public IP provides explicit outbound
	connectivity; no shared NAT gateway or load balancer. Verify four distinct actual outbound
	IPs before any game creation, not merely four allocated addresses.
- No public inbound SSH, controller or worker ports. Use Azure VM Run Command for bootstrap
	and teardown; coordination is authenticated and restricted to the private worker network.
	Run Command is not the live stop channel: it has output and cancellation limitations.
- One temporary private Standard LRS storage account/container for allowlisted, checksum-verified
	benchmark artifacts and bounded results. No public blobs, production secrets, repository
	`.env` files or production credentials. Use short-lived, narrowly scoped transfer credentials
	kept out of logs and command output; do not grant workers production Azure permissions.
- Production shard 0, its A/B container apps, socket limits, logging quotas, Cosmos and account
	configuration remain unchanged. This isolates the generators, not the production target:
	higher game load can still affect shard 0 and its shared sign-in service.

The pool needs eight regional and DASv5-family vCPUs and four Standard IPv4 addresses. Check the
SKU and quotas before an approved deployment, without raising them; a check is not a capacity
reservation or proof of permission to create resources.

### Cost Estimate

Public USD consumption prices read from the [Azure Retail Prices API](https://prices.azure.com/api/retail/prices)
on 2026-10-03, Canada Central, excluding Windows, Spot, reservations and discounts:

| Resource | Quantity | Unit price | Approximate pool cost/hour |
| --- | --- | --- | --- |
| D2as v5 Linux compute | 4 | US$0.096/hour | US$0.384 |
| Standard static public IPv4 | 4 | US$0.005/hour | US$0.020 |
| E4 LRS Standard SSD | 4 | US$2.64/month | US$0.0145 using 730 hours/month |
| Fixed-resource subtotal | | | **US$0.4185/hour** |

Disk operations (E4 LRS: US$0.002 per 10,000), any applicable mount/storage/transfer meters,
temporary artifact storage and taxes are additional. No new NAT gateway, load balancer,
container registry or Log Analytics workspace is planned. Do not assume subscription credits
or a free bandwidth allowance remain available. The published Microsoft-network Internet
egress meter is US$0.087/GB after its first 100-GB tier; that is a conservative contingency,
not an assertion that same-region traffic will be billed as Internet egress. Actual routing,
zone and account meters determine charges.

The six-game sample received about 0.40 GB in three minutes. Scaling only that payload volume
to the four proposed two-minute stages gives about 3.20 GB, before setup, TLS, artifacts and
results. This is a bandwidth estimate, not a linear CPU/capacity projection. Allow **US$1-2
for a one-hour active resource window**; the user approved the proposed **US$5 spending allowance**.
Neither the estimate nor an Azure budget alert is a technical spending cap. Compute continues
until deallocated/deleted; disks and static IPs can continue billing afterward until deleted.
Retaining four IPs and four E4 disks is approximately US$0.0345/hour, US$0.83/day or US$25/month
at the quoted rates, plus storage/operations and taxes, even with every VM deallocated. Do not
delete them automatically to enforce the earlier one-hour estimate: retention is now explicit.

### Coordination

Distribute each stage evenly: 3, 4, 5 and 6 games per worker respectively, at most 12 player
sockets per outbound IP, preserving the server's 16-per-IP and 256-total limits. Begin each
120-second measurement only after all requested games are playing. `Coordination` and
`distributed.ts` use a shared run ID, authenticated private worker roster, exact owned-room
inventory, serialized creation permits and acknowledged barriers instead of disabling the
single-process inventory guard or treating unrelated rooms as test load.
Retain canonical guest inputs, bounded rematches, credential redaction and no account/score writes.

Use an independent coordinator/worker lease with a fail-closed watchdog: lost coordination,
any worker failure, unexpected room/player ownership, target health/build/generation change,
an approaching tournament, sustained delivery/simulation degradation or generator saturation
stops the entire pool. Existing delivery/tick tripwires apply; advancing requires p95 snapshot
gaps at most 150 ms, generator CPU at most 80% of one core, and available Azure CPU/memory
readings below 85%. Minute metrics are not fast stop signals; missing values are unknown, not
healthy zeroes. Stage-indexed worker results cannot overwrite another stage's report.
Check the tournament guard against the entire bounded job plus 20 minutes, not just one stage.
Allow at most 30 minutes for the running job, including setup and measurements. Retained
resources outlive that watchdog. Near-shard workers measure server/transport capacity,
not worldwide player latency; keep an optional real browser canary as separately counted load.

After success, failure or cancellation, stop all inputs, leave/close every owned membership,
verify shard recovery, retrieve bounded results and **deallocate every worker VM without deleting
any resources**. Confirm deallocated state and retain the group, VMs, disks, IPs and storage.
A watchdog can stop the test but cannot guarantee Azure deallocation during a control-plane
outage: report incomplete cleanup and remaining billable compute explicitly. No unbounded retries
or automatic larger ramp. A setup retry must reuse the same tagged pool, not create another one.

### First Distributed Run

The run's retained group (Canada Central) held four D2as v5 VMs, four E4 disks, four Standard IPs,
four NICs, VNet/NSG and a storage account, independently verified present afterward with every VM
`VM deallocated`. The owner has since approved deleting that group. The private local state and
downloaded worker results are in the operator's `*-loadtest-zQySER` temporary directory; results were
also exported to private blob storage. Do not commit bootstrap credentials or private artifacts.

On 2026-10-03, shard 0 `s0-b`, build `3e5b499`, passed **12 games / 24 players** for 120 measured
seconds, 09:54:36.036-09:56:36.036 UTC: 2,039 placements, 1,258 lines, 573.85 MB received payload,
minimum client-average simulation rate 59.84 ticks/sec, worst client p95 snapshot gap 62.73 ms,
p99 116.49 ms and maximum gap 393.70 ms. Generator CPU was at most 6.64% of one core per worker.

The next stage reached **16 games / 32 players** and one worker hit the existing sustained
simulation-rate guard. Saved results show roughly 51.7-57.9 ticks/sec across available client
averages; the first worker's reason was `Sustained simulation rate below 58 ticks/sec`, and
the other workers cancelled. The stage did not complete two measured minutes; 20 and 24 were
not started. The observed smooth-play boundary is between the tested 12 and 16, not an exact
maximum or proof of a CPU/memory/network root cause.

The initial coordinator mislabeled the cancellation and displayed partial 16-game results under
the passed 12-game summary. The separate operator manifest and worker files preserved the actual
results. Stage-indexed storage and the early-stop label were fixed locally with a regression test;
no new cloud load was run for that fix. Cancelled-stage worker cleanup flags were false because
the stopped coordinator could not confirm the whole pool. Independent health afterward confirmed
zero rooms, ready/accepting state and the same process generation, with no shard restart.

Azure's extended minute window (09:53-10:00 UTC) reported CPU 32/13/15/37/36/33/76/12% and
memory 73/73/73/75/76/75/71/72%. The 76% point is timestamped after the short failed stage;
coarse/lagged telemetry and background activity prevent precise attribution. Do not infer that
the initially returned 13-15% samples capture all of the 12-game workload's CPU cost.

Reference: [explicit outbound connectivity](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access)
and [Run Command restrictions](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command).

## Interpreting Results

### Demand-Driven Snapshot Experiment (2026-10-03, Rejected)

This candidate kept simulation, per-tick events and terminal detection at 60Hz but delayed
snapshot construction until the 20Hz broadcast or an actual room-state read. An internal
host callback carried the tick/events and a cached snapshot reader; the room retained only
the current reader, rejecting stale reads. Bots kept fresh per-tick snapshots, and presence,
ping and substitution changes preserved the previous tick's public view. Browser worker
delivery remained eager. Tests proved 20 constructions over 60 human-only ticks (plus the
opening snapshot), fresh tick-61/62 reads and reconnect catch-up, detached returned cells,
bot/substitute equivalence and exact checkpoint state. Existing finish/event/replay checks passed.

Both A/B variants kept compact transport and the original per-room clocks. The old backend
used six eager Match/Host/Room modules from the archived compact-transport source map; its
bundle was byte-identical to the preceding scheduler experiment's old backend. Both clients
were byte-identical too. Six local 16-game/32-guest trials used the same 120-second workload,
20-second warm-up and 60-second CPU window: old/new unprofiled, new/old profiled, then one
reversed new/old unprofiled pair. The candidate source stayed unchanged throughout.

| Measurement Pair | Eager CPU (% of one core) | Deferred CPU | CPU Change | Mean Tick-Callback Change |
| --- | ---: | ---: | ---: | ---: |
| Unprofiled, first | 14.59 | 14.80 | 1.4% higher | 8.7% lower |
| Unprofiled, reversed | 12.09 | 12.54 | 3.7% higher | 5.1% lower |
| V8 profiled | 17.44 | 16.68 | 4.3% lower | 8.0% lower |

Snapshot construction's weighted V8 samples fell from 174.04ms to 87.65ms in the profiled
pair; these samples are not exact instrumented cost or percentages of process CPU. Room tick
work fell in all three pairs, but neither unprofiled pair demonstrated lower total backend CPU.
The differences are small relative to observed host/profiler variation, not proof of an exact
causal slowdown. Snapshot-gap p95 was modestly lower: 66.08 -> 65.46ms, 65.73 -> 62.84ms and
64.79 -> 60.22ms for the first, reversed and profiled pairs. All six trials sustained at least
59.98 ticks/sec per client with 16 active rooms, zero catch-up clamps/discarded time, about
358MB received traffic and zero rooms after cleanup. No new capacity limit was measured.

**Decision:** archive and remove this candidate rather than retain cross-layer complexity
without a repeatable total-CPU benefit. This rejects the measured implementation for now,
not every possible snapshot optimization or its potential on different hardware. Keep eager
60Hz snapshots and the proven compact transport. Do not present the reduced snapshot count
or callback cost alone as an established whole-server speedup.

Private artifacts: `*-local-profile-L1uuGf` contains the original four trials and
`snapshot-experiment` source/test copies, diff and index fingerprint; `*-local-profile-Z9SSX9`
contains reversed controls. Both sets used source fingerprint
`4111cbd09b6d0fd56d07be8f9641b783d2ea79d9bac2f58d23ac4c52b28582fe`. All eight experimental
paths were restored exactly without changing the index. One independent compact-transport
test correction remains: handover's `withoutPresence` normalizes runtime cell bytes to base64
before comparison with wire snapshots, preserving exact cell equality. The restored match,
host, room, presence, transport and handover unit suites pass 408 tests across seven files.
No E2E, release, production or Azure changes were made; the same local hardware, native/runtime
attribution, randomized-deal and small-sample limitations as the earlier benchmarks apply.

### Shared Scheduler Experiment (2026-10-03, Rejected)

A server-only scheduler replaced each room's 8ms interval with one shared lazy interval,
retaining independent room accumulators, the existing 250ms catch-up clamp and 60Hz simulation.
It stopped its timer when idle, fenced stopped/replaced callbacks during catch-up and integrated
with normal matches, tournament games and handover restoration through the existing clock factory.
Browser worker clocks were unchanged. Fake-clock and real-match comparisons passed, including
staggered starts, a minute of 16-room progression, stop/restart/disposal during a tick, and exact
snapshot/event/finish parity with legacy clocks across six match configurations.

The experiment was benchmarked against the **compact-transport baseline**, not the older
numeric-cell transport. Old-backend artifacts substituted only pre-experiment `main.ts` and
`performance.ts` from HEAD `374ec7d`; both variants kept base64 cells/shared UTF-8 buffers and
used byte-identical client bundles. The same local Windows/Node 24 setup, 16 games/32 guests,
120-second workloads, 20-second warm-up and 60-second CPU windows described below were retained.
The initial old/new unprofiled pair and new/old profiled pair were followed by one reversed
new/old unprofiled pair to check the uncertain result without editing the candidate.

| Backend CPU (% of one core) | Per-room clocks | Shared scheduler | Shared Change |
| --- | ---: | ---: | ---: |
| Unprofiled, first pair | 9.18 | 10.66 | 16.1% higher |
| Unprofiled, reversed pair | 11.08 | 11.60 | 4.7% higher |
| V8 profiled pair | 15.30 | 14.77 | 3.5% lower |

All six trials completed with 16 active rooms, at least 59.98 ticks/sec per client, zero
clamps/discarded time, real placements/clears and zero rooms after cleanup. Received traffic
remained about 358MB per trial. Snapshot-gap p95 stayed around 64ms and p99 around 65-67ms;
there was no consistent latency improvement. Unprofiled mean room-tick work was about 0.080ms
with either scheduler. Fewer JavaScript timer handles did not establish lower process CPU.
Different random deals, host scheduling and profiler overhead prevent interpreting these few
trials as a precise causal slowdown, but they provide no repeatable CPU benefit for this change.

**Decision:** remove the scheduler experiment and retain per-room clocks. Do not reintroduce
it on the basis of timer counts or inclusive profiler stacks alone. The compact transport
optimization remains intact. No snapshot-cadence, gameplay-rule, protocol/release, E2E, Azure
resource or production-setting changes were made for this experiment.

Private artifacts: `*-local-profile-11DRJ9` holds the original four trials and
`*-local-profile-1G8TUW` the reversed controls. Both used source fingerprint
`2948204b0bc270bd1de962c8a29b69c7411bfd2482198c90a38abb85cebc4a1b` with unchanged variant hashes.
The first folder's `scheduler-experiment` archive retains all seven candidate source/test files,
their hashes and the tracked diff; raw profiles, bundles/maps and logs remain alongside it.
After removal, the existing performance/startMatch/transport suites passed 76 tests. Release
and E2E remain deferred; local checks do not certify Azure performance or full integration.

### Binary Wire Format (2026-10-08)

Protocol 36 sends every room message as raw DEFLATE of its JSON in a binary frame. Before choosing
the level, `npm run bench:capacity -- --scenario wire` measured 60 snapshots per case, one every ten
broadcasts from tick 1,800 to 3,570 of a seeded all-Hard-bot Marathon, on Node v24.14.0, Windows,
AMD Ryzen 7 PRO 7840U. Times are microseconds per message, the mean of 40 repeats per sample.

| Case | JSON bytes | Level 1 bytes | Level 6 bytes | JSON encode | + zlib level 1 | + zlib level 6 | fflate inflate | `JSON.parse` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Two-player War | 4,523 | 868 (-81%) | 802 (-82%) | 13.7 | 21.9 | 34.1 | 17.0 | 12.6 |
| Six-player War | 12,976 | 1,719 (-87%) | 1,462 (-89%) | 53.8 | 63.5 | 110.3 | 43.2 | 59.7 |
| Six-player wide Co-op | 7,506 | 1,339 (-82%) | 1,205 (-84%) | 31.8 | 50.1 | 73.5 | 35.1 | 37.9 |

Level 6 saves another 8-15% of bytes for 50-75% more compression time, so the shard uses level 1.
Compression roughly doubles the per-broadcast encoding cost; it runs once per broadcast and protocol
version, shared by every recipient. A four-action input message shrinks only from 121 to 108 bytes,
and fflate took about 60-90us to deflate it in the browser, mostly allocating its 64 KiB match table.
The first fflate inflate measurement was 110-170us per snapshot because fflate allocates and zeroes
128 KiB per block without a supplied output buffer; `decodeWireText` now reuses one 256 KiB buffer.
These desktop timings do not establish B1 shard or phone costs, which are slower.

### Snapshot Deltas (2026-10-08)

Protocol 37 sends each live broadcast as the change from the previous one, with a full snapshot every
20 broadcasts. `npm run bench:capacity -- --scenario delta` replays 400 consecutive broadcasts per case
(fewer when the match ends) from tick 1,800 of a seeded all-Hard-bot game, with events merged by the
server's own `mergeEvents`, on the same machine as above. Bytes are compressed frames; server time is diff plus encode
plus compression, page time is inflate plus parse plus rebuild (cell decoding for full snapshots), each
the mean of 20 repeats in microseconds. Neither side's time includes schema validation.

| Case | Full bytes | With deltas | Full KB/s | With deltas | Server us full / deltas | Page us full / deltas |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Two-player War | 868 | 201 | 17.0 | 3.9 | 31 / 24 | 95 / 16 |
| Six-player War with powers | 1,880 | 467 | 36.7 | 9.1 | 107 / 75 | 408 / 61 |
| Six-player wide Co-op | 1,359 | 380 | 26.5 | 7.4 | 73 / 60 | 184 / 43 |
| Team War | 1,166 | 280 | 22.8 | 5.5 | 68 / 53 | 180 / 39 |
| Cosmic Versus | 1,002 | 239 | 19.6 | 4.7 | 52 / 40 | 158 / 28 |
| Architect Co-op (3, 52 broadcasts) | 1,269 | 313 | 24.8 | 6.1 | 61 / 49 | 120 / 34 |

Deltas cut snapshot bytes 72-77%. A delta whose only change is the tick is just the match ID and two
ticks, because clock fields are derived; the merged events, sent unchanged, are now most of each delta.
Hard bots generate more input events than most humans. Each message also carries roughly 70 bytes of
TCP, TLS and WebSocket framing (a standard figure, not measured), about 1.4 KB/s at 20Hz. Absolute
times varied between runs on this machine; the full-against-delta ratios were stable.

### Compact Transport A/B Benchmark (2026-10-03)

The implemented base64 snapshot cells and shared UTF-8 broadcast Buffer were compared with
the previous numeric-object cells/string sends. Temporary old-backend artifacts substituted
only `Room.ts` and `net/transport.ts` from HEAD `374ec7d`; every other backend source was the
current working tree. Both variants used identical esbuild Node 24 CommonJS bundle settings.
The old generator used the old wire validator and numeric-object decoder; the new generator
used the implemented decoder. No application source was changed during the measurements.
This is a combined transport comparison, not separate attribution of the Buffer optimization.

Each trial had 16 real private two-player War Marathon rooms, 32 guest sockets, client-side
Hard planners in a separate process, and 120 seconds after the all-ready barrier. Backend CPU
was measured for 60 seconds following 20 seconds of warm-up. Order was old/new without V8
sampling, then new/old with 1ms-requested V8 sampling. Windows reserved the initial port range
before the third trial could start; only the two outstanding profile trials ran on new ports.
All four full trials completed successfully, with no repeated controls. The earlier short
six-game harness checks are excluded from the results below.

| Measurement | Old | New | Change |
| --- | ---: | ---: | ---: |
| Backend CPU, unprofiled (% of one core) | 16.02 | 11.08 | 30.8% lower |
| Backend CPU, profiled (% of one core) | 18.45 | 13.97 | 24.3% lower |
| Mean room tick callback, unprofiled (ms) | 0.1238 | 0.0876 | 29.3% lower |
| Mean room tick callback, profiled (ms) | 0.1266 | 0.0851 | 32.8% lower |
| Received application bytes, unprofiled (decimal MB) | 775.49 | 358.43 | 53.8% lower |
| Received application bytes, profiled (decimal MB) | 775.53 | 358.49 | 53.8% lower |
| Worst client snapshot p95, unprofiled (ms) | 63.26 | 64.43 | No improvement |
| Worst client snapshot p95, profiled (ms) | 61.68 | 55.33 | Lower in this pair |

All trials retained 16 active rooms, averaged at least 59.98 ticks/sec for every client,
had zero catch-up clamps/discarded time, and placed 2,757-2,770 pieces. Snapshot counts were
81,686-81,708. Worst-client p99 gaps stayed about 68-69ms. Tick callback costs include
snapshot/broadcast work and use the enclosed roughly 50-second diagnostic window; traffic and
client percentiles cover the full workload, not exactly the CPU window. Generator CPU figures
from its four coordinated lifetimes describe the same process and must not be summed.

An alternating seven-round microbenchmark on identical deterministic snapshots also compared
the actual new encoder (including UTF-8 Buffer creation) against legacy JSON encoding:
two-player War 45.78 -> 11.88us, six-player War 211.62 -> 47.88us, and wide six-player Co-op
80.82 -> 29.61us per encode. Payloads shrank 54.3%, 55.1% and 42.0%, respectively. Every decoded
cell byte and complete envelope matched. These are encoding-only timings, not server speedups.

**Conclusion:** the implemented changes measurably reduce local CPU and traffic. Latency is
not consistently better, and both versions already sustain 60Hz; no new capacity ceiling was
measured. There is one trial per variant per profiler setting, different random deals, and
uncontrolled host scheduling, so the percentages are observations, not confidence intervals.
Profiler overhead is material. This Windows/Ryzen memory-backend test includes neither TLS,
Cosmos nor Azure B1 constraints and does not prove the live 16-game slowdown is resolved.
Simulation/snapshot cadence, production limits, replay formats and cloud resources are unchanged.

Artifacts remain private outside Git: `*-local-profile-VE8e74` (unprofiled pair) and
`*-local-profile-5MgXEd` (profiled pair), with bundles/maps, hashes, CPU profiles, summaries
and backend/generator logs. Both sets used source fingerprint
`be6f8bffe06b4d9596b1f2df3ceab58908826d8142cefea2749525d371a90359` and identical variant artifact
hashes. All owned processes exited, rooms returned to zero, and backend/inspector listeners
55101-55104 and 55301-55304 were independently confirmed absent. Reserved fast ports were never
used. Implementation follow-up, protocol/release preparation and E2E remain paused by request.

### Local Backend CPU Profiles (2026-10-03)

Collected before any simulation/snapshot optimization, with Node 24.14.0 on Windows,
AMD Ryzen 7 PRO 7840U (16 logical processors). The backend and load generator ran in separate
processes; 12/16-game loads used four coordinated worker lifetimes in the generator process.
Each workload ran for 120 seconds (the coordinated runs measured that after all rooms were
ready). After all games were ready and 20 seconds of warm-up, the Node Inspector V8 profiler
captured 60 seconds at a requested 1,000-microsecond interval. Actual captures contained about
39,000 weighted samples each, reflecting the platform's effective sampling cadence. An
otherwise equivalent 16-game run retained diagnostics but did not start the CPU profiler.

The unchanged backend ran directly from TypeScript through `tsx`, not the production bundle,
with `NEONFALL_PERF=1`, memory stores, no auth configuration, no Cosmos and no server CPU seats.
Only a temporary address-binding shim kept the server on loopback; gameplay/snapshot methods
were not patched. Inspector was loopback-only. Shard 31 avoided hosting scheduled tournaments.
The isolated local process used `WS_MAX_CONNECTIONS_PER_IP=64` for 12/16 games so localhost's
single IP measured gameplay work rather than admission. Production limits and Azure resources
were untouched. All original source remained unchanged across every capture, including staged
changes: HEAD `374ec7d4640fc60a873dce1f3e1fac4e9e796f48`, source fingerprint
`a74d4acd5b0058207f507bb5f52073b0d123e14bc5296fe3783530fc1b453eff`.

| Workload | Backend CPU, % of one core | Mean room tick work (ms) | Minimum observed ticks/sec | Worst client snapshot p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| 6 games, profiled | 14.61 | 0.1918 | 59.989 | 60.47 |
| 12 games, profiled | 17.83 | 0.1498 | 59.989 | 59.49 |
| 16 games, profiled | 20.93 | 0.1449 | 59.990 | 60.92 |
| 16 games, unprofiled control | 16.52 | 0.1348 | 59.984 | 64.35 |

CPU is the process user+kernel delta over the capture window. Tick work uses the enclosed
roughly 50-second diagnostic-counter window and includes snapshot/broadcast work executed by
that callback, not engine transitions alone. Delivery percentiles are each client's final
1,024 samples, and tick rates cover its workload, not precisely the CPU capture interval.
All captures retained every requested active game, made real placements/clears, had zero
catch-up clamps/discarded time, and ended with zero rooms. The local host did not reproduce
the Azure 16-game slowdown. Different deals and uncontrolled host scheduling prevent treating
small differences between rows as stable performance rankings.

In the 16-game CPU profile, these disjoint stack categories represent **non-idle sampled
main-thread time**, not percentages of all process CPU:

| Sample category | Share |
| --- | ---: |
| Snapshot construction (`Match.snapshot`/board snapshots) | 4.8% |
| Engine transition path (`Match.step`/reducer), excluding snapshots | 8.5% |
| WebSocket send/receive paths and descendants | 24.5% |
| Other room-broadcast work, excluding those WebSocket descendants | 10.3% |
| Garbage collector | 1.8% |
| Unattributed `(program)` native/runtime samples | 30.0% |
| Remaining timers, runtime, I/O and application work | 20.1% |

Snapshot construction ranged from 4.0% to 6.1% across the three captures. `Room.broadcast`
inclusive time was 23.0% at 16 games; that includes socket descendants and **must not be added**
to the WebSocket row. Its self time was 9.3%, including the call site for `JSON.stringify`;
the profile did not isolate stringify as a distinct native function, so that is not an exact
serialization percentage. `processTimers` inclusive time similarly includes the whole game
callback and cannot be presented as scheduler overhead. Transformed source often reports
line 1; function/file attribution is more useful than those generated line numbers.

V8 marked 92.5% of the sampled main thread idle in the 16-game capture. This is not a process
CPU-utilization measure: kernel work, other runtime threads and sampling gaps are different
from JavaScript stack samples. The profiled process used 26.7% more total CPU than the control
in this pair. Their enclosed diagnostic windows had almost identical user CPU (5.296 vs
5.282 seconds), but kernel CPU was 5.141 vs 2.656 seconds. This is consistent with material
profiler overhead on Windows, not a controlled proof of its exact cost. Neither run clamped
game time. GC observations were about 52/56 ms over those 50-second windows. Score-store and
verification counters stayed zero; no database workload was mixed into these captures.

**Conclusion:** redundant 60Hz snapshot construction is real, but these measurements do not
support calling it the dominant backend bottleneck or predicting a threefold capacity gain
from reducing snapshot cadence to 20Hz. Named broadcast/transport work is larger. Preserve
the unattributed portion and investigate serialization/socket/native costs before promising
large gains. Snapshot decoupling remains a bounded optimization candidate whose actual benefit
needs an equivalent before/after capture; no such optimization was made here. CPU sampling
alone does not assign GC/allocation costs to the code that originally allocated objects.

Raw `.cpuprofile` files, summaries, exact source metadata and backend/generator logs are retained
outside Git in the private `*-local-profile-Q2YayH` temporary directory. The temporary
`*-local-profile-runner.mjs` orchestrated Inspector start/stop so profiles were complete
before shutdown. Backend/inspector ports 55101-55108 were released; reserved fast ports were
not used. The short harness probe exposed an existing logging quirk: `accounts: auth !== null`
prints true for disabled `undefined` auth. The capture instead verified the actual auth factory
returned undefined and that no auth/cloud environment keys were inherited; production code
was not changed for that unrelated logging issue.

### Shard 0 Network Sample (2026-10-03)

An explicitly authorized run against `s0-b` in Canada Central, build `3e5b499`, used five
private two-player War Marathon rooms with client-side Hard planners. Its single-worker B1
plan's A app was stopped. Observation was 04:17:29.818-04:20:30.138 UTC (180.32 seconds including
setup/cleanup); staggered clients had 172.82-178.87 active seconds. All five games stayed in
their first round, placing 1,190 pieces and clearing 682 lines across ten players.

| Measurement | Observed |
| --- | --- |
| Azure plan CPU before load | 11-12% in the two available baseline minute buckets |
| Azure plan CPU under load | 29-31% in the two available fully loaded minute buckets |
| Azure plan memory | 79% baseline, 79-80% during load |
| Effective simulation rate | 59.82-59.85 ticks/second across clients |
| Snapshot gap p95 / p99 | 59.5-60.4 ms / 72.0-80.1 ms across clients' final 1,024 samples |
| Longest snapshot gap | 593.7 ms over the whole run |
| Observed server-measured ping p95 | 43-51 ms across clients |
| Application payload received / sent | 333.52 MB / 0.50 MB, decimal units, not TLS bytes |
| Generator CPU / RSS | 12.83% of one core / 134.63 MB |

The run reached its duration normally with all clients productive, every socket closing
gracefully and zero rooms after cleanup. An independent health read confirmed the same ready
process generation and build. Azure minute samples can be partial/delayed and do not describe
short CPU peaks. The high plan memory percentage predates the test; it is not the Node heap.
The source of the isolated half-second delivery gaps was not established. This demonstrates
five games for this workload and window, not a hitch-free guarantee or a maximum capacity;
do not extrapolate room capacity linearly from the CPU percentages. Rematches were locally
tested but were not exercised during this live sample.

### Shard 0 Six-Game Sample (2026-10-03)

A separately authorized increase ran six private War Marathon games (12 guest players) on
the same `s0-b` build and process, 04:35:12.131-04:38:12.440 UTC. Total elapsed time was 180.31
seconds; staggered clients had 171.83-179.07 active seconds. Every game stayed in its first
round. The clients placed 1,430 pieces, cleared 844 lines and received 42,093 snapshots.

| Measurement | Observed |
| --- | --- |
| Azure plan CPU before load | 34% then 13% in the two baseline minute buckets |
| Azure plan CPU under load | 16% then 31% in the two fully loaded minute buckets |
| Azure plan memory | 77-78% baseline, 78-79% during load |
| Effective simulation rate | 59.95-60.00 ticks/second across clients |
| Snapshot gap p95 / p99 | 61.3-64.6 ms / 88.3-100.9 ms across clients' final 1,024 samples |
| Longest snapshot gap | 401.1 ms over the whole run |
| Observed server-measured ping p95 | 43-70 ms across clients |
| Application payload received / sent | 399.85 MB / 0.60 MB, decimal units, not TLS bytes |
| Generator CPU / RSS | 14.89% of one core / 168.56 MB |

The run completed normally with all clients productive, graceful socket closes and zero
rooms after cleanup; an independent health read confirmed the unchanged ready process.
A subsequent read of the same Azure time window returned the same points. The baseline
CPU spike's source was not established, so the CPU samples are not a clean load-only delta
or evidence that six games cost less than five. Snapshot p95/p99 was higher than the five-game
sample, while the single longest gap was shorter; different deals, network conditions and
background activity were not controlled. This is a second short operating sample, not a
maximum-capacity or hitch-free guarantee. No further increase was performed.

Record the printed Node version, CPU model, parallelism and competing local workloads.
Do not convert a short in-process sample into a production rooms-per-shard guarantee.
Before increasing limits, measure representative long-running matches, GC/heap behavior,
actual socket traffic, replay bursts and p95/p99 tick/input latency on target hardware.
Sustained timer gaps or discarded catch-up time warrant investigation.

If measurements justify CPU isolation, assess a bounded verification worker pool first.
Worker threads isolate scheduling but do not create CPU capacity on a single-core plan.
Live match workers must retain one owner, ordered inputs, deterministic action timing and
round-scoped disposal. Scale out through distinct shard IDs, never independent replicas of
one in-memory shard. Worker adoption, cloud telemetry and capacity changes require separate approval.

## Initial Local Results

Measured on 2026-09-15 against the worktree based on `f6a86e4`, with the improvements here:
Node 24.14.0, Windows, AMD Ryzen 7 PRO 7840U, 16 logical processors. Other desktop workloads
were not controlled. These are diagnostic samples, not CI thresholds or deployment sizing.

| Replay | Ticks | Mean with snapshots | Mean headless | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Ultra | 7,200 | 33.89ms | 11.62ms | 65.7% |
| Marathon | 216,000 | 1,257.59ms | 445.73ms | 64.6% |

Each comparison used five alternating measured runs after warmup and exact final-state
checks. Four real maximum-length Marathon verifications also completed successfully in
under 561ms each alongside four human rooms, with no catch-up clamping. The measured
execution time is not a wall-time guarantee on the production shard.

The initial three-second matrix kept eight human rooms near their 60Hz tick rate and
resumed all 32 clients in the reconnect case without protocol errors. All four simulated
non-draining viewers were terminated without buffering beyond the 256KiB sender limit.
Two Ace wide co-op rooms reached roughly 335ms event-loop p99 and discarded 386ms of
aggregate room-clock time in that initial run. A separate ten-second Ace wide run measured
54ms event-loop p99 with no clamping; one room finished at tick 521 while the other reached
600. It observed 150 GC entries totaling 107ms, with a maximum of 4.94ms.

That variation and the changing active-room count do not establish a repeatable capacity
limit. Retain current operational limits and use the metrics to investigate sustained
bot-heavy contention on target hardware before approving worker isolation.

## Regression Checks

```powershell
npm test -- packages/server/src/performance.test.ts packages/core/src/host/MatchHost.test.ts
npm test -- packages/server/src/scores packages/server/src/net/Connection.test.ts
npm test -- packages/core/src/game/Match.test.ts packages/core/src/game/MatchReplay.test.ts
```

Tests cover bounded sampling, real clock-clamp observation, serial queue failure recovery,
store admission, workload limits and reconnect cleanup. Score tests separately cover
conditional writes/trims and obsolete cache reads; mocked Cosmos conflicts do not substitute
for emulator or explicitly authorized non-production Cosmos integration tests.