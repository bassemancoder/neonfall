# Neonfall Agent Guide

Repository-wide context for changing Neonfall without breaking gameplay, controls, replay verification, or online rooms.
Every new feature or improvement must include an update to this guide in the same change. Document the behavior,
relevant invariants, and verification guidance in the appropriate sections; do not defer it to a later task.
[README.md](README.md) describes the game to players, with its modes, powers, scoring values, achievements and default
controls; update it in the same change when any of those change. Its pictures in [docs/media](docs/media) are captures of
the running game, never mockups; recapture them when the look they show changes.
Treat current implementations and nearby tests as the source of truth. Keep existing guidance current;
do not substitute historical release notes, remembered test counts, or obsolete comments for current code.
Any change that adds, improves or modifies UI must end with screenshots of the real result for the user to confirm
(see **Screenshots for UI changes** under Design Constraints).

## Game Overview

Neonfall is a browser falling-block game: React 19, TypeScript, Vite, Zustand, and Canvas2D, backed by a shared
deterministic simulation and a Node server. It supports keyboard, touch, and gamepad play.

Game modes define objectives; match variants define how players share or compete across boards.
The mode contract is [packages/core/src/engine/modes/GameMode.ts](packages/core/src/engine/modes/GameMode.ts).

| Game mode | Objective                                             |
| --------- | ----------------------------------------------------- |
| Marathon  | Endless play; level increases every 10 cleared lines. |
| Sprint    | Clear 40 lines as quickly as possible.                |
| Ultra     | Score attack lasting 120 seconds.                     |
| Blitz     | Score attack lasting 60 seconds.                      |
| Cosmic    | Endless rising-speed survival with warned lasers and floating debris in every match type. |
| Chill     | Endless play at a chosen fixed level from 1 to 20.    |
| Architect | Endless blueprint scoring in solo and every local/online match type. |

- **Block geometry (`blockGeometry`):** every ordinary local/online game mode and match type, plus local/online
  Tactics, chooses one match-wide **2D** (`planar`, the default/legacy omission) or **Projected 3D**
  (`projected3d`) rule independently of game mode and match type. Daily Challenge and tournaments stay planar.
  Projected pieces remain four cubes in one of 24 canonical orientations, but movement, collision, ghosting,
  locking, powers, garbage, Architect shape checks and Tactics build/burn/scoring use the unique projected `(x,y)`
  footprint; cubes overlapping only in depth settle as one 2D cell. One placement still counts as one piece.
  Hold respawns planar; Hold/Next previews and locked cells remain 2D. CW/CCW/180 rotate in the screen plane and
  the dedicated Tilt action rotates +90 degrees around the horizontal axis. Tilt is configurable in Settings;
  fresh keyboard defaults are C/R/Y/Numpad3 for P1-P4 and every gamepad uses RB. Hold defaults remain Right
  Shift/E/O/Numpad9, gamepad LB and the visible Hold target. On touch, a two-finger tap and a Hold-panel tap
  always Hold in every geometry; a two-finger swipe up (at least `hardDropPixels`, mostly vertical) Tilts in
  projected play and does nothing in 2D. Two-finger gestures never steer, lower or hard drop, in real-time and
  Tactics alike; no gesture changes meaning between geometries. Gameplay
  bindings outrank match controls when seats share a key, so P2's R Tilts in multiplayer while P1's R
  still Restarts solo and bot-only matches. Coplanar
  screen rotations preserve the exact ordinary piece offsets and SRS/stable kicks, so existing paths remain valid;
  transitions involving depth use bounded center-preserving kicks and never kick down; like every move, they restart
  the lock clock only when the footprint reaches a new lowest row (see Timing). `projectedTransitionOrigin` centers
  the new footprint on the cells the old one occupied (actual bounds, not the SRS box, rounding toward zero), so Tilt
  keeps every column (it never changes a cube's x) and four Tilts return a piece to its cells; the reducer and Tactics
  share it. Keep the `projected Tilt placement` case in `reducer.test.ts`. That centering is projected rules revision 1
  (`PROJECTED_RULES_REVISION`, added through `geometryVersionOffset` to projected score and replay versions).
  A projected T earns T-spin classification only while its cubes are coplanar and match a canonical 2D rotation.
  Configured CPUs and temporary online substitutes are supported in projected real-time and Tactics matches.
  Real-time Normal, Hard and Ace CPUs (substitutes play Normal) Tilt: straight drops and preview lookahead search
  every facing turning in place can reach, while slides under overhangs stay flat. Easy CPUs and Tactics CPUs never
  Tilt. The reducer, Tactics and bots share one kick rule, `turnProjectedPiece` in
  [packages/core/src/engine/projectedTurn.ts](packages/core/src/engine/projectedTurn.ts); a bot target carries its
  projected `orientation`, and steering re-runs the search's breadth-first turn route (`projectedTurnToward`) from
  the current pose so planner and steering agree on each press. Online `botPlan` placements carry the optional
  `orientation` (0-23); the shard refuses one for a 2D piece. Searching facings costs about 3x a flat search.
  A build without this field rejects a bot checkpoint whose target has one, so never hand a live projected room with
  CPUs back to such a build.
  Protocol 32 introduced geometry and Tilt. Room admission takes `Math.max(BLOCK_GEOMETRY_PROTOCOL,
  MIN_NETWORK_PROTOCOL_VERSION)` for projected rooms and the admitted minimum for planar rooms (`roomMinimumProtocol`),
  so both geometries currently admit every supported protocol (from `MIN_NETWORK_PROTOCOL_VERSION`); Tactics rooms additionally need
  `TACTICS_BLOW_PROTOCOL` (see Burning, Blowing and Tactics well depth). Planar configs, saves, score IDs, replay versions and missing geometry fields retain their old meaning.
  Projected and planar results share each of the 39 ordinary boards and overall rank order, but each account keeps
  separate input-by-geometry best slots (four inputs times two geometries). Planar document IDs stay unchanged;
  projected IDs append their geometry. Input/Geometry filters are client-side AND filters over the combined
  top 200 and never rerank or promote another replay. Public replay and score-rule versions use a separate projected
  namespace while planar versions remain unchanged. Device-local ordinary and Chill records are geometry-separated.
  Reuse core mode/factory/replay cases across both geometries; retain focused browser coverage for selectors,
  multiplayer/Tactics, reconnect/rematch, filters/replay return, Settings rebinding and keyboard/gamepad/native-touch
  Tilt at narrow and desktop sizes. Keep `projectedTurn.test.ts` (reducer parity on every facing), `bot/projected.test.ts`
  (single-cube landings, flat-landing superset, lock budget, Tilt steering, checkpoint), the projected cases in
  `remote.test.ts`, `remoteBots.test.ts` and `botMatch.test.ts` (Easy never Tilts, higher tiers Tilt and replay
  exactly), the Tactics bot no-Tilt case and planar Daily/tournament admission.

- **Solo:** one player on a standard well.
- **Architect (`architect`):** a regular mode in solo, Co-op standard/wide, Versus, War/Powers and Team War,
  locally and online. Keep normal endless-mode top-out and last-survivor/team outcomes; completing a blueprint
  set never ends a match. Normal CPU seats and Co-op/Team War substitutes are supported but CPU-assisted
  rounds remain unranked. Daily stays Blitz/Ultra/Marathon only. Reject unsupported configurations at admission,
  not only in menus; never silently turn an Architect request into Marathon.
  [packages/core/src/engine/architect.ts](packages/core/src/engine/architect.ts) owns the ten-objective catalog
  and tuning: Foundation (six total lines, 60s), Tower (one exactly-four-line clear, 90s), Precision
  (three singles, 60s), Twist (one full T-spin clearing at least one line, 120s), Reinforcement (two clears of at
  least two lines, 75s), Roofline (one placement leaving all column heights within two cells, 60s), Rhythm
  (two consecutive clearing placements, 45s), Momentum (two back-to-back difficult clears, 120s), Low Profile
  (three consecutive placements leaving the stack at most six rows high, 45s), Clean Slate (one perfect clear,
  180s). Deal unbiased Fisher-Yates bags using the existing seeded shuffle helper: each bag contains all ten
  exactly once, then a fresh shuffle. Any objective may start; allow the last of one bag to repeat as the next
  bag's first. Keep a separate match-seed-derived objective RNG so shuffles never consume piece/garbage/power
  draws. The same seed reproduces every bag independent of play speed. Generate the following bag when the
  current bag's final objective activates, so the one next preview stays accurate at the boundary. Retain only
  the current objective, at most ten future IDs and bounded RNG/progress state, not a history of bags.
  Catalog display order is not gameplay order; snapshots expose only current/next, never the private queue/RNG.
  Independent wells start with identical objective sequences, not board-index-salted streams, and advance
  independently. Assert that shared deal against both `current` and `next` rather than expecting two wells
  to display the same `current` at an arbitrary moment: a goal-chasing CPU can legitimately finish the
  opening objective before a browser test reads its first snapshot. Co-op and each Team War well share one current blueprint: every pilot's accepted placement
  contributes to that well's counters and reset rules. Wide Co-op keeps the same targets/windows and measures
  all twenty columns. Seat ordering, account identity and control ownership must never alter objective deals.
  Precision and Reinforcement ignore nonqualifying locks; Rhythm resets on a nonclear lock, Low Profile on a
  stack above six rows. Momentum uses `isDifficult`, including line-clearing mini T-spins: nonclearing locks
  preserve its streak, ordinary non-difficult clears reset it. Twist excludes minis and zero-line spins.
  Hold/movement/rotation alone never reset progress. One current blueprint and one next preview;
  no skips or escalating difficulty.
  Activation resets progress, and one placement can finish only the current blueprint, never advance its successor.
  Each completion pays 500 base plus `floor(500 * max(0, W - elapsedTicks) / W)`, with each catalog window `W`
  measured in 60Hz ticks. These are initial playtest constants, not proven balance. Count active ticks from activation
  to the authoritative qualifying lock/clear. Normal clears are immediate; cosmetic animation never holds
  gameplay or decides rewards. Pauses and countdowns do not consume active ticks.
  A blueprint lasts exactly `W`: once the window elapses it expires, charges `EXPIRY_PENALTY` (250) and is replaced
  by the next bag entry, which is consumed rather than redealt. Evaluate expiry every tick, not only on a lock, so a
  pilot who stops locking cannot hold one objective forever; a completion on the exact deadline tick wins, because the
  lock resets `activatedAtTick` before the sweep runs. Charge the penalty against pilot contributions, splitting it
  across a shared well and clamping each contribution at zero, so board totals stay the sum of contributions.
  A penalty never sends garbage, fires powers or changes combo/back-to-back counters.
  Credit the board and completing pilot exactly once, independently of level,
  combo and back-to-back multipliers. Award valid placements before a later spawn top-out, never after an early lock-out.
  Reuse the engine's spin classification and perfect-clear check, never historical combo/back-to-back counters.
  Shape goals inspect the logical post-clear locked grid at the lock tick, not the still-flashing rows or later
  visual collapse. Reuse that cleared grid with ordinary perfect-clear scoring; measure heights only for
  Architect's shape placements, not per frame/tick or in ordinary play. Heights include hidden rows and empty
  columns (height zero); holes do not independently invalidate Roofline. Do not import bot evaluation into engine.
  Already-good shapes require a new accepted placement after activation. An empty opening is not a perfect clear:
  Clean Slate needs a positive line clear leaving every locked cell empty, including hidden rows.
  Evaluate only normal lock/clear outcomes, before later power/garbage effects. Purge's extra removed rows
  do not advance counters or manufacture a perfect clear; incoming attacks alone never award progress.
  Their cells can affect a subsequent accepted placement normally. Blueprint points create no extra attacks
  or power activations. Multiple accepted placements on one tick may finish different goals, but one placement
  can finish only its current goal. Shared-board totals must remain the sum of pilot contributions.
  Keep mode objects stateless, board progress immutable/deterministic and fixed-size, and public snapshots detached.
  Preserve ordinary Marathon gravity/line scoring, RNG streams, lock/input budgets and top-out. Finish freezes state;
  restart creates fresh progress/timing. Current progress, base/remaining bonus, next, completed count and last reward
  are reconstructed from the seed and ordered inputs in recordings. Show one compact objective summary per
  displayed well, not per pilot: current name, progress/remaining speed bonus and a one-line current hint
  (not the next blueprint). Key summaries by board ID, including reordered teams, spectators and replays;
  the first displayed well is not necessarily the owned/scoring well.
  Derive placement from measured board geometry and the shared clock/Menu reservations. Keep summaries
  separate from stats, identities, Hold/Next and touch targets, with no bottom panel or side rail.
  Retain full solo labels at 320px and above; narrow multiwell views prioritize name/progress/bonus and may
  ellipsize hints. Contain their paint and keep full accessible requirements in Menu. Architect uses the same
  full canvas and exact pit geometry as the corresponding ordinary match layout, including 390x700.
  Small focused-opponent lanes may use stacked, three-line or one-line visible name/progress/bonus summaries
  with the hint available accessibly and in Menu. Narrow stacks omit decorative icons/bars rather than clipping
  numeric values. Use empty header-side or inter-board gaps only after protecting every well, garbage gutter,
  stat/identity/preview region and other objective summary; this must not reserve a new side panel.
  Reuse the existing header reservation: compact painted score/detail rows when necessary, never hide the
  objective or resize a pit. Keep goal text at 11px; only the tightest opponent score/detail rows may reach 10px.
  Retain the bounded dimension sweep and actual-font/pixel cases at 568x320 and 480x320, with every focused seat,
  War gutters and all four locales, alongside common short-phone heights and the larger fixtures.
  Full current/next requirements, next blueprint, fixed base, completed count and last reward belong in the existing pause/results
  cards for each relevant well, with the shared controller scroll region. The pause, online and replay menus also
  show each well's current blueprint as the How to play Before/After picture (`BlueprintDiagram`, see How to play);
  results cards do not. Announce only the owned well, or
  the first well for unowned viewing, once per shared well. Online menus never freeze authoritative bonuses.
  Mount the completion live region only for Architect, before its first event; ordinary HUDs must not gain
  an empty status element or change their existing score-submission announcements.
  Completion announcements are event-driven; hidden snapshots, snapshot-only catch-up and replay seeks stay
  silent while authoritative state continues updating. Replay details pause locally and close consistently
  back to the prior playback intent, preserving paused/finished state, hide/blur/seek cancellation and Menu focus.
  Keep normal pause/restart/results/review, the global chrome reservations and all control paths unchanged.
  The player-facing How to play guide must list all ten objectives as a reference, explain seeded shuffled
  sets and allowed boundary repeats, and use catalog-derived
  windows and localized requirements/rules in EN/FR/JA/RU. Objective text in
  [packages/web/src/app/architectLabels.ts](packages/web/src/app/architectLabels.ts) is plain language: say what to
  do ("4-line/T-spin ×2", "Clear 4 lines at once or clear with a T-spin, 2 times in a row"), never jargon such as
  B2B, "difficult clear" or "placement"; keep HUD hints short enough for the 320px/568x320/480x320 fit checks. It is the guide's `architect` topic, reached from the
  How to play topic list rather than by scrolling one long page. Keep it bundled/offline and retain keyboard/controller/
  native-touch scrolling and Back focus. Explain the compact HUD and Menu details, and that mandatory advanced objectives can stall progress until
  they expire, costing their penalty; no hidden skip or difficulty downgrade is allowed.
  Reuse `architect.test.ts`, mode/reducer, factory/host/admission, web persistence/session/HUD tests and the Architect
  cases in the existing gameplay/gamepad/touch/help E2E suites. Check exact integer/window boundaries, full bags,
  one-of-each membership, seed reproduction across many bags and completion timings, boundary repeats and preview stability,
  mini/full/zero-line spins, Momentum's reset distinction, post-collapse shapes at spread 2/3 and height 6/7,
  no retroactive progress, shared-pilot attribution, same-tick locks, powers/garbage and unchanged ordinary play.
  Normal solo records and bounded local replay viewing include guest/Offline starts; eligible account runs
  can submit to all seven Architect categories. Keep CPU/substitute/guest/Offline upload exclusions and
  zero viewing writes. Use serialized backend cases for account ingestion, not parallel gameplay cases.
  Use manual-worker checkpoints for exact completion and bonus expiry, native timing for
  controller/touch, and actual canvas pixels/readable labels at 320px, 390px (including 390x700), desktop and short landscape.
  Compare canvas and pit bounds against the corresponding ordinary match, not merely a smaller canvas's internally consistent layout.
  Verify every localized name and hint with the actual browser fonts. Retain the oversized-text pixel regression:
  deliberately removing containment must expose spill pixels before accepting the correctly clipped header.
  Solo best/history adds the `architect` key without resetting settings or existing records. All seven ranked
  Architect scopes use total score and existing P1/original-host account ownership; completing-pilot reward
  attribution never changes the score owner. Ordinary boards total 39. Keep viewing a just-finished game distinct from
  multiplayer #1 public replay publication. Architect uses the shared public replay and score rules versions,
  keeping immediate clears rather than reviving delayed-clear recordings.
  Upgrade score verifiers before publishing clients, with no
  prototype-score backfill, database reset, index/TTL change or production budget increase.
  Future incompatible Architect rule or shuffle changes need explicit replay compatibility handling.
  Technical checks do not establish that objectives are balanced across widths/player counts.
- **Cosmic (`cosmic`):** available in solo and every local/online match type, including wide Co-op,
  War/Powers and Team War. CPUs remain playable with their existing pacing and ranking exclusions.
  Its seven score-based leaderboard partitions are part of the 39 ordinary boards; local and online share
  each account best, with the existing P1/original-host ownership and available #1 replay policies.
  Keep Daily restricted to Blitz/Ultra/Marathon. Solo best/history retain the separate `cosmic` key without
  resetting settings or the trial's saved records. Protocol version 12 introduced online compatibility (current version: `NETWORK_PROTOCOL_VERSION`).
  Its stateless mode raises the level every ten lines; normal gravity, scoring, top-out and controls remain.
  [packages/core/src/engine/cosmic.ts](packages/core/src/engine/cosmic.ts) owns a separate seeded stream
  per well, salted by canonical board index, not pilot/control seat or private room identity. The first
  board preserves the original solo stream; shared wells get one stream, competitive wells independent
  attacks. Keep identical piece deals, and preserve board order in factories and public replays. Timing:
  first warning at tick 900, impact 45 ticks later; subsequent random impact intervals begin at 720-1080
  ticks, with both bounds decreasing by 60 ticks (1 second) per level to a 300-tick (5-second) floor.
  The lower bound reaches that floor at level 8; from level 14 both bounds are 300 ticks. Already scheduled
  shots never jump on level changes; explicitly delayed custom simulations still defer impacts until
  pending clears resolve, while normal games clear immediately. Keep the exact
  floor-boundary and unchanged-warning/scheduled-interval cases in the Cosmic tests when tuning cadence.
  Standard-width laser footprints remove up to four visible locked cells without collapsing the stack.
  Co-op Wide doubles each laser and splash footprint horizontally, targeting up to eight cells before
  edge clipping and safety checks, without extra random draws or a cadence change. Scale by well width,
  never pilot count; standard Co-op and Team War keep the standard footprint. Warnings show the full scaled
  footprint. Retain the paired standard/wide warning-and-impact tests and both-width safety cases.
  Splash footprints add uncharged floating cells one to `COSMIC_SPLASH_RISE` (5) rows above the tallest locked
  stack cell of the whole well (the floor when empty), never in the top quarter of visible rows; with no room left the
  splash is skipped through the existing no-target path. Measure the peak across every column, including wide wells,
  so debris never lands in covered holes or below the skyline. Earlier splash debris never counts toward that peak
  (otherwise each splash raised the next one and debris climbed the well); piece cells and War/Dump garbage do.
  The engine stores debris as `COSMIC_DEBRIS_CELL` (9) only internally: `toBoardSnapshot` publishes it as garbage
  (8), so renderers, the wire, bots and N-1 clients never see value 9, and Cosmic board checkpoints accept it
  (an older build rejects such a checkpoint, so do not hand a live Cosmic room back to a pre-revision build).
  Debris still occupies cells for the final-gap rule and lasers. Candidate selection skips occupied/active
  cells and the final gap in a row. Warned cells stay fixed: impact checks only the static safety band
  (below the ceiling, inside the visible well), so a clear during the warning can leave debris floating higher.
  Keep the empty-well, mid-stack, ceiling-clipping/skip, wide-peak, lowered-stack, debris-ignored, debris-only,
  garbage-counted, repeated-splash (both widths) and snapshot-publication cases in `cosmic.test.ts`, and the debris
  checkpoint continuation case in `MatchReplay.test.ts`.
  Shots never score, complete rows or activate powers. Preserve input-state purity,
  piece/garbage/power RNG streams, lock timing, hold/next and immediate ghost refresh. Defer impacts until pending
  line clears resolve, keep fixed warned coordinates, and never accumulate a catch-up burst or revive a top-out.
  Warnings travel as bounded snapshot state; renderer effects never decide gameplay. Keep the shared original
  floating-piece background animation, not a Cosmic-specific starfield. Approaching bolts and distinct
  cross/plus markers reuse Canvas2D resources, without per-frame glow baking, franchise assets or new bindings.
  Both laser and splash attacks use the existing sound-effects mute and volume: a short synthesized rising
  charge-up on `cosmicWarning`, then a distinct falling zap on the actual `cosmicImpact`, even if no cells change.
  Keep impact audio event-driven, never scheduled from the warning; pending clears can defer the shot.
  Classic reuses `AudioEngine` voices without new sample downloads; Retro/Zen play their theme recordings (see Sound
  themes). Preserve the board audio policy (see Audio boards),
  one cue per event on shared wells, and silent snapshot-only catch-up and replay seeks. Normal forward replay
  events sound normally. Reduced motion keeps static indicators; local pause freezes hazard timing while the backdrop
  retains its normal animation behavior. Online menus never pause hazards. Reconnect/watch catch-up and
  replay seeks show current warnings, never replay old cosmetic bursts. Clear warnings at match finish,
  including a surviving well. Bots replan on public occupancy changes even in a single-pilot Cosmic well;
  never expose hidden RNG or change their reaction/input timing. Keep the gameplay/online/leaderboard/
  gamepad/touch E2E and nearby mode, Cosmic, reducer, Match/replay, bot/host, room, persistence, eligibility,
  score/codec/store and renderer tests. Verify all seven Cosmic scopes, real impacts before exact playback,
  P1/second-team ownership, CPU/substitute exclusion, reconnect/rematch and zero viewing writes. Inspect warning/impact
  pixels at 320px, 390px, desktop and short landscape; keep normal-time HUD checks separate from held manual
  checkpoints. Pixel baselines avoid warning strokes and wait for actual effect expiry and a painted frame,
  without clearing effects or changing production timing. The cadence remains initial tuning, not proven balance.
  Cosmic boards use the shared score rules and public replay versions plus `RULES_REVISIONS.modes.cosmic` 1 (the
  debris-ignoring skyline), so all seven Cosmic boards are at version 3. Further Cosmic
  tuning that changes what a seed plus inputs produce bumps `RULES_REVISIONS.modes.cosmic`, as described under
  Rules revisions: older Cosmic uploads are then refused and older recordings lose their Watch action while their
  scores stay ranked. Upgrade score verifiers before publishing clients;
  no index/TTL change or production budget increase is required.
- **Chill:** choose level 1-20 (default 1) before starting, in solo and every local/online multiplayer
  variant. The base level and scoring multiplier never increase; normal top-out and existing multiplayer
  victory rules remain. Garbage, powers (including temporary Haste), controls and CPU tiers are unchanged.
  Single Player calls this **Practice** in its menu, help, setup, pause/results and solo records; multiplayer
  retains **Chill**. This is presentation only: keep the `chill` mode ID, settings and saved records unchanged.
  Record headings follow the selected solo/multiplayer category. Retain the Practice keyboard, controller and
  native-touch cases in the existing gameplay/gamepad/touch E2E suites, alongside multiplayer Chill checks.
  Single Player lists Marathon, Sprint, Ultra, Blitz, Cosmic, Architect, then Practice last, without changing
  the shared multiplayer mode order; verify the rendered order in the existing title-screen browser checks.
  Local Play with one player resolves to solo: its pause/results and saved Solo records use Practice, while
  the multiplayer setup selector retains Chill. Keep the one-player Local Play case in the gameplay suite.
  Chill has no line/time goal, world leaderboard, or score-upload replay recording. Device-local Chill
  records are separate from ordinary bests/history and pool all chosen levels within each match type.
- **Daily Challenge:** online solo Blitz (60 active seconds), Ultra (120 active seconds) and Marathon (top-out or
  60 active minutes), with one immutable server-owned piece sequence per date/objective. `DAILY_MODES` in
  [packages/core/src/net/dailyChallenge.ts](packages/core/src/net/dailyChallenge.ts) (`blitz`, `ultra`, `marathon`, the
  play screen's button order) drives catalog creation, deletion sweeps, validation and the play screen; Blitz and Ultra end
  through their own timed modes, so only Marathon carries `maxDurationTicks`. The catalog holds exactly one challenge per
  mode (`minItems`/`maxItems` 3 in the contract), and `isDailyChallenge` validates through a synthetic catalog of that size.
  Blitz joined after Ultra/Marathon without a Daily rules or replay version bump: existing modes are unchanged, and its
  first Yesterday has no descriptor, which serves the ordinary empty page. Unlimited attempts keep each account's
  best score; ties favor the first fully received valid submission. Reset is **fixed EST midnight, 05:00 UTC
  year-round**, not Toronto daylight-saving time. Today is playable; Yesterday retains its winner and standings.
  Guests may play unranked, while ranking requires an account frozen at attempt start. Personal rotation and
  soft-drop preferences remain supported. Ordinary Marathon, local best/history, and ordinary leaderboards are unchanged.
  Newly recorded #1 results in Today/Yesterday, for every objective, can be watched by guests or accounts as
  read-only replays at 0.25x to 4x. Existing scores remain ranked without backfilled recordings.
- **Daily race (live standing during a ranked Daily Marathon):** only a signed-in, still-eligible Daily **Marathon**
  run races today's standings; guests, Offline, Blitz/Ultra, replays, closed runs and the setting off get nothing.
  `GameRound` in [GameScreen.tsx](packages/web/src/app/screens/local/GameScreen.tsx) gates on live
  `useRunLeaderboardEligibility` (not the start-time `run.ranked` flag), so revoking the account or going Offline
  aborts the read, stops polling and ends the race without revival. It reads `fetchDailyLeaderboard` with the frozen
  account at start and every 60 seconds while visible (no other new request), and passes both `entries` and `own` through
  `PlayFieldHandle.setDailyRace` -> `MatchSession.setDailyRace` -> `MatchPresentation.setRace`.
  [race.ts](packages/web/src/app/daily/race.ts) `DailyRace` is pure: one rival per gamer tag (best row), all `isMine`
  rows (top-page or `own`, which can rank below 200) become one "Your best" rival, the top-200 cutoff comes from
  `entries` only, passing needs a strictly higher score (ties go to the earlier submission), and only the run's own
  score rising past a rival announces it: a refresh or late standings never announce anyone already behind. Its rank is
  an estimate among other players; the official rank is still the server's at results. Each pass plays one `overtake`
  cue per snapshot (`personalBest` when the batch includes the player's own best), publishes a coalesced polite
  announcement (`raceAnnouncement`, `data-race-status`) and queues the names for the renderer; hidden snapshots update
  the rank silently. The HUD chip (`raceChip`, `data-race-chip`) replaces the Daily status line with the rank and the
  next rival's gap; rank/rival changes publish at once, gap-only changes at the 100ms HUD cadence. `RenderFrame.race`
  carries only newly passed names, once each; [raceView.ts](packages/web/src/render/canvas2d/raceView.ts) drops them
  from the top of the margin left of the well (`boardSideColumn` in `layout.ts`), behind the wells, staggered in time
  and height so a multi-pass never overprints, capped at 12; Reduce motion or Background animation off fades them in
  place. No ladder panel: it was dropped as static. Keep `race.test.ts`, `raceView.test.ts`, the `Daily race` cases in
  `MatchPresentation.test.ts` and the `races today's standings` case in [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts)
  (mocked standings, real chip/announcement/canvas at 1440, 390 and 320px).
- **Daily tournaments (prototype):** six live single-elimination War brackets a day, at 18:00 and 22:00 in JST,
  UTC and fixed EST (UTC slots 03:00, 09:00, 13:00, 18:00, 22:00 and 23:00; fixed EST never uses daylight time),
  slots `est22`/`jst`/`jst22`/`utc`/`utc22`/`est`. Signed-in accounts
  only; registration opens 15 minutes before, first come up to 64 entrants. A player is checked in when their
  lobby polled `/account/tournaments/me` within the 60 seconds before the start; at least two checked-in
  entrants start it, otherwise it is cancelled. Seeding is by tournament Elo (1500 start, K 48 below ten rated
  matches then 32, floor 100; ties by experience then registration order), and byes go to the top seeds.
  Every match is best of three 5-minute (`TOURNAMENT_GAME_TICKS` 18,000) Versus War games with no powers: the
  last player standing wins a game, otherwise the higher score at the cap; same-tick top-outs and equal scores
  are drawn games and replayed. A player absent 120 seconds after the room opens (60 before a later game)
  forfeits as `walkover` (both absent: `noShow`); six games without two wins end the match `cap`, decided by
  wins, then total score, then seed. Only played or capped matches change ratings, applied once per
  `tournamentId:matchId` key (bounded `applied` list); the champion gains one title. Pure rules, schedule,
  bracket and Elo live in [packages/core/src/net/tournament.ts](packages/core/src/net/tournament.ts), never
  reading wall time; `timeCapTicks` on `MatchConfig` (Versus/War Marathon only, `isValidTimeCap`) ends a
  game through `VersusRules` and makes `scoreScopeFor` return null, so tournament games never reach
  ordinary leaderboards. The ranking is its own board (`/tournaments/ranking`, top 200 plus the caller's rank).
  **Shards:** `NEONFALL_TOURNAMENT_SLOTS` (`jst=0,jst22=0,utc=0,utc22=0,est=0,est22=0` since the backend was cut to
  the single Canada shard, from `tournamentSlots` in [infra/deploy.json](infra/deploy.json) through Bicep; unset
  means shard 0 hosts all) names the one host shard per slot. The host is derived from that setting at read time,
  not stored with the tournament, so a new host adopts a moved slot's registrations and state from Cosmos. Only the host runs the coordinator (`TournamentService`, 1-second tick), accepts registration and
  opens rooms, whose codes come from that shard; other shards answer the catalog/view from Cosmos (5-second
  cache) and account routes with 421, and the browser sends view/me/register to `summary.hostShard`.
  **Sleeping host:** the host scales to zero when idle (see Sleeping shards), and its 1-second coordinator only runs
  while it is awake. Open lobbies poll it every 3 seconds and check-in needs a poll within the last minute, so a
  tournament anyone attends keeps its host awake from registration through the final; one nobody watches is slept
  through and shown cancelled from the catalog's own time rules (no state is written), as an empty one would be.
  **Persistence:** `CosmosTournamentStore` keeps `reg:<owner>` and one ETag-guarded `state` document per
  tournament partition (30-day TTL), and non-expiring `rating:<owner>` rows in `tournament:rating` whose
  `score`/`createdAt` reuse the existing ranking composite index, so no infra index change. **Crash recovery**
  covers the host app restarting (Container Apps restarts it; `ProcessLease` lets only that same instance reclaim the
  partition), not a takeover by the sibling app or another shard: a host that stays down stalls its tournament. The
  restarted process reloads registrations and state and reopens every ready/playing match in a new room (new code),
  keeping the series score; only the interrupted game is lost and replayed with a fresh seed, and the forfeit window
  restarts from the reopening. Players' sockets fail to rejoin the vanished room (`roomNotFound`), the game screen
  closes onto the tournament lobby, and `autoJoinCode` follows `me.roomCode` into the new room; while view/me reads
  to the host fail during registration or play the lobby shows `data-tournament-restarting`. Tournament rounds save
  no Online Play Rejoin ticket (`RemoteSession.rememberRecovery`). Check-ins (`lastSeen`) are memory-only, so a
  process that booted after registration opened and inside the check-in window defers the start until
  `recoveryCheckInMs` (`TOURNAMENT_RECOVERY_CHECK_IN_MS`, 45 seconds) after boot and logs `tournamentStartDeferred`.
  A finished tournament retries an unsaved champion title each tick. `tick()` and `onPresence` catch and log
  (`tournamentTickFailed`) any error per tournament, so a tournament bug cannot crash-loop the shard and every room
  on it. Accepted limits: a game that ended just before its state flush is replayed, the interrupted game has no
  replay, and a cached Elo pair lost between the two rating writes is recomputed. Deleting the account also deletes the rating. **Rooms:** tournament rooms are
  hostless, fixed War/Marathon/no powers, two account-owned seats (`tournamentAdmission` resumes a seat by
  account, never by token), refuse lobby commands, never close while abandoned, and the service starts each
  game when both players are present. Every game opens with a 3-2-1 countdown (`TOURNAMENT_START_HOLD_MS`,
  `startHoldMs` in the service timings): the room publishes `RoomState.tournament.gameStartsAt`, the room clock
  skips ticks and `Room.enqueue` drops input while `Room.startHeld` (silently, like a handover pause), and
  `RemoteGameScreen` shows the shared `ResumeCountdown` with the in-game countdown cues (`soundHeldStart`) and
  local input off until then. Recordings and replays start after the hold. **Hidden deal:** each game's seed is
  drawn server-side with `node:crypto` and sent to clients as `seed: 0` (like every online round); `BroadcastPort`
  trims every pilot's `next` to `TOURNAMENT_PREVIEW_PIECES` (2) through `limitPreview` before the room stores or
  sends a snapshot (`Room.previewLimit`), so players and watchers never receive the deeper queue. The seed only
  becomes public in a finished final's replay. Limits: both boards share one deal, so a player behind the opponent
  can read upcoming pieces off the opponent's board, and the 32-bit mulberry32 state lets a determined player
  brute-force the seed offline from enough observed pieces. A decided match's room lingers `lingerMs` (60 seconds) for its results, then
  closes, including after the final: a finished tournament keeps pumping its runners (and retrying failed rating
  writes, which reuse the Elo pair computed from pre-match ratings). Only the semifinals and final (`isWatchableRound`) admit up to 32
  spectators, guests included; the lobby lists them under Live matches. `RoomState.tournament` carries round,
  wins and `nextGameAt` (`TOURNAMENT_BETWEEN_GAMES_MS`, 10 seconds after a game ends); results show a disabled **Next game in N s** countdown (then **Next game soon**) or
  **Match over** instead of Play again, timed by `tournamentNow()` in `net/tournaments.ts`, the server clock measured
  from the latest tournament read's `serverNow`.
  **Final replays:** only final rooms record (`RoomTournamentPolicy.record`, which makes `RoomRound.recordMaxTicks`
  record an unranked round). After each final game, `tournamentReplayRecording` in core keeps the seed, game length,
  both players' settings and inputs (no names or account ids), stored gzip/base64 as `replay:<matchId>:<game>` in
  the tournament partition with the state's 30-day TTL, and `state.replays` lists saved games. Once the final is
  done the bracket view lists them as `replays`, and `GET /tournaments/replay?id&match&game` (exact keys, any shard,
  shared `ReplayReads`) returns the recording with public names and the game result; `tournamentMatchReplay`
  rebuilds the exact War Marathon config for the shared `ReplayViewer` (`tournamentReplay` screen). Recordings are
  versioned by the War Marathon board's public replay version, so a rules bump there retires them. The lobby lists
  the final's games as **Watch game N** while the tournament is shown (up to four hours after its start).
  **Deploys:** tournament rooms are never checkpointed, so the handover coordinator refuses to prepare while
  `busyReason()` reports a running tournament, one within 20 minutes or a match room still open, and `npm run deploy` reads every running
  app's `/tournaments` before and after verification and refuses with the same window (`tournamentDeployBlock`
  in [scripts/handover.mjs](scripts/handover.mjs); a 404 from an older build is not a block). Every catalog lists
  every tournament, so the deploy also passes the `tournamentSlots` it is deploying (`nextHosts`) and refuses in the
  same window when a tournament's current `hostShard` differs from its slot's new host, including a removed shard
  that the deploy no longer probes. Explicit `--cold`
  recovery skips only running apps whose health is already unreadable, since their tournament endpoint cannot
  protect a functioning room; every readable app still gets the normal active/upcoming tournament check. **Browser:** the
  main view shows a Tournament entry (`data-tournament-entry`) after Multiplayer; Offline it stays disabled with its
  title only, like Daily Challenge, and fetches nothing (`OfflineTournamentEntry`). Online it shows a one-line
  local start time and countdown (*Next tournament at 7:00 PM in 2 h 2 min*, `formatClock` in the device's locale and
  time zone) or live status; it is the only way into the lobby screen `tournament`
  ([TournamentScreen.tsx](packages/web/src/app/screens/tournament/TournamentScreen.tsx)), which polls the view
  every 3 seconds while registration is open or running (15 seconds otherwise) and a signed-in `me` every 3 seconds
  from registration onward, including after the finish (failed reads retry after 3 seconds, not the
  15-second idle catalog interval; tournament routes use their own per-IP `tournamentReads` limit, 60 burst and
  4 a second, so lobbies behind one address never drain the shared 1-a-second read budget). Each time card shows
  the hosting Azure region from the trusted static shard map (`region` in `shards.json`, generated from
  `shardLocations` in `infra/deploy.json`), falling back to its shard number for an older map; local launchers emit
  `region: local` and display **Local**. The lobby keeps the chosen tournament selected across a match (so a finished one stays
  shown), auto-joins a ready match once (leaving it
  never pulls the player back), and shows the bracket, entrants and ranking. Below an hour the countdown shows
  seconds (`formatCountdown`), and during the last ten seconds before the start the lobby plays the existing
  `countdownTick` cue once a second and `countdownGo` at zero (`useStartTicks`, one `AudioEngine` with the saved
  sound settings and music held, silent while hidden, never on opening after the start). `me` reports the rating
  saved after each rated match, and the server logs `tournamentReplaySaved` for each recorded final game. No Say presets. EN/FR/JA/RU text is
  in `i18n/tournament.ts`. **Tests:** `net/tournament.test.ts` (schedule, bracket, byes, forfeits, Elo),
  `TournamentService.test.ts`, `CosmosTournamentStore.test.ts`, router cases, `web/net/tournaments.test.ts`,
  `tournamentText.test.ts`, and the slot/deploy-guard cases in `scripts/handover.test.mjs`. The browser suite is
  [e2e/tournament.spec.ts](e2e/tournament.spec.ts): one `@serial` case where two accounts play a 2-0 final a
  guest watches (real pixels at 320px), the Elo result is checked and the guest replays game 1 to its exact
  recorded scores, plus a controller/Offline title-entry
  case and a `@serial` crash case: the test-only `POST /__e2e/tournaments/crash` hook drops the match rooms and their
  sockets without a goodbye (`retireAfterHandoff`), both players rejoin the reopened room by themselves, the series
  stays 1-0 and only the interrupted game is replayed. It is an in-process simulation: it proves the browser path,
  not the lease wait, a real process death or the platform's restart time; the server recovery itself is unit-tested
  (`TournamentService.test.ts` restart, check-in grace, title retry and tick-guard cases). It creates an out-of-schedule tournament through the test-only `POST /__e2e/tournaments` hook installed
  by [e2e/server.ts](e2e/server.ts) (`addTestTournament`); production never installs it. For manual local play,
  `NEONFALL_DEV_TOURNAMENT=<minutes>` (`devTournamentFrom` in `tournaments/config.ts`) opens registration at boot
  for a tournament starting that many minutes later; it is refused with Cosmos, so shards never get one. Balance, 64-player load
  and live Cosmos behaviour are unproven.
- **Co-op (`coop`):** 2-6 players pilot separate active pieces in one shared well, at standard or extended width.
- **Versus (`versus`):** 2-6 independent boards share an initial piece sequence; no garbage attacks.
- **Six-player capacity:** local and online Co-op standard/wide, Versus, War/Powers and Tactics permit six
  human/CPU seats. Team War remains exactly four; spectator capacity remains five. `MAX_PLAYERS` in
  [packages/core/src/engine/constants.ts](packages/core/src/engine/constants.ts) is the shared ceiling;
  `roomPlayerCapacity` selects the effective limit for server admission and summaries. Browser discovery
  validates advertised 2-6 limits with `isRoomPlayerLimit`, requiring exactly four for Team War.
  Reject an online switch to Team War while more than four seats are occupied, without changing readiness, revision or
  membership; the lobby disables that choice. A permitted switch compacts sparse playing IDs in numeric order
  before sending updated joined messages, preserving membership objects, tokens, identity and socket authority.
  Local Team War selection retains its existing four-player setup. Local Play's Positions slots share one grid row for
  up to four players and wrap into three columns for five or six (`manyPositions`), since six cannot fit the 26rem
  setup card; `local setup positions stay inside the card` in [e2e/pilots.spec.ts](e2e/pilots.spec.ts) checks bounds,
  overlap and 44px targets at 320px, 390px and desktop. P5/P6 real-time keyboard defaults are explicitly
  empty, never missing and falling back to P1; use a controller or rebind in Settings. Existing saved controls
  receive missing seat defaults without a settings-version reset. Tactics still uses shared P1 controls.
  Six-player real-time all-human ranking pools into the existing categories, retaining original P1/host ownership,
  CPU/substitution exclusions, frame limits and store budgets. No new partitions or rules revision for unchanged
  one-to-five-player simulations. Protocol 15 introduced the expanded room contract (current version: `NETWORK_PROTOCOL_VERSION`).
  Reuse the five/six-player cases in admission/room/Connection, score/ticket/codec/store, Tactics, bot-host, input/persistence
  and layout tests. Browser coverage in [e2e/pilots.spec.ts](e2e/pilots.spec.ts) checks actual rebound/reordered P5/P6
  input and real pixels in both Co-op widths and War, plus localized short-landscape Architect rails.
  Keep the P6 online reconnect/rematch, fifth/sixth-controller, native-touch owned Hold, full Tactics turn/replay and
  authenticated five/six-human public replay cases in their existing suites. Manual-clock score checks require the
  worker-confirmed pause acknowledgement before resuming held visual inspection; a painted snapshot alone
  need not flush the normal 100ms HUD throttle. No test proves comfortable six-pilot standard Co-op balance.
  A player's own lobby Watch/Play round trip must restore `Players 2 / 6` on both clients; Team War retains its four-seat capacity.
- **War (`versusWar`):** versus with garbage attacks and optional charged-piece powers.
  `Match.routeGarbage` splits each attack evenly among surviving opposing wells, then gives leftover lines
  one each in circular board order starting immediately after the sender and wrapping at the end. With four
  players in ordinary order, P1 starts at P2, P2 at P3, P3 at P4 and P4 at P1. Skip finished wells, not
  disconnected but still-playing opponents; seat/control reassignment follows the configured display order.
  Standard garbage and Dump/on-top garbage split separately. Afflictions still reach every surviving opponent
  whole. There is no rotating counter, random draw or new checkpoint state. Equal one-line attacks from all
  players give each one line; a stronger attacker can still put more pressure on their next neighbor.
  This shared rule covers all seven game modes, locally and online, for 2-6 players and human/CPU seats.
  Ordinary Versus sends no garbage; two-player War, tournament games and Team War have only one opposing well,
  so their routing is unchanged. Co-op and Tactics are unchanged too.
  All boards, including War and Powers, use the shared score rules and public replay versions; a future routing
  change bumps `RULES_REVISIONS.scopes.war`/`.powers`. Upgrade verifiers before clients, and finish old affected
  rounds before a rules-changing handover rather than publishing recordings that mix old and new routing.
  Reuse `routing.test.ts` for real clears by all four senders (normal and Dump), `garbage.test.ts` for
  all-mode/count/sender splits, simultaneous equal attacks, eliminated neighbors, reordered/disconnected targets,
  two-well and ordinary Versus boundaries, `MatchReplay.test.ts` for exact replay/checkpoint continuation, and
  the 39-board version and old-upload/replay rejection cases in `net/leaderboard.test.ts`.
- **Team War (`teamWar`):** local or online 2v2, with exactly two pilots on each standard-width well.
  Marathon, Cosmic, Architect or Chill, normal garbage only, no powers. All-human Marathon/Cosmic/Architect can rank the score owner's team total;
  Chill, CPU matches and CPU-assisted rounds remain unranked. A top-out eliminates the shared team;
  the last standing team wins, and both teams topping out on the same tick is a draw. All CPU difficulties
  are supported, including four-CPU local matches and online matches watched by at least two connected humans.
- **Tactics (playable prototype):** a turn-based, casual shared-well game for 2-6 players. It is a
  **Match type** in both Local Play and the online lobby, the same list as Versus/Co-op/Team War, so local and
  online share one setup UX; there is no separate Tactics menu entry. Local Play is pass-the-phone with optional
  CPU seats (one-player is disabled, and Game length replaces the Game mode picker and
  Positions). It is unranked everywhere. The pure rules are
  in [packages/core/src/engine/tactics.ts](packages/core/src/engine/tactics.ts); it is deliberately separate
  from the 60Hz reducer, `Match` and `MatchHost`, and must not bend their gravity, fixed lock delay, tick input
  budget or replay contracts. Each player is dealt one hold piece in turn order, then a three-piece market from
  the seeded 7-bag. A turn plays **either of the first two** market pieces (`TACTICS_MARKET_CHOICES`), or places
  the hold and keeps the picked market piece in hold: `tacticsPieceFor` rejects any other `pick` as `badPick`, so
  the third market piece is only a **Next** preview. Choosing among all three made blocking free (some harmless piece
  always fit), so players could leave two separate gaps per row forever; forcing the front piece alone left too
  little choice, so two is the compromise. It then applies a
  path of left/right/down/rotation steps from spawn with the shared SRS kicks and no gravity, then hard-drops;
  the market is a queue like the next preview: the used piece leaves, the rest shift up and the refill joins at the
  end. Protocol 16 introduced front-piece-only play, protocol 17 burning and protocol 18 the two-piece market. Steps that fail are rejected, not ignored, and each turn carries the
  current turn index so stale or duplicate submissions cannot apply. Cells store owner seat + 1 in the high
  nibble that real-time play uses for power charges; Tactics has no powers. A cleared line pays 1 point per
  owned cell; the finisher also gets 2/5/8/12 by lines, doubled for a full T-spin, plus 20 for a perfect clear
  (a clear that empties every cell, hidden rows included). **Burning:** a turn with `burn: true` (anything but a
  boolean is `badBurn`) drops the piece the same way, then removes it together with every filled cell sharing a side
  with it (`tacticsBurnTargets`; corners, walls and the floor do not count). Burned cells become gaps, and blocks then
  settle by the **cascade** rule (`burnFalls`/`settleBurn`): any block sharing a side with a gap whose cell below is
  empty falls straight down as far as it can, lowest rows first, and the cell it leaves is a new gap, repeating until
  nothing moves. Pieces are not tracked, so a piece over a gap breaks apart: its blocks with empty space under them
  fall one by one while a block still resting on something stays, even overhanging (the case that prompted the rule:
  a flat J over a burned support keeps only the cell on the solid block). A hanging piece crumbles, each block landing
  as far as it can, never rigidly. Blocks that touch no gap never move, including floating cells that earlier line
  clears left. Keep the column, gap-spanning-piece, crumble and untouched-floating cases in `engine/tactics.test.ts`.
  Pages before `TACTICS_CASCADE_PROTOCOL` (44) used the earlier column-plus-rigid-group falls, so `roomMinimumProtocol`
  raises Tactics rooms to it. Rows the fall completes clear and score
  normally with the burner as finisher, so heat and perfect clears apply; there is never a T-spin. Burns are
  unlimited and may touch nothing (the piece just vanishes). Owners of burned blocks never lose points; every burn costs
  the burner `TACTICS_BURN_COST` (2), unless it **opens a column**: if any column has fewer covered holes
  (`tacticsColumnHoles`) on the final board than before the turn, whether a hole was uncovered or blocks fell into it,
  the burner instead gains `TACTICS_OPEN_BONUS` (5), once per burn however many columns open (`tacticsOpenedColumns`).
  The outcome carries `burn`, the sorted `burned` cells and `opened` (columns opened), and statistics count burns,
  blocks burned, the burner's own burn cost (`burnLoss`) and `columnsOpened`. The preview scores burns
  through the same `scoreTacticsPlacement(state, piece, action)` (`TacticsAction`: `build`, `burn`, `blow`). B, the
  right controller trigger (B7) or the side panel's 44px action button (`data-tactics-action`, labelled with the current
  action) cycle the draft's `action` Build → Blow → Burn → Build (`nextAction`); Hold keeps the choice and
  the swap lock does not apply to it. The renderer outlines a burning ghost in dashed orange, crosses its targets and
  draws an outlined yellow down arrow on every block that would then fall (`draftBurnPreview` in `app/tactics/draft.ts`,
  the core `burnFalls` itself, carried as `TacticsFrame.burnFalling`), live as the piece moves; the help pictures draw
  the same arrows.
  CPUs score every landing of every playable piece as a build, a burn and a blow with the rules' own calculator,
  `scoreTacticsPlacement` (the points preview's scorer), keeping only burns that open a column or whose fall finishes
  a row and blows that move at least one block (see CPUs below).
  **Blowing:** a turn with `blow: true` (a non-boolean, or `blow` together with `burn: true`, is `badBlow`) drops the
  piece, which stays. In every row it covers, the unbroken line of blocks touching it on a side moves one column away
  from the piece, into the gap that ends the line; a line that reaches the wall knocks its wall block out of the well.
  Blocks past a gap never move, a side whose neighbour is empty does not move, and nothing above or below the piece is pushed (`tacticsBlow` in
  `engine/tactics.ts`: `shifts`, `knocked`, the `pushed` grid with the piece locked, and its `falls`). Then the burn
  cascade runs from the cells the push emptied, also dropping any moved block left unsupported (`cascadeFalls`, shared
  with `burnFalls`, whose behaviour is unchanged); the blown piece's own cells crumble like any block. Full rows clear
  with the blower as finisher; a blow is never a T-spin. It costs nothing, pays the hole tax like a build, and pays
  `TACTICS_BLOW_BONUS` (5) when the final well has fewer covered holes than before the turn. The outcome carries `blow`,
  `pushed` (blocks moved, knocked-out ones included), `knocked` and `blowBonus`; statistics count `blows`,
  `blocksPushed`, `blocksKnocked` and `blowBonus`. A blow that moves something animates (`push` stage, then `fall`, then
  any clear, still `TACTICS_ANIMATION_MS`) and sounds `cosmicImpact`; one that moves nothing only locks. The preview
  (`draftBlowPreview`, `TacticsFrame.blow`) outlines the ghost in dashed cyan, puts cyan side arrows on shifted blocks, cyan
  crosses on knocked ones and yellow down arrows on blocks that will fall, drawn where they stand now. CPUs blow (see CPUs below).
  Protocol 45 (`TACTICS_BLOW_PROTOCOL`) introduced it and `roomMinimumProtocol` raises Tactics rooms to it. How to play
  has a **Blow** rule with a Before/After picture (`blow` in `tacticsDiagrams.ts`). Keep the `blowing` cases in
  `engine/tactics.test.ts`, the CPU blow cases in `bot/tactics.test.ts`, the blow parse case in `net/tactics.test.ts`,
  the blow preview/cycle cases in `app/tactics/tactics.test.ts` and the blow animation case in `animation.test.ts`.
  The +5 bonus is an initial playtest constant, not proven balance.
  **Anti-stalling:** a leader blocking with holes used to be free, so three rules make leads contestable.
  The shared **pot** (`TacticsState.pot`, public and on the wire) grows by `TACTICS_POT_PER_TURN` (2) on every turn
  that clears nothing (builds, burns and overflows alike) up to `TACTICS_POT_MAX` (30); the next clearing turn pays
  the whole pot to its finisher (`outcome.potWon`, never heat-multiplied, since heat is always 0 then) and empties it;
  any pot left at the end is lost. The **hole tax** charges a build `TACTICS_HOLE_TAX` (1) per net new covered hole
  (`tacticsCoveredHoles`: empty cells below a column's highest block, hidden rows included), comparing the board
  before the turn with the final board after clears and the danger wipe, so a clear that uncovers old holes can
  cancel it; burns never pay it (`outcome.newHoles`/`holeTax`). All three live in `scoreTacticsPlacement`, so the
  preview, CPUs, server and replays agree. The side panel shows the pot as **+N** (`data-tactics-pot`) under heat,
  status lines announce a won pot, the hole tax and each burn's cost or opening bonus, and results add Pot won, Hole tax,
  Paid to burn (the wire's `burnLoss`) and Columns opened. CPUs add
  the pot to the next player's best reply and reuse `tacticsCoveredHoles` at a lower board weight. Saved local games
  replay their turns under the current rules. Protocol 30 introduced these rules as a hard cutoff. The values are
  initial playtest constants, not proven balance.
  **Turn animation:** every burn and every line clear (`tacticsAnimates`) plays for exactly `TACTICS_ANIMATION_MS`
  (2s) from the board the piece dropped on. The core
  `tacticsAnimationTimeline(before, outcome)` lays out its stages (flame, fall, flash, dissolve, collapse), leaves
  out any where nothing moves (no burn falls, or nothing above the cleared rows) and shares the 2s among the rest
  by fixed weights, so falls and collapses stay quick relative to the flame and flash. An empty burn is therefore a
  2s flame rather than a flame followed by a still board. `tacticsAnimation` in `app/tactics/animation.ts` draws that timeline:
  burned cells and the piece flame out, what they held falls, then cleared rows flash, dissolve and the rest collapses,
  ending on the resulting board (a danger-line wipe then snaps in). It cannot be skipped. `TacticsBoard` runs a frame loop only
  while `TacticsFrame.animated` cells play, then repaints once; no piece or ghost is shown meanwhile. The next turn
  waits for it: locally the hand-over, CPU, steering and results wait (`useTurnAnimation`), and the local turn clock
  does not run; online the server starts the next turn's clock (and a CPU's think time) after the same timeline's
  duration and refuses that seat's turns and drafts until then (a refused turn resends the state); a CPU takeover or a
  reclaim during the wait keeps that start. Clients hold controls until the start that `remainingMs` beyond the 60s
  clock implies, whatever they animate, and animate only a single newly landed turn, not catch-up. Playback animates during forward auto-play
  before the next turn; seeks cancel it. Reduced motion shows no animation and waits for none locally, but the
  online delay still applies. Menu stays available while it plays. How to play's **Tactics** topic (`TacticsTopic`) opens
  with **Screen and controls** ([TacticsScreenGuide.tsx](packages/web/src/app/screens/help/TacticsScreenGuide.tsx)): a
  numbered overview of the table, then one picture and explanation per part (Scores, Turn clock, Shared well, Heat and pot,
  Market and Next, **Build, Blow or Burn**, Holds, Turns left, Menu) and the keyboard/controller/touch controls.
  The action part, outlined as the key one, shows the button cycling Build → Blow → Burn → Build beside the pit as each
  previews. Pictures are inert, `aria-hidden` copies built from the table's own CSS module, `PiecePreview`, `SeatBadge`
  and the real `TacticsRenderer` drawing one scene ([tacticsTour.ts](packages/web/src/app/screens/help/tacticsTour.ts):
  an L whose drop clears the bottom row, scored by `draftAwards`), so they stay localized and offline with no raster
  assets; restyle the table and the guide together. The controls text names default bindings, which `HelpScreen.test.ts`
  pins to `DEFAULT_BINDINGS`, `DEFAULT_PAD_LAYOUT` and `keyCommand`/`padCommand`; change both if bindings change. The
  `pictures each part of the Tactics screen` cases in [e2e/help.spec.ts](e2e/help.spec.ts) check real canvas pixels and
  fit at 320px, 390px and desktop. A **Scoring** subheading then explains cell
  points, the finisher bonus, heat, the pot, the hole tax, the turn clock, the danger line, the burn cost, opening a column, the points preview and tie-breaks, with a worked
  example; `TacticsTopic` interpolates every rules constant (finisher bonus, perfect clear, heat, pot, hole tax, burn cost, opening bonus, clock,
  danger rows and penalty), so retuning them updates the guide in all four locales. The 1-point cell value, a literal
  in `scoreTacticsPlacement`, is fixed text. Each board-related rule has a Before/After picture (`TacticsDiagram`, reusing
  `DiagramFigure` with a strip of seat-badge points under After): a single with mixed owners, a full T-spin double, a
  perfect clear, the heat ×2 worked example (its caption; 12 + 8 cells and 22/8 points come from the scorer), the pot,
  the hole tax (new holes ringed), the danger line (top of the well, rows wiped), a burn that pays its cost, the two
  burn falls under their own **Falling after a burn** rule (`fall`: a J spanning a burned support and a solid block, whose
  cells over the gap fall while the one on the block stays; `hang`: a hanging I crumbling to different heights; both
  open columns) and a burn
  that opens a column (tinted). Retune that rule's text and pictures together with `burnFalls` if burn gravity changes. [tacticsDiagrams.ts](packages/web/src/app/screens/help/tacticsDiagrams.ts) holds only
  the stack (upper case is seat 1, the player taking the turn; lower case seat 2) and the piece, and scores it with the
  real `scoreTacticsPlacement`; `tacticsDiagrams.test.ts` finds each landing among `tacticsPlacements` and requires a
  real `applyTacticsTurn` to give the same awards and grid, so a rules change that breaks a picture fails. Shared **heat** builds momentum:
  a clearing turn multiplies that finisher bonus by `1 + heat / 2` (floored) and then raises heat by one, capped at
  6 (x4); any turn without a clear, including an overflow, resets it to 0. Cell points and penalties never scale.
  The turn clock (always on, with no setup option) gives 20 free seconds, then costs 1 point per 5 seconds and
  force-drops the current draft at 60. A timed turn dropped inside the free 20 seconds earns a fixed +1 speed bonus
  (`tacticsSpeedBonus`); untimed turns never do, so CPU turns are sent as `seconds: 0` to keep them level. The device measures active time (pauses and hand-overs excluded) and the
  turn carries whole `seconds` (0-60; the rules still accept an absent value as untimed, for older saves); `tacticsTimePenalty` applies it in the rules, so
  replays reproduce it and never read a clock. CPU turns are never clocked: they record `seconds: 0`, so they pay no
  time penalty but do earn the fixed speed bonus, unlike a turn with no `seconds` at all. A draining bar under the header (cyan while
  free, amber once it costs points, pulsing magenta in the last 10 seconds, with a notch where free time ends) and
  the header chip show it; the bar keeps its row when idle so the layout never shifts.
  The side panel shows the multiplier and pips, and CPUs price the next player's reply with the heat they inherit.
  **Points preview:** while any piece is shown (the steering player's draft, a CPU's animated path or a watcher's
  relayed ghost) each score chip shows the `+N`/`-N` every player would get if it dropped there, hidden at zero.
  It comes from the core `scoreTacticsPlacement`, which `applyTacticsTurn` itself calls before adding the clock
  terms, so the preview can never drift from the rules; it deliberately excludes the speed bonus and time penalty,
  which the timer chip already shows. It needs only public state (`config`, `grid`, `heat`, `turn`). Keep the
  parity case in `engine/tactics.test.ts`. **Landed points:** in every Tactics game, once a piece locks, each score
  chip shows that turn's real `outcome.awards` as a filled pill (`data-tactics-landed`, accessible "Gained/Lost N
  this turn", hidden at zero), taking precedence over a live preview. `useTurnAnimation`'s `start` sets it beside
  the turn animation and clears it after `landedDuration` (the animation, at least `TACTICS_ANIMATION_MS`, so
  plain locks and reduced motion show it too); `stop` and seeks clear it, and online catch-up never starts it.
  **Advanced** (setup option under **Previews**: Standard play / Advanced, default off) hides the points preview
  chips and the burn crosses, blow push arrows/knock-out crosses and fall arrows for everyone at the table,
  watchers included; the ghost stays, with its dashed burn/blow outline. `draftFrame` in `app/tactics/draft.ts`
  builds the frame (Advanced passes empty `burnTargets`/`blow` lists, which the renderer draws as the outline
  alone) and `chipAwards` picks landed points, a preview or nothing. Once the piece drops, the turn animation
  (every game, not only Advanced) marks each moving block with an arrow via `TacticsAnimatedCell.arrow`: shifted
  and knocked-out blocks point the way they slide during the push stage, blocks that lose support point down
  from the flame or push stage until their fall ends, and blocks collapsing into cleared rows point down while
  they move; settled frames carry none. How to play's Tactics topic has an **Advanced** rule (where to choose it,
  what is hidden, the arrows and points after the drop, Replay). It is presentation only: rules, server
  round, CPUs, turn logs and replays are unchanged, and results **Replay** always shows the full previews. Local
  games keep it in `TacticsLocalGame.advanced` (validated on load; absent means off), through resume, Play again
  and the `localSetup` navigation hint (`tacticsAdvanced`); online rooms carry `RoomSettings.tactics.advanced`
  (host-only lobby choice that clears readiness; omitted when off; shown as Advanced in the public directory),
  added without a room minimum protocol, so an older admitted page would still show previews. A modified client
  can compute previews anyway, so Advanced is an honour setting. Keep the `Tactics Advanced previews` cases in
  `app/tactics/tactics.test.ts`, the Advanced cases in `Room.test.ts`, the saved-game case, and the browser cases
  `Advanced hides the points and blow previews` in [e2e/tactics.spec.ts](e2e/tactics.spec.ts) (cyan pixels lower
  than standard play, no delta chips, fall-arrow pixels during the animation above the settled board's, landed chips
  after the drop), the arrow assertions in `animation.test.ts`, the Advanced rule checks in `HelpScreen.test.ts` and
  the `explains Tactics scoring` help case, and the Advanced lobby steps in the online
  Tactics case of [e2e/online.spec.ts](e2e/online.spec.ts). Score chips and results standings show a seat-coloured **seat badge**
  (1-6) matching the numbers printed on that player's cells. Every player keeps their own hold (`holds[seat]`);
  the side panel shows Heat, Pot, Market, Next and the action button, then one **Holds** list (`HoldList`,
  `data-tactics-hold`) of every seat's badge and piece in seat order, which never changes. Only the current seat's
  row is lit in its seat colour (`aria-current`) and is the 44px `Hold: X` button; every row keeps the same size so the
  highlight moves without shifting the panel. There is no bag preview (the public `bagRemaining` still feeds Ace CPUs).
  **Turn start:** watchers see the first market piece at spawn, which is where the steering
  device starts its draft, until a relayed draft for that turn arrives (`watchedDraft`); CPU think time shows the
  same default. The local seat's own submitted piece is not redrawn at spawn while its turn awaits the server.
  **Playback:** results offer **Replay**, locally and online, rebuilt by `tacticsHistory(config, turns)` (every
  state plus outcome, or null for a rejected log). `TacticsPlayback` reuses `TacticsTable` with a footer toolbar
  (Previous/Pause-Resume/Next turn and a turn slider, 44px targets) and the header Results button to return.
  It auto-plays each turn's path at the CPU pace (`cpuStepMs`, shared with online CPU animation), pausing on
  each spawn; reduced motion jumps to landings, a hidden tab pauses, seeks pause, and landing cues sound only
  during forward auto-play. Online, `tacticsState.replay` (`{ config, turns }` with the seed) is sent **only once
  the round reaches results**, never during play, since the seed reveals the bag; each round draws a fresh seed.
  Clients validate it with `parseTacticsReplay` and disable Replay when it is missing or invalid (for example
  from an older server), so no protocol bump is needed. Local playback uses the in-memory turn log; nothing is
  archived. **Well depth:** Tactics plays on its own `TACTICS_BOARD`, not the 20-row standard well: the
  `TACTICS_DANGER_ROWS` (4) start area where pieces enter, over a pit of `TACTICS_PIT_ROWS` (6) rows, so the visible
  well is 10 rows (10x30 grid with the usual 20 hidden rows; `visibleTop` stays 20, so spawns are unchanged). The
  board, CPUs, renderer, touch spacing, animations and help pictures all read the grid's own dimensions; keep it that
  way rather than assuming 20 rows. With no gravity a piece can rest partly in the hidden rows: an I rotated at spawn
  stands one row above `visibleTop`. The renderer and touch spacing therefore reserve `TACTICS_HEADROOM_ROWS` (1)
  unfilled row above the well (in `render/TacticsRenderer.ts`) and draw piece, ghost and animated cells there, so the
  piece is never cut off; height-limited layouts (iPad landscape, desktop) get cells about a tenth smaller. Keep the
  `an I rotated at spawn is drawn whole` case in [e2e/tactics.spec.ts](e2e/tactics.spec.ts), which fails with no
  headroom. With so shallow a pit a clear that pokes into the start area can be worth its
  penalty, so the hard-CPU bot test only forbids overflows that lose points. The wire view carries only `cells`, so
  `decodeTacticsView` picks the board from their count (`tacticsBoardForCells`): 300 for the shallow pit, 400 for a
  legacy round. Pages before `TACTICS_SHALLOW_PIT_PROTOCOL` (41) decode only 400 cells, so `roomMinimumProtocol`
  raises Tactics rooms to it (and now to the later `TACTICS_CASCADE_PROTOCOL`): older pages cannot join, be listed or switch a room to Tactics. A round checkpointed on
  the old 20-row well (`isTacticsBoard` accepts both) keeps that board through a handover, computes its statistics on
  it (`tacticsGameStats`' `board`) and sends no replay, since clients rebuild replays on the current board; its
  members keep their seats and may resume on their older page (`retainedMemberMinimumProtocol`, and Connection's
  floor never exceeds a resuming seat's own version), but `startTactics` refuses another round until every human
  is at the room minimum. Since `MIN_NETWORK_PROTOCOL_VERSION` reached 41 no older page is admitted: a checkpoint
  holding one is refused like any member below the minimum, so the older-page branches are unreachable, and the
  legacy-handover case in `TacticsRound.test.ts` resumes on current pages and checks the next round uses the shallow
  pit (it still exercises the older-page path whenever a lower range is admitted). Keep the shallow-pit case in `engine/tactics.test.ts`, the legacy decode case in
  `net/tactics.test.ts` and the room-minimum and legacy-handover cases in `TacticsRound.test.ts`. After clears, any cell in
  the hidden rows or the top four visible rows costs the placer 10 points and wipes those rows; nobody is
  eliminated. The game ends after a fixed number of pieces per player; standings rank by score, then
  finisher lines, sharing tied ranks. `applyTacticsTurn` never modifies its input, and a game or replay is
  exactly its config plus ordered turn log. `tacticsPlacements` enumerates every distinct reachable landing
  with a shortest path, tracking T-spin arrival, for validation helpers and the Tactics CPUs. Keep
  [packages/core/src/engine/tactics.test.ts](packages/core/src/engine/tactics.test.ts) covering dealing,
  rejections, purity, ownership scoring, the T-spin double, overflow, bag remainder, standings, path legality,
  burn targets, falls, burn-completed clears, empty burns, the pot's growth/cap/payout, the hole tax (covering, flat,
  burn-exempt and clear-cancelled cases), the burn cost and opening bonus (uncovered, filled-by-fall and multi-column
  cases) and whole-game replay. Point values and the danger rule are initial constants, not proven balance.
  CPUs use [packages/core/src/bot/tactics.ts](packages/core/src/bot/tactics.ts): deterministic per state and tier.
  Every candidate is one landing of one playable piece (both playable market pieces, with and without Hold) played as
  a build, a burn or a blow and scored by `scoreTacticsPlacement`, the same calculator as the points preview, so its
  points include the burn cost or opening bonus, the blow bonus, hole tax, pot, heat and danger-line penalty; a full
  `applyTacticsTurn` runs only for lookahead candidates and the final choice. Burns that neither open a column nor
  finish a row, and blows that push nothing, are never candidates. **Hard and Ace** (`search`) play to finish ahead
  of every other player: a candidate is worth the CPU's lead over the strongest opponent (`lead`, total score minus
  the best other total) after `lookaheadValue` plays it forward on a bag-free `Sim` (config, grid, heat, pot, turn)
  through `scoreTacticsPlacement`. Opponents answer with their best move (by net points) only while both their
  playable pieces are visible, so in practice only the next player, from the two market pieces this turn leaves and
  their hold; the CPU's own next turn (from its hold and the market piece left, at `FOLLOW_UP_WEIGHT` 0.5) counts
  only when it comes straight after, so with two players. Unseen refills are never guessed: simulating later players
  from guesses, or assuming every type the bag can still deal, measured weaker. They review the top moves by
  immediate lead (Hard 4, Ace 8; ties by board penalty, then order); reviewing more measured weaker, since the
  forward play is an estimate. Measured over 24 seeded games: Ace beat Hard 20-4 (two players) and 18-6 (four),
  Hard beat Normal 20-4 and 15-9, against a greedy max-points player Hard won 17/24 and Ace 23/24 with two players;
  Ace takes about 37ms a turn with two players (at most 76) and 23ms with four or six, Hard 22/14ms.
  **Easy and Normal** keep the weighted score: net points plus shared-board health, minus a fixed `BURN_COST` (twice
  the piece's four cells) for burns and `OWN_KNOCK_COST` (2) per own block a blow knocks out, with Normal
  subtracting the next player's best straight-drop reply from the pieces they can see; they draw among their top few
  (Easy 6, Normal 3) with an RNG seeded from the match seed and turn index, about 3-4ms a turn. Every tier blows on
  roughly 40-55% of turns and almost never burns, since a blow that uncovers holes pays the same +5 as an opening
  burn without discarding the piece. These are initial tuning, not proven balance. Online, the runner page's
  `BotRunnerSession.tactics` forwards `burn` or `blow` in `botTacticsTurn`.
  Keep, in `bot/tactics.test.ts`, the beats-a-greedy-player case (Hard at least 7 and Ace 11 of 12 two-player games
  against an in-test player taking the most net points every turn), the hidden-bag-order case for Hard and Ace, and
  the no-op-blow, opening-only burn and own-knock cases; the runner blow case in `net/botRunner.test.ts`; and the CPU
  blow landing case in `TacticsRound.test.ts`. With no legal placement the CPU returns a straight
  drop rather than throwing, and a local CPU turn the rules reject falls back to that drop so a seat never stalls.
  The web UI lives in [packages/web/src/app/tactics/](packages/web/src/app/tactics/) (table, input mapping,
  steering draft, device-local save under `neonfall.tactics.local`, replayed on load) and
  [packages/web/src/app/screens/tactics/](packages/web/src/app/screens/tactics/) (local and online game). Positioning is
  local to the device; only the final turn is applied. The draft path stays within `TACTICS_MAX_PATH` (128) however
  long a player steers: `stepDraft` in `app/tactics/draft.ts` cuts the path back whenever the piece returns to an
  earlier exact state (position, rotation, projected orientation, `rotatedLast`, `kickIndex`), and rebuilds a
  shortest path by search if a loop-free path still reaches the limit. Simply refusing steps at the limit froze the
  piece after about 128 rapid left-right swipes; keep the `endless left-right wiggling` case in `tactics.test.ts`.
  Every turn starts on the front market piece. The side panel's
  **Market** shows the two playable pieces as 44px buttons (`data-tactics-market`, `aria-pressed` on the choice);
  1/2 (and Numpad 1/2), a tap or the left trigger (B6, cycling) pick one, and a pick always plays that market piece
  rather than the hold. Hold swaps at once as in the normal game: the picked piece shows in the current seat's hold and leaves the
  Market (a dashed slot awaits the refill), and Hold again swaps back. The third piece is a read-only **Next** list.
  One shared control set (seat one's keys, any controller,
  and the normal game's touch gestures on the board, using the saved drag/flick/tap settings) steers whoever's
  turn it is. **Never re-implement input per mode:** the board drives the real-time `TouchControls`/`useTouchControls`
  recognizer (a sideways drag that arcs upward is not a flick; a hand-rolled one dropped pieces mid-slide), and
  `TacticsControls` in `app/tactics/tacticsControls.ts` feeds keys and pads through a seat-one `KeyboardRouter`, so held
  moves follow the saved auto shift delay/speed and Hold to slide, the stick waits for centre after each turn as in the
  normal game (`GamepadSteering`), and held Down steps at the level-1 soft drop speed. Animation frames stand in for
  simulation ticks, at most three per frame; every turn change, blur or overlay releases held input. Any pad answers as
  seat one's: the pad last pressed stays in charge until another presses while it is idle. The action switch, the picks and Escape
  stay Tactics extras outside the shared layout. They are listed in `TACTICS_FIXED_CONTROLS` (`tacticsInput.ts`: B or
  RT for Build/Blow/Burn, 1/2 or LT for the market), which Settings > Controls shows read-only under **Tactics
  controls** (`data-tactics-controls`, plain text slots, no buttons); a unit case checks every listed key and button
  maps to its command, and the help.spec Settings case checks the rows at 320px, 390px and desktop. The table's controller scope uses gameplay priority 0, so overlays and menus always outrank it, and
  while nobody on the device is steering only Menu claims its key. **Swap lock:** the piece can be changed (Hold or
  a market pick) only while some cell of it is above the danger line (`canSwap` in `app/tactics/draft.ts`); once every
  cell is below, Hold and the market are ignored and their buttons disabled. There is no Start over, since pieces cannot
  move back up. This is a steering rule only: a turn is still pick plus path, so rules, server, CPUs and replays are
  unchanged, and a modified client gains nothing. A skippable
  hand-over screen always precedes each human turn when two or more humans play (no setup option). Results show the winner or draw,
  standings and per-player statistics derived from the turn log (lines, clears, best turn, T-spins, perfect clears,
  speed bonus, time lost, danger-line crossings, hottest heat, burns, blocks burned, pot won, hole tax, paid to burn, columns opened), opening on the statistics panel rather than Play again. See the board
  hides them for review and a header Results button reopens them; Play again rotates the first player. **Opening
  seat:** every game started from setup draws `firstPlayer` at random (locally `randomFirstPlayer`; online the room's
  `randomInt` draws it for every round, rematches included), and local Play again then rotates it by one seat, so the
  host does not always start; seat numbers and turn direction keep the lobby/setup order. E2E
  cases read the opener from the first hand-over or status instead of assuming P1 or the host; the local CPU case
  pins an odd `crypto.getRandomValues` draw so the CPU opens, and both online pages draw real pixels because either
  can be the watcher. Unit coverage: `randomFirstPlayer` range/every-seat cases, saved-game `firstPlayer`, and
  the round's draw over exactly the playing seats in `TacticsRound.test.ts`. Cells keep their normal tetromino
  colours; every locked and active cell shows its owner's seat number (1-6), outlined for contrast, so the number
  is the ownership cue and never relies on colour vision; keep it when restyling cells. Numbers are omitted below a
  12px cell, where they would be unreadable (for example very short landscape windows), so colour is then the only cue. The board paints through the backend-neutral
  [packages/web/src/render/TacticsRenderer.ts](packages/web/src/render/TacticsRenderer.ts) only when state
  changes, with no frame loop except while a turn animation plays; cells and ghosts reuse the normal game's baked `glowSprites`, rebaked only when the
  cell size changes, so there is no per-draw `shadowBlur`. Behind it, the shared floating-piece background animation runs on
  its own canvas through `createBackdrop` (reusing `BackgroundView`, static under reduced motion), matching the
  other modes. **Reuse the shared in-game UI rather than rebuilding it for Tactics:** local pause is the shared
  `PauseOverlay` (Resume, Restart, Quit to menu, and the same Music/Sound effects switches, saved to settings), online
  uses `OnlineMenuOverlay` and `LeaveOverlay`, and the hand-over and results cards use the `hud/Overlay.module.css`
  backdrop, card, title and button classes, rendered as `TacticsTable` children so they cover the table. The header's
  top-right control is the same 76x44 text **Menu** button as other game screens (never an icon), becoming a cyan
  **Results** while reviewing a finished board. Missing
  audio switches on a bespoke Tactics pause card were exactly the drift this avoids. Music and cues come from
  `useTacticsAudio`, one `AudioEngine` per table with the saved audio settings: lock, clear, four-line/perfect
  (`fourLineClear`), hold and burn (`cosmicImpact`), with music held while paused or the window is away. Online plays each landed turn once and
  stays silent for the first catch-up state; its menu never pauses the music.
  Five-player Tactics uses 10 pieces each for Standard, 5 for Quick and 20 for Long; six-player games use 8, 4 and 16.
  Smaller rosters retain their existing counts. All six owners fit the existing cell nibble; holds/turns/replays include every seat.
  **Online Tactics** (introduced in room protocol 13; current version: `NETWORK_PROTOCOL_VERSION`) marks a room with the optional `RoomSettings.tactics: { length, advanced? }`; its
  real-time fields are then placeholders (`versus`/`marathon`) that never reach a match, and room eligibility is
  always unranked. The lobby keeps its roster, readiness, CPUs, spectators, Say and Start rules (at least two
  playing seats), showing Game length instead of Game mode; public listings report a `tactics` room type.
  [packages/server/src/rooms/TacticsRound.ts](packages/server/src/rooms/TacticsRound.ts) is the authoritative
  round beside, not inside, `RoomRound`: only the current seat's connected human may submit, the server measures
  whole seconds itself (clients never send `seconds`), and every online turn is timed. The round broadcasts
  `tacticsState` (encoded view, seats, remaining turn time, last outcome, final stats), and relays the steering
  player's legal `tacticsDraft` to everyone else as a live ghost (clients throttle drafts to about eight a second;
  the server drops drafts under 100ms apart and checks the match ID before charging the input window).
  After 60 seconds plus a 750ms grace the last valid draft drops, falling back to the first market piece at spawn.
  A rejected turn from the current seat resends it the current state (at most every 100ms), which re-enables its
  controls; other rejected turns, including any during results, get the cheap `staleRound` error.
  CPU seats think for 900ms, announce their whole path as a draft for clients to animate, then land it. The shard never
  searches for that move: the room's bot runner page (see **Bot runners**) answers `tacticsState` with a
  `botTacticsTurn` for the CPU seat whose turn it is, which `TacticsRound.acceptCpuTurn` checks with `applyTacticsTurn`
  and holds until the think time ends (a late answer is shown at once). The browser plans from public state only:
  `tacticsStateFromView` rebuilds a state from the view, shuffling the public sorted `bagRemaining` with a local seed,
  so the move matches what the shard would accept but the hidden refill order stays unknown. With no runner the
  turn clock eventually drops the default piece at 60 seconds plus grace, like an idle human. Absent humans
  get a Normal CPU after the usual takeover delay (marking the round bot-assisted) and reclaim their seat on return;
  reclaiming the current turn discards the CPU's draft and restarts the turn clock (never before a pending animation wait ends). Every presence or substitution
  change republishes `tacticsState`, so clients show who is away and who a CPU is covering.
  Results reuse the room's results phase: the host returns everyone to the lobby. Online Tactics saves no rejoin
  ticket, local record or archived replay. [packages/web/src/app/screens/tactics/RemoteTacticsScreen.tsx](packages/web/src/app/screens/tactics/RemoteTacticsScreen.tsx)
  renders it with the same `TacticsTable`, and its menu never pauses the game. **In-game Say:** the lobby's presets
  also work during an online Tactics round, playing or results (see Lobby presets). The side panel ends with a 44px
  **Say** button (`data-tactics-say`) in its own row under the scrolling panel, so it never covers the panel's last
  lines, and the online Match menu adds **Say** (`data-online-say`, controller reach) between Back and Leave; both
  open the shared `FeedbackChooser`. The header stays scores plus Menu only. A seat's message is a bubble under its
  score chip (`data-tactics-say-bubble`, edge-aligned for the first and last chips); a watcher's is a centred
  "Name (watching): message" bubble under the header. `useSayLanes` in `TacticsTable` measures the bubbles after
  layout and drops any that would overlap an earlier one into a lower lane, so six narrow chips at 320px stay
  readable; bubbles may briefly cover the time bar and status line. `tacticsSays` in `app/tactics/tacticsSay.ts` maps
  messages to seats or watchers. Local Tactics and replays offer no Say. Keep `tacticsSay.test.ts`, the Say menu case in
  `Overlay.test.ts`, the Tactics Say cases in `TacticsRound.test.ts` and `RemoteSession.test.ts`, and the
  `online Tactics Say presets` case in [e2e/online.spec.ts](e2e/online.spec.ts) (side-panel tap at 320px, keyboard
  menu path at desktop, bubbles inside the viewport, cooldown, no turn taken).
  **Tactics tests:** rules and CPU in `engine/tactics.test.ts` and `bot/tactics.test.ts` (including the per-tier
  seeded draw and the straight-drop fallback, plus `scoreTacticsPlacement` parity and `tacticsHistory`); wire
  parsing, including `parseTacticsReplay`, in `net/tactics.test.ts`; the server round through real
  `Connection`s in [packages/server/src/rooms/TacticsRound.test.ts](packages/server/src/rooms/TacticsRound.test.ts)
  (authority, draft relay and its 100ms bound, resends, auto-drop, CPU announce-then-land, burns and the clock
  starting after the animation timeline, substitution/return,
  catch-up, results, and the replay absent before results and present on catch-up); drafts, the watcher default,
  points preview, playback positions, controls and the device save in `app/tactics/tactics.test.ts`; the turn
  animation's start, fall and final frames against the resulting board, and its fixed length when nothing falls, in
  `app/tactics/animation.test.ts` (the stage layout itself in `engine/tactics.test.ts`). Browser coverage is
  kept in the existing short cases: [e2e/tactics.spec.ts](e2e/tactics.spec.ts) plays full two-, five- and six-player
  quick pass-the-phone games at 320px with real board pixels, burns once (toggle, ghost pixels, the animation
  repainting on its own before the hand-over), checks the fixed-order Holds list and its moving highlight, reviews results and steps the
  Replay slider to the final scores, and drives the auto-drop with the
  fixture clock (`page.clock.fastForward`) before a reload/resume; one case each in `online.spec.ts` (the default
  piece before any input, live ghost pixels, alternating turns, a watcher's Replay, back to lobby), `gamepad.spec.ts` (hand-over Confirm, hold, pause ownership) and
  `touch.spec.ts` (hold tap, tap rotate, flick drop). The touch case pins the deal through `crypto.getRandomValues`
  so P1's held piece is never an O: rotating an O changes no pixels, which failed about one run in seven. Board state has no test hook: assert through the DOM
  (`data-tactics-status`, Turns left, scores) and `tacticsBoardDigest` in [e2e/harness.ts](e2e/harness.ts). Prefer
  new unit cases over new browser cases; the online server clock cannot be accelerated, so its timeouts stay unit-tested.
- **Party Mode (playable prototype):** a private online party of up to 50 guests or accounts
  (`PARTY_MAX_MEMBERS`) that runs **events**, each turning the party into games. Unranked everywhere; nothing is
  stored. Pure rules are in [packages/core/src/net/party.ts](packages/core/src/net/party.ts): settings coherence
  (`parsePartySettings`, `partyGamesFor`: `teams` `solo` offers Versus/War/War with Powers/Tactics at 2-6 players
  per game, `pairs` only Team War at 4 seats with Marathon/Cosmic/Architect/Chill, `coop` Co-op or Co-op Wide in any
  room mode with 2-6 players per team; the browser offers exactly these and the server rejects anything else),
  random entrants, Team War pairs (an odd member gets a CPU partner) and balanced co-op teams, a single-elimination
  bracket for any number of sides per game (`createBracket`, winner advances, byes skip a game), circle-method
  round robin (head to head only: `roundRobinAllowed`, 2 players per game alone or any team size), random manual dispatch, best-of-N series (`recordPartyGame`: first to
  `ceil(N/2)` game wins, draws replay, after `2N` games most wins then score) and standings (`applyStandings`: every
  game counts, the winning side's members +1 win, every other human +1 loss, own score added, Team War teammates both
  credited with their own contribution). A CPU never wins: the side of the best-placed human wins (`partyGameWinner`).
  **Co-op teams:** each co-op side plays in its own room (`matchRooms` returns one room per side, CPUs filling a short
  team), every room of a match starts together on one shared seed so teams get the same deal, and the game is
  recorded once all of them finish. Teams rank by `rankTeamResults`: score, or in Sprint the goal reached first by
  time, then lines and score; every member gets the team's placement and the team's score. Manual co-op is a score
  attack: all teams (at least two; a team may be one member plus CPUs) are sides of one match, and Add a game is
  refused. Bracket and round robin pit two teams per match. Identical play on the shared deal draws and is replayed
  until the `2N` cap, after which the first side advances; such a series records no win for anyone, since draws never
  reach the standings.
  Standings are committed when a series ends, so a cancelled event's unfinished series count nothing.
  **Server:** [packages/server/src/parties/PartyService.ts](packages/server/src/parties/PartyService.ts) keeps parties
  in memory (`MAX_PARTIES` 64 per shard). Party state travels over HTTP, not the room socket: `POST /parties`,
  `/parties/join`, `/parties/poll`, `/parties/command`, `/parties/leave` in the router, with the bearer member token in
  the `X-Party-Token` header (never a URL), guests identified by `X-Device-Id` plus an Anon tag and accounts by
  their session. Payloads are hand-validated in core (`parsePartyCommand`, `isPartyView`) and are **not yet in the
  OpenAPI contract**. Polls are about once a second per member under their own `partyRequests` limiter (200 burst,
  50 a second per address, since a party often shares one), the preflight is cached 600 seconds, party routes set
  their own `Access-Control-Allow-Headers` after the auth CORS call (which would otherwise drop the party headers),
  and successful polls write no access-log line. Party codes come from `RoomRegistry.reserveCode()`, the same space
  as rooms, so join-by-code and `?join=` invites try `/parties/join` first and fall back to a room on 404. The host's
  poll is the presence lease: 60 seconds without one, or the host leaving, closes the party and every game; other
  members silent for 10 minutes are dropped. **Games** run in managed child rooms (`registry.createPartyRoom`,
  `RoomPartyPolicy`): hostless, never swept or closed for being empty, settings fixed by the party, every seat
  created before anyone arrives (absent humans as disconnected members, CPUs filling the rest at the party's tier),
  spectators up to the party size; every game of a series gets fresh rooms. `Connection.joinParty`
  gives the seat whose `clientId` is the member's identity (account owner or guest device id) or whose resume token
  matches, otherwise a watcher's place, so the browser uses a plain join. A game starts when every seat is claimed,
  or after 30 seconds (10 for later series games); absent seats then get a Normal CPU stand-in at once
  (`RoomRound` `substitutes: true`, for party rounds only, so ordinary Versus/War still never substitute) and reclaim
  it on arrival. CPU moves still need a bot runner page in that room; with none they idle. Results reach the party
  through `startPartyGame`'s finish callback (per-seat `rank`/`score` from the outcome; Team War ranks are team ranks)
  and, for Tactics, `startPartyTactics`' callback with `TacticsRound.finalStandings`. Scheduling keeps every member in
  at most one active game: Sequential opens one match at a time (including all of a co-op match's team rooms, which
  start together on one deal), Parallel opens every ready match whose members are free. A manual event holds at most
  `PARTY_MAX_MANUAL_GAMES` (100) games, added games included, and manual co-op teams must not share a member.
  Removing a member also revokes them in every open party room (`Room.revokePartyIdentity`): their sockets lose
  authority, a watcher leaves, a seat stays for its CPU stand-in, and the party's live blocklist
  (`RoomPartyPolicy.blocked`) refuses their identity or resume token as a player or watcher, here and in later games. **Lobby break:** the host picks a break per event (`breakSeconds` in the event request, `PARTY_BREAKS` 5/10/20/30/60,
  default `DEFAULT_PARTY_BREAK` 20; the server rejects any other value). After every game its room shows the results
  for `resultsMs` (6 s, never longer than the break), then closes with `roomNotFound` ("Back to the party for a short
  break."), so every player is back in the party lobby. The next game of a series opens in fresh rooms when the break
  ends (`runner.nextGameAt`), and every member who just played rests (`Party.restUntil`) before any other match opens
  for them; One game at a time also pauses the whole party (`pauseUntil`), and only the next match in line counts down.
  A new event starts at once. `event.nextGameAt` carries each break's end for series and waiting matches alike. The
  waits are `PARTY_TIMINGS` (first game 30 s, later series games 10 s, results 6 s), injectable through
  `PartyServiceDeps.timings`; `main.ts` reads the test-only global `__neonfallE2EPartyTimings`, which only
  [e2e/server.ts](e2e/server.ts) sets (8/5/3 seconds), so production never shortens them.
  **Handover:** parties are not checkpointed in the prototype. `RoomRegistry.onBeforeFreeze` closes every party and
  its rooms before a freeze, so a deploy ends live parties (members return to Online Play and the leaderboard is
  lost) instead of blocking the handover. **Browser:** `usePartySession` in [packages/web/src/app/party/](packages/web/src/app/party/)
  is owned by `App`, polls while Online (keeping the lease in session storage) and keeps polling during games.
  The **Multiplayer** menu lists **Party** after Local and Online (`data-party-entry`, disabled Offline like Online):
  one tap creates the party and opens it, or, while this tab still holds one, the entry reads **Back to party**
  ("Party CODE is still open."). Creation errors show under the entries; Host a room no longer offers parties,
  and joining one stays on Online Play (code entry, invites and its **Back to party**). Closing the party returns
  to the menu it was opened from. The title `.mode` hover glow applies to enabled entries only. [PartyScreen](packages/web/src/app/screens/party/PartyScreen.tsx)
  shows the code and invite link, Say presets, the running event (stages, sides, series wins, Watch/Play), the party
  leaderboard, members (host can remove) and, for the host between events, the coherent setup and the event setup
  (format, One game at a time / All games at once, best of 1/3/5, **Break between games**, manual per-member game choice with **Auto
  dispatch**; a running manual event can add games). `App` joins the member's game as soon as it opens and, in a
  one-at-a-time event, idle members watch it; a room left on purpose is never re-joined automatically. The game
  screen shows series progress through the tournament results path (`partyRoomProgress`: Next game in N s / Match over).
  During a break the lobby opens with the break card (`data-party-break`, chosen by `partyBreak`: the viewer's own
  match first, else the first break while they have no game): a countdown, the series score per side (best of 3/5),
  co-op team scores and the last game's winner, ticking four times a second between polls.
  The view's `event.rooms` lists every room code of a match (one per co-op team); co-op shows each team's latest
  result with its own Watch/Play button. Every setup and event select shares one width (`min(11rem, 58%)`), so the
  card reads as one aligned column at any label or value length; long values ellipsize inside the select. Strings are in `i18n/party.ts` (EN/FR/JA/RU). Several guest tabs in one browser share a device id and therefore
  one member: playtest with separate browser profiles. Local playtests may raise `WS_MAX_CONNECTIONS_PER_IP`.
  **Tests:** rules in [packages/core/src/net/party.test.ts](packages/core/src/net/party.test.ts) (settings coherence
  per team choice, requests, entrants/dispatch, brackets with byes, round robin, manual and co-op score attack rooms,
  `rankTeamResults`, winners, series caps, standings, view shapes); the service through real rooms, `Connection`s and
  manual clocks in [packages/server/src/parties/PartyService.test.ts](packages/server/src/parties/PartyService.test.ts)
  (membership, host lease and member expiry, Say cooldown, kick, refusals, seat reservation and CPU stand-ins, Auto
  dispatch, parallel/sequential scheduling, lobby breaks (rooms closing after the results, fresh rooms at the break's
  end, rested members, a short break capping the results), series and draws, Team War pairs, co-op wells on one seed, Tactics,
  cancel and close); the HTTP routes in the `party routes` block of `router.test.ts` (token header, 403/404/415/429,
  handover refusal, preflight headers); browser helpers in `app/party/partyView.test.ts`. Browser coverage is
  [e2e/party.spec.ts](e2e/party.spec.ts), all `@serial`: setup coherence for every team choice and the four-member
  unlock (option `disabled` read as a JS property, since `toBeDisabled` ignores `<option>`), Say, removal, cancel and
  close, and the break choice; manual War with Powers via an invite link with Auto dispatch, an added game and a stand-in;
  a sequential round robin with watchers, then a five-member War bracket with byes; a co-op score attack of three-player
  teams topped up by CPUs, a Co-op Wide bracket and a co-op round robin; Team War with a lone member's CPU partner, a
  round robin of pairs and a best of three whose lobby break (countdown, series score, last game) is checked on every
  page; a quick Tactics game; a controller reaching Party from Local and Online and creating one; every other game mode (Sprint, Ultra, Blitz, Cosmic, Architect, Chill at level 3, read
  from the snapshot); a best-of-five free-for-all of four with an Easy CPU fill seat; and Watch, Leave match then
  **Play your game**, and a reload back through the Multiplayer menu's **Back to party** to the same seat. The Offline
  connectivity case checks the entry is disabled. Cases set the shortest break. Extra members join through the API only and never open
  their game, so a CPU stand-in plays (and wins) for them. `playEvent` reads the party with a page's own token and
  tops out every weaker side, so winners are deterministic; co-op droppers shift right by team (a first pilot spawns
  at the left wall) and the second team also rotates each piece, because identical stacks on the shared deal draw:
  a shift alone only translates the stack, and two equal scores (228 each) once drew a whole series to its cap, which
  credits nobody. The co-op case therefore derives each member's expected game count from the decided games. Where a survivor plays on (Sprint, Ultra,
  Blitz, or a CPU fill seat that outlasts everyone) the strongest tops out last (`Dropper.after`), and Sprint/Ultra/
  Blitz winners are checked for existence only, since lines or score decide them. Not covered in the browser: Tactics
  Standard/Long, co-op team sizes 4-6, and controller/touch input on the party screen.
  **Not yet done (Phase 2):** contract/OpenAPI entries, handover checkpoints, load
  measurement, How to play topic, gamepad-specific navigation tuning of the setup selects.
- Match construction and seat ordering belong in [packages/core/src/game/MatchFactory.ts](packages/core/src/game/MatchFactory.ts).
  Use its factories rather than assembling subtly different configurations in screens or services.
- Gameplay includes 7-bag piece generation, SRS rotation with optional stable S/Z/I alignment, hold, next previews,
  ghost pieces, soft/hard drops, T-spins, combos, and back-to-back scoring. Power definitions live in
  [packages/core/src/engine/powers.ts](packages/core/src/engine/powers.ts).
- Multiplayer supports human and CPU seats, including bot-only local matches. Bot tiers are Easy, Normal, Hard,
  and Ace; solo ignores bot configuration. Online rooms support lobbies, spectators, reconnects, and rematches.
  Starting an online round requires at least two connected humans across players and spectators; CPUs and
  disconnected members do not count. Keep the shared `canStartRoomRound` rule authoritative for both the server
  and lobby Start button, alongside existing playing-seat and readiness requirements. One player plus a human
  spectator can start; a lone human with CPUs cannot. This start gate does not stop an already running round.
  Among real-time rounds, only online Co-op (standard/wide) and Team War temporarily assign a Normal CPU to an
  absent human (`allowsSubstituteBots`); online Tactics substitutes separately inside `TacticsRound`.
  Versus/War/Powers never substitute an opponent; unattended boards continue under gravity without revival.
  These are ordinary-room rules. Managed Party Mode game rooms are the deliberate exception (see Party Mode): the
  party starts them after its attendance wait without this start gate, gives every real-time variant a stand-in
  (`RoomRound` `substitutes: true`), keeps no ten-minute rejoin deadline and never closes when everyone leaves.
- **Bot runners (online CPU work runs in players' browsers):** the shard never searches for a CPU move. Online, the
  expensive placement search for every configured CPU, every Co-op/Team War stand-in and every Tactics CPU runs in one
  member's browser, in a dedicated worker ([packages/web/src/worker/botWorker.ts](packages/web/src/worker/botWorker.ts),
  managed by `BrowserBotRunner` in [packages/web/src/net/botRunner.ts](packages/web/src/net/botRunner.ts)), and only
  the answer travels. Real-time bots are split: the browser's `SeatPlanner`
  ([packages/core/src/bot/remote.ts](packages/core/src/bot/remote.ts)) sends one `botPlan` (`{generation, placement}`)
  per piece, again only when the public stack, objective or a teammate's ghost invalidates it; the shard keeps the
  cheap per-tick `HeuristicBot` steering (reaction delay, press interval, closed-loop correction, yield and stall
  handling) through `MatchHost`'s `remoteBotPlans` option, which installs a `RemotePlanBook` as each bot's
  `BotContext.planner`. A plan applies only to the piece it was made for (`generation` equals `piecesPlaced`, same
  type, or a free hold for a hold placement) and only while it still fits and rests on the stack; otherwise the bot
  waits for the next plan rather than hard-dropping in place. Planning sees only decoded public snapshots, so the
  runner's view arrives at the 20Hz snapshot cadence plus latency: Normal plays about as locally, Hard Versus about 89%
  of its local pace and Ace about 3 pieces a second instead of about 10 (accepted by the owner). Keep the measured
  cases in [packages/core/src/host/remoteBots.test.ts](packages/core/src/host/remoteBots.test.ts). **Selection:** each
  admitted socket sends `botRunner {available}` (true while its page is visible and a worker can start; a hidden page
  or a failed worker withdraws), reset whenever its socket changes. `Room.syncBotRunner` picks the host when available,
  else the first available connected human, players before spectators, and sends that page
  `botAssignment {matchId, seats}` (seat IDs and difficulties: CPUs at their tier, stand-ins at Normal); the previous
  runner gets an empty seat list. It runs on every `room` broadcast (each roster, presence, host or round change),
  at round start and when availability changes. Only the current runner's socket may send `botPlan`/`botTacticsTurn`,
  for an assigned seat of the active round, within its own 120-a-second budget separate from gameplay input; everything
  else is dropped silently. **No server fallback:** without an available page, real-time CPU seats idle (pieces only
  fall) and Tactics CPU turns time out; this is deliberate, so CPU load can never stall a shard's other rooms again.
  Online rooms with CPUs were already unranked, so a runner choosing poor CPU moves gains nothing. `BotRunnerSession`
  ([packages/core/src/net/botRunner.ts](packages/core/src/net/botRunner.ts)) is the DOM-free logic shared by the worker
  and by server tests (`botRunner` in `rooms/testHelpers.ts`, `runBots()` on harness clients). Keep
  [packages/server/src/rooms/botRunner.test.ts](packages/server/src/rooms/botRunner.test.ts) (assignment, idle without a
  runner, hand-off and return, authority, round-finish release, budget, Tactics late answer and deadline),
  `bot/remote.test.ts`, `net/botRunner.test.ts` and `web/src/net/botRunner.test.ts`.
- **Online entry and capacity:** Online Play opens the public directory, with
  Room type and Max players filters, followed by join-by-code. Host a room opens the `remoteHost` subpage;
  `RemoteSetupScreen` owns both views and their single menu scope, with `PublicRoomsScreen` embedded only
  while browsing. The directory uses the shared 72%-opaque `--bg-panel` fill and subtle panel border,
  including its filters, table and empty state; keep text/controls fully opaque and narrow padding responsive.
  Creation selects Public (default)/Private only and uses the default six playing seats; do not show
  a size selector before creation. The host can choose 2-6 afterward in the lobby, never below occupied seats;
  humans, CPUs and retained absent seats count, spectators
  do not. Accepted changes clear readiness. `RoomSettings.playerLimit` retains the ordinary limit while
  `maxPlayers` reports effective capacity: Team War stays four and needs a chosen limit of at least four.
  Other mode edits preserve the limit when omitted; tournament limits are unchanged. Capacity is not a
  start quorum and never enters match/replay/scoring configuration. Code entry retains spectator fallback,
  while directory Join remains explicit. Filters use exact advertised capacity with AND semantics and no
  filter-triggered fetch. Invites scroll/focus the prefilled Join once; hosting does not poll the directory.
  Controller Down from Rejoin enters Room type rather than skipping to the sort row. In the lobby, the host's
  **Add bot** group under the roster has one 44px button per tier (Easy, Normal, Hard, Ace) in a 2x2 grid, each
  adding that CPU directly and named "Add {tier} bot" (`data-add-bot`); four columns clipped French/Russian
  names. There is no difficulty selector. Down from any tier enters Max players and Up returns to the tier it
  left; these local transitions protect the narrow right-aligned
  selector without changing global spatial navigation. Team War's disabled capacity selector is skipped.
  Every admitted protocol supports capacity settings; a room change is still rejected while a retained member
  below the admitted minimum is present. `/rooms/public?protocolVersion=N` hides incompatible rooms, with omission selecting the admitted
  minimum. Never advertise a false capacity to an old reader, which would reject the entire directory.
  Creation's optional `playerLimit` query is validated before registration and its response echoes `maxPlayers`;
  a new browser never silently accepts an ignored limit. Checkpoints retain the chosen limit and validate
  occupied count separately from sparse playing IDs. Reuse the capacity cases in Room/router/shards/publicRooms
  unit tests and the existing navigation tests: bounds/defaults, rejected/no-op edits, readiness, CPU and
  Watch/Play admission, older members/discovery, Team War, omitted limits and sparse checkpoint IDs.
  `hostRoom` in the E2E harness opens the hosting subpage and requires no size selector there; code Join
  uses its exact name so public-row Join actions cannot be mistaken for it. Public-directory cases in
  `online.spec.ts` cover combined filters, refresh/sort retention, real lobby edits/rematches at 320px/desktop,
  and four-locale label/44px geometry at 320/390/480/1440px. Preserve the actual disabled property check for
  native option elements and move the pointer clear before comparing Back's neutral styles across layouts.
  After a tap, Chromium can re-apply hover to the control under the tap point, so read `:hover` and the styles
  in one evaluation and poll until it is false; separate reads failed about 4 in 10 runs at 320px.
  Controller cases retain Rejoin, code editing, hosting, capacity and sorting; the public moderation case is
  serialized because it observes the shared directory. Native-touch coverage opens/returns from hosting,
  joins a filtered room and reaches actual gameplay. The existing handover case carries a two-player limit
  through transfer; read its directory with the current protocol query. Keep the independent shards suite
  for placement and owner routing. These local checks do not certify live Azure handover or physical controllers.
- Online rooms choose **Public** (listed, shown first on the left and preselected, with the initial controller
  focus) or **Private** (unlisted) at creation only. E2E room creation must pick its visibility explicitly:
  `hostRoom` clicks the requested option (Private unless told otherwise) so ordinary cases never fill the shared
  public directory; the public-directory case in `online.spec.ts` checks the order and default. Public names are
  generated by the shard, unique within its current rooms, read-only, and retained across rounds and host changes
  during gameplay/results. A departing lobby host closes the room instead of transferring it
  (a dropped connection first gets the 60-second lobby host grace).
  Public browsing filters Versus, War, War with Powers, Co-op, Co-op Wide, Team War, Tactics, and Solo separately.
  Public room columns sort by name, type, occupied players or viewer latency; omit the Shard column,
  per-room shard label, watcher count and redundant open-seat count. Retain Full/Playing/Results status.
  On phones, combine type and mode on a wrapping line and align player count with ping below it; use tighter
  vertical padding/gaps while retaining the named sorting controls. Stack the 44px Join/Watch actions to the right
  of the room name/details, reserving their own column so long names wrap without overlap. Desktop columns stay unchanged.
  Mobile sorting uses one row of four 44px-tall controls, with each arrow below its label; keep every localized
  label visible at 320px without shrinking text or targets. Preserve the same sort selection and direction behavior.
  Keep Watch, spectator-capacity checks, shard routing metadata and
  availability status unchanged. Preserve direction across
  refresh/filter changes, compare counts numerically, keep unknown latency last, and use stable tie-breakers.
- **Invite links:** the lobby's **Copy invite link** (and **Share**, only where `navigator.share` exists) produce
  `<origin><path>?join=<code>` via [packages/web/src/app/platform/inviteLink.ts](packages/web/src/app/platform/inviteLink.ts).
  `takeLaunchInvite` reads the code once in `App`'s state initializer (cached, since React may run it twice) and
  strips only `join` with `history.replaceState`, keeping every other flag, before `installSystemBack` pushes its guard,
  so a reload never reopens it. Malformed codes are dropped silently. An Online player lands on Online Play (above the
  main screen, so Back returns there) with the code filled in and Join focused on arrival only; an Offline player first
  sees the Go online dialog, showing the saved or newly dealt guest tag and naming the room, and Cancel discards the invite. Signing
  in from that dialog follows the invite once the account exists.
  The invite is a one-shot navigation hint (`HINTS` in `navigation.ts`): leaving Online Play drops it, so returning
  from the lobby shows an empty code rather than offering the room again.
  An invite never connects by itself: the player still presses Join, which keeps code entry's spectator fallback, and
  the out-of-date page check still blocks it. A controller press on Share lacks the user activation Web Share needs,
  so a `NotAllowedError` shows a hint pointing to Copy invite link instead of failing silently; a dismissed sheet
  (`AbortError`) stays quiet. Down from the invite row, like Down from Say, follows document order
  in the lobby. No server, protocol or contract change. Keep `inviteLink.test.ts`, the invite cases in
  [e2e/online.spec.ts](e2e/online.spec.ts) (Offline guest, stubbed clipboard/share payloads, no auto-join, stripped
  URL, reload, malformed code) and the controller Join/lobby row case in [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts).
- Results can be dismissed to inspect the board. Preserve this review flow for players and spectators.
  Local statistics/personal bests, shared leaderboards, audio preferences, and control rebinding are separate concerns.
- **One results return label:** every finished match, solo, Daily, local multiplayer and online, uses the shared
  **Back** label for the results overlay's secondary quit action, localized through the common `Back` key.
  Destination-named labels such as Daily Challenge, Change mode or Leave room read like new actions, so
  `MatchOverOverlay` exposes no per-screen quit label; only the primary action keeps a caller label
  (Play again, Back to lobby, Waiting for host). Quit returns to the previous screen through the navigation history:
  Daily play, Single Player (solo, mode focused) or Local Play (local multiplayer); online leaves the room and returns
  to its opening screen: Online Play for joins, or Host a room for creation. Check the exact accessible name and controller
  focus order in the results cases of [e2e/gameplay.spec.ts](e2e/gameplay.spec.ts), [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts),
  [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts) and [e2e/review.spec.ts](e2e/review.spec.ts), keeping `exact: true`
  so it cannot match Back to lobby or a menu return.
- **No chosen deals:** players cannot pick or replay a seed. Marathon by match code, Replay with match code and the
  "Match code N" pause/results readout were removed as not useful: every ordinary local game draws a fresh seed
  (`MatchSession.randomSeed`, or a signed-in ranked run's run-ticket seed), and restarts draw again. `LocalMatchRequest.seed`
  remains for Daily descriptors and run tickets. Do not reintroduce a player-facing seed without a product decision;
  watching a finished game is local **Replay**, and a shared deal is Daily Challenge. Browser tests that need a known
  deal use `startMarathonWithSeed` in [e2e/harness.ts](e2e/harness.ts), which pins `Math.random` until the first piece
  (guest/Offline pages only) and checks the dealt queue against core for that seed.

## Architecture

The npm workspaces share source through `@neonfall/core` subpath exports. Core uses relative internal imports;
the `@/` alias belongs to the browser package only.

| Area                     | Ownership and starting point                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Engine                   | Pure board transitions, pieces, RNG, timing, scoring, powers, modes: [packages/core/src/engine/reducer.ts](packages/core/src/engine/reducer.ts). |
| Game                     | Board aggregation, match factories, outcomes, replays: [packages/core/src/game/Match.ts](packages/core/src/game/Match.ts).                       |
| Bots                     | Produce actions from snapshot views: [packages/core/src/bot/HeuristicBot.ts](packages/core/src/bot/HeuristicBot.ts).                             |
| Host                     | Drives the same simulation in a browser worker or server: [packages/core/src/host/MatchHost.ts](packages/core/src/host/MatchHost.ts).            |
| Shared network contracts | Schema-first specs, generated types/validators, compatibility baselines: [packages/contract/spec/openapi.yaml](packages/contract/spec/openapi.yaml), [packages/contract/spec/asyncapi.yaml](packages/contract/spec/asyncapi.yaml); constants and semantic rules in [packages/core/src/net/protocol.ts](packages/core/src/net/protocol.ts). |
| Browser composition      | Canvas, touch, HUD, session ownership: [packages/web/src/app/play/PlayField.tsx](packages/web/src/app/play/PlayField.tsx).                       |
| Match lifetime           | Input, playback, presentation, transport: [packages/web/src/app/session/MatchSession.ts](packages/web/src/app/session/MatchSession.ts).                          |
| Online room              | Persistent membership and round transitions: [packages/server/src/rooms/Room.ts](packages/server/src/rooms/Room.ts).                             |
| Online round             | One match's participants, runtime, results, score delivery: [packages/server/src/rooms/RoomRound.ts](packages/server/src/rooms/RoomRound.ts).    |

- Core layers, from inner to outer, are **engine -> game -> bot -> host**. Inner layers must not import outer layers.
  Core must work without React, DOM, browser input, or renderer dependencies. Bot integration tests using `MatchHost`
  belong in the host test layer, not the bot layer.
- **Engine library:** those four layers are also published as `neonfall-engine`, a dependency-free ES module package
  attached to every GitHub release (not npm). `npm run build:engine` ([scripts/build-engine.mjs](scripts/build-engine.mjs))
  emits them with [packages/core/tsconfig.engine.json](packages/core/tsconfig.engine.json), completes the extensionless
  imports for Node, derives the package's `exports` from core's own subpaths and packs `packages/core/dist/`. So production
  code in these layers must never import `net` or a third-party module; the build and its test fail when it does. Replay
  limits shared with `net` therefore live in [packages/core/src/game/replayLimits.ts](packages/core/src/game/replayLimits.ts),
  which `net/leaderboard.ts` re-exports. The version is the root `package.json` version.
  [packages/core/README.md](packages/core/README.md) is the library's guide: [scripts/build-engine.test.mjs](scripts/build-engine.test.mjs)
  type-checks and runs each of its `ts` examples as an outside project and loads every module by its published path, so
  update that guide when an API it shows changes.
- Local `MatchClient` and online `RemoteMatchClient` implement
  [packages/web/src/worker/MatchSource.ts](packages/web/src/worker/MatchSource.ts). Simulation runs at 60Hz;
  online snapshots arrive at 20Hz. Render interpolation and throttled React HUD updates must not drive game time.
- Respect the architecture restrictions in [eslint.config.js](eslint.config.js) and compiler settings in
  [tsconfig.base.json](tsconfig.base.json): use type-only imports, respect exact optional properties, and avoid
  non-erasable TypeScript constructs such as enums and constructor parameter properties.
- **Folders are namespaces:** place a file in the feature folder it belongs to, not a package or `app/` root.
  Web `app/` keeps only the shell and cross-cutting state (`App.tsx`, `navigation.ts`, `store.ts`, `format.ts`, `persistence.ts`,
  `architectLabels.ts`); `session/` owns match lifetime, `play/` canvas wiring, `hud/` in-match overlays, `menu/`
  shared menu chrome, `scores/` ranking eligibility and submission, `chill/` Chill records, `account/` sign-in
  controls, `platform/` browser integration, `diagnostics/` `?debug=perf`, `daily/` the Daily race model, `streak/`
  streak heat, `tactics/` the Tactics table, input and playback, `party/` the Party Mode session and view helpers,
  and `testing/` build-excluded E2E hooks.
  `app/screens/` groups screens by destination: `title`, `help`, `about`, `settings`, `local`, `online`, `daily`,
  `leaderboard`, `replay`, `status`, `profile`, `tactics`, `tournament` and `party`. Web `input/` splits into `keyboard/`, `gamepad/` and `touch/`, keeping shared
  bindings/settings, `MatchInput` and `roomCodeEditor` at its root. Server `scores/` splits into `daily/`, `store/`
  and `replay/`; the shared HTTP/socket `rateLimit.ts` sits at the server root. Core keeps its ESLint-enforced layer folders.
  Moving a module means updating imports, E2E module-route URLs, ESLint path rules and guide links together.

## Design Constraints

- **Screenshots for UI changes:** whenever you add a screen, improve the UI or modify an existing screen
  (layout, styling, menus, overlays, HUD, canvas/SVG drawing, help pictures, settings rows), always capture images
  of the actual rendered result and give them to the user to confirm before you call the work done. Render the real
  app or component in a browser (Playwright from the repository, a real-renderer E2E case, or a static render of the
  component with the real CSS), never a `NullRenderer` page or a description in place of a picture. Capture each
  changed state at 320px, 390px and desktop width, adding short landscape when the screen supports gameplay or
  long text, and a second locale when label length matters. Look at every image yourself first and fix clipping,
  overlap or unreadable text before sharing. Save images outside the repository (the session folder or
  `testInfo.outputPath`), list them as links in the final reply, and delete temporary capture scripts. Use only
  isolated, non-reserved ports for any server (see **Reserve the user's `npm run fast` ports**). If an image
  cannot be produced, say so explicitly and why; never claim a visual check that did not happen.
- **Languages:** Settings offers English, French, Japanese and Russian, with English as the default/fallback.
  [packages/web/src/i18n/index.ts](packages/web/src/i18n/index.ts) owns the bundled i18next/react-i18next catalogs;
  English message keys have French/Japanese/Russian tuples, with whole-message interpolation and locale plural forms.
  Keep every catalog available offline, update document language, and persist the validated device-local `language`
  field without bumping `SETTINGS_VERSION` or resetting bindings, identity, network permission or records.
  Locale changes update presentation without remounting the current match, reconnecting a room, refetching standings,
  or altering mode/action/preset IDs, names, seeds, replay data or ranking. Format numbers and country names for the
  selected locale; distinguish unknown-country tooltips from unknown-input labels, retaining `XX` and `unknown`
  as data values. Preserve game clocks, Daily's fixed-EST date and ordinary replay UTC dates.
  Controller routing must use stable attributes/values, never translated accessible labels. Canvas completion labels
  cross the renderer interface as cached text; changing language must not rebuild buffers/sprites or translate per frame.
  Terms & conditions, the legal notice, Privacy & data and their entries remain English, with `lang="en"` on their content. Original
  third-party license text and attribution names also remain English; reader controls follow the selected language.
  Keep typed-key/catalog coverage and persistence tests, including every locale's CLDR plural categories and
  matching interpolation fields in all plural forms. Preserve the lowercase English HUD `done` status separately
  from the canvas `DONE` label. Retain the localized gameplay, lobby, leaderboard/replay, controller, native-touch,
  Help/legal and compiled-offline cases in the existing E2E suites. Check 320px, 390px,
  desktop and short landscape for real canvas pixels, complete labels, 44px controls, one-line standings input labels,
  unchanged focus/filters and zero viewing uploads. Narrow country headings use an accessible globe icon; Japanese
  and Russian table spacing reserves enough room for input names. Do not infer native-speaker review from these checks.

- **No third-party game trademarks in the product or code:** a four-line clear is a "four-line clear"
  (`fourLineClears` stat, `fourLineClear` sound kind and bot weight, `fourLineWell` feature, `four-line-clear.mp3`
  files; UI "4-line clears" in all four locales). Pieces are tetrominoes, never "tetriminos". Only two mentions stay
  deliberately: the non-affiliation disclaimer in `LegalScreen.tsx` and the original track title/URL in
  `third-party-notices.txt`, which attribution requires verbatim. The product name is Neonfall; no "-tris" name,
  package scope, storage key, environment variable or Azure resource may return. Old `tetrises` and former product
  identifiers have no compatibility readers: data, protocol baselines and infrastructure were reset with the rename.
- Preserve the current dark neon visual language, saturated piece colors, translucent panels, and visible focus.
  Reuse [packages/web/src/styles/theme.css](packages/web/src/styles/theme.css), CSS modules, and existing
  `lucide-react` icons. Display typography is Segoe UI/system; numerical readouts use Cascadia/system monospace.
- **Button fills over the backdrop:** outlined menu buttons use `--bg-button` (`rgba(18, 8, 48, 0.3)` in
  [theme.css](packages/web/src/styles/theme.css)) instead of a transparent fill, so floating backdrop pieces never
  cross their labels; this includes buttons inside 72% `--bg-panel` cards. Hover/selected tints are layered over it
  (`linear-gradient(tint, tint), var(--bg-button)`), never a bare tint that would make the active state more
  see-through than the normal one. Disabled buttons use `opacity: 0.5`, not a separate fill. Exceptions keep
  their fills: link-style text buttons (About/Fullscreen/Refresh, account, Credits notices, See the board,
  name edit, public-room column sorting) stay transparent; pause/results overlay buttons stay transparent over
  their dark backdrop; 72% panel entries, the in-game Menu/Results controls and Tactics keep their own fills.
  `main-menu nav labels fit their columns at every width` in [e2e/help.spec.ts](e2e/help.spec.ts) pins the nav
  row's computed `rgba(18, 8, 48, 0.3)`.
- **Leaderboard selectors:** Mode has six buttons: one row from 600px and three columns below that width,
  preserving full labels and 44px targets. Match type, Input and Geometry
  share one row from 600px; narrower screens put Match type above Input/Geometry to retain full labels and touch targets.
  Daily's Match type and Input share one row from 440px.
  Every ordinary category combines local and online results. The flat Match type list has seven ordinary choices
  plus **Daily Today** and **Daily Yesterday**; these two are browser selections, never ordinary backend scopes.
  Daily permits Marathon/Ultra/Blitz, preserves a supported selection and otherwise selects Ultra. Team War permits
  Marathon/Cosmic/Architect. Keep Sprint/Cosmic/Architect visibly disabled for Daily and preserve the mode order.
  Daily hides Geometry and has no extra Day selector; Match type determines the date and Input remains available.
  Shared controller Left/Right moves between enabled mode buttons (Confirm selects) or adjusts a focused dropdown.
  Up/Down moves between the selected mode and the visible dropdowns. Down from the last dropdown reaches the visible #1
  Watch action; Up returns to it. Keep scroll-panel navigation when no replay is available.
  There is no Source filter: rows always cover local and online play, and each ordinary row still shows its
  Local/Online label. Input/Geometry filter the downloaded top 200 with AND semantics, preserve overall ranks and make
  no new requests. A filtered-out #1 never grants another row a replay.
  Input's Unknown option matches explicitly unattributed input, not missing record fields.
  Replay Back restores both filters, scroll and the same leader's Watch control, falling back to Match type.
  [packages/web/src/app/screens/leaderboard/LeaderboardView.tsx](packages/web/src/app/screens/leaderboard/LeaderboardView.tsx) owns reusable
  rendering, optional controlled filters and loading/error/empty states; callers supply rows, controls and replay
  callbacks. Keep fetching, account/Online permission, board selection and navigation in
  [packages/web/src/app/screens/leaderboard/LeaderboardScreen.tsx](packages/web/src/app/screens/leaderboard/LeaderboardScreen.tsx).
  Source indicators are opt-in on the shared table. Daily uses that same destination and view for loading,
  error, empty and populated standings, without Geometry controls or invented source metadata. Preserve ordinary
  Geometry preferences when browsing Daily, but never apply that hidden preference to Daily rows.
  Daily's shared Input filter offers All, Keyboard, Touch, Controller and Unknown, narrows only the downloaded
  standings without new requests or reranking. The selected input also selects the server-returned personal
  best/rank; All uses the best overall personal rank. A missing category shows no ranked result, not another
  category's best. Personal ranks remain overall ranks, including those outside the top 200.
  Preserve it across dates, modes and replay Back; filtering out #1 must not grant another row a replay.
  Both Daily and ordinary stored/public input metadata is required; only explicit `unknown` renders Unknown.
  Keep Daily catalog/standings reads, refresh, personal standing and replay return in the leaderboard controller;
  the Daily play screen owns its separate catalog/clock and launch lifetime. Cancel obsolete reads/polls when
  changing boards or leaving, refresh Daily on visibility/reset, and never publish an old board under new controls.
  Daily's narrow standings must retain one-line input labels and the leader's 44px replay target.
  Reuse the view unit tests and selector/layout/controller/touch browser cases when validating shared-view changes.
  Exercise both D-pad and analog-stick navigation at 320px and desktop widths, including deadzone drift,
  disabled modes and reverse filter traversal. Use native time and batch stick samples through neutral before assertions.
- **Leaderboard eligibility icons:** a quiet cyan trophy means potential submission, not guaranteed saving,
  placement or replay availability; a muted crossed circle means unranked. Share
  [packages/web/src/app/scores/LeaderboardIndicator.tsx](packages/web/src/app/scores/LeaderboardIndicator.tsx) across solo choices,
  Practice setup, Local Play, the online lobby, Daily Play, pause/online menus and results. Never add it to
  active gameplay, countdowns, board review or replay viewing. Keep the legend in How to play, reasons in
  hover/focus descriptions, stable icon dimensions and existing accessible control names/focus order.
  Reuse canonical factories and `scoreScopeFor`: one-player setup resolves to solo, standard/wide Co-op use distinct boards,
  local competitive play credits P1 (P1's team for Team War), and Daily has its own path. Started local runs use captured account/Online leases;
  later sign-in cannot rank them. Optional room/started metadata contains only eligibility, scope and the original
  recipient's public room ID, never private identity. Lobby previews check the host's normalized seat without changing
  its current public member ID; round start freezes the canonical recipient after seat reassignment.
  Preserve it through host changes/reconnects and permanently
  remove eligibility after CPU substitution. Missing metadata is unknown, not a positive guess. Keep actual result
  feedback authoritative, especially uncertain/cancelled uploads and accepted Daily scores after reset.
  Reuse the eligibility matrix, Room/startMatch/RemoteSession tests and existing help/gameplay/leaderboard/Daily/
  online/auth/gamepad/touch browser cases. Check account revocation and late sign-in, original-host credit,
  substitution/return, exact accessible descriptions, unchanged navigation and no extra uploads. Inspect icons,
  tooltip stacking and real canvas pixels at 320px, 390px, desktop and short landscape; `openApp` intentionally
  uses NullRenderer, so visual cases must navigate with the real renderer enabled.
- **App and PWA icons** carry the title screen's wordmark "N": the same bold Segoe UI weight-800 cyan letter and
  three-layer cyan/magenta glow as `.wordmark` in `MenuHeader.module.css`, over the title backdrop's gradient
  (`#090d18` to `#05010f` to `#0d091b`, as in `render/canvas2d/background.ts`). [scripts/generate-icons.mjs](scripts/generate-icons.mjs)
  (`node scripts/generate-icons.mjs`, needs the Playwright Chromium) renders them with that CSS into
  `packages/web/public/icons/`, with LCD text off so small icons have no colour fringes. If the wordmark style changes,
  update the generator and regenerate rather than hand-editing PNGs; render on a machine with Segoe UI, since
  others fall back to system-ui. It writes `icon-192`/`icon-512` (manifest), `icon-maskable-512` (letter and glow inside
  the 80% circular safe zone), `apple-touch-icon` (iOS home screen) and `favicon-32` (browser tab, linked in
  `index.html`, a tighter glow). Installed devices may keep a cached icon until the app is reinstalled.
- The Neonfall wordmark and small, tilted magenta **Beta** stamp belong to the shared
  [packages/web/src/app/menu/MenuHeader.tsx](packages/web/src/app/menu/MenuHeader.tsx). Every displayed wordmark
  includes the stamp, outside the Neonfall heading and non-interactive. The header supports a secondary page title
  and identity/connection content; Single Player, Multiplayer and Daily Challenge use that same structure.
  Title views and Daily Challenge share the 24rem, top-aligned branded frame and content sizing in
  [packages/web/src/app/menu/MenuScreen.module.css](packages/web/src/app/menu/MenuScreen.module.css), with the
  existing bottom return and narrow-screen scrolling. Submenus and Daily show the read-only player name;
  sign-in and sign-out stay on the main view. Daily opens standings in the shared Leaderboard screen. Check both guest and signed-in
  Daily entry/return in [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts), including restored main-menu account actions.
  Check the stamp's separation from the logo, page titles and connection controls at 320px, 390px and desktop widths with the title
  cases in [e2e/help.spec.ts](e2e/help.spec.ts). The main view is deliberately sparse: a compact Offline | Online pill
  (still the `Connection mode` group with `aria-pressed` buttons, at least 44px tall) above the identity row, the three
  mode entries, the How to play/Leaderboard/Settings row and a footer of **About** and **Fullscreen** text links.
  There are no Touch/Keyboard quick hints (How to play covers controls) and no build/server line on the main view;
  that line lives on Server status. Check their absence on the main view and in both submenus.
  Main and submenu content starts at the normal top padding, not vertically centered on taller screens;
  retain the top-position assertions in those title cases at 320px, 390px, and desktop widths.
  One-word nav labels such as LEADERBOARD cannot wrap, so the row uses narrow padding and 0.1em tracking;
  its buttons retain a 30%-opaque dark panel fill so animated backdrop pieces do not compete with their text.
  `main-menu nav labels fit their columns at every width` in [e2e/help.spec.ts](e2e/help.spec.ts) pins that fill and requires
  5% spare room because players' monospace fallbacks can be wider than the test browser's.
  Returning from About must restore visible focus to its link.
- **About** ([packages/web/src/app/screens/about/AboutScreen.tsx](packages/web/src/app/screens/about/AboutScreen.tsx),
  screen `about`) shows a vertical list: Server status (disabled Offline), Terms & legal notice and Privacy & data
  (both `lang="en"`), then Credits & licenses; the build versions live on Server status. The
  controller starts on Server status while Online and on Terms & legal notice while Offline. It is
  reached only from the main-view footer link (`data-about-entry`), uses the shared `MenuScreen` Back and the same
  branded frame. Each document returns to its About entry (`about.focus`), and About returns to its main-view link
  (`title.focus: 'about'`). E2E flows open it with `openAbout` in [e2e/harness.ts](e2e/harness.ts).
  A quiet, non-interactive paragraph below the entries and above Back says **Neonfall was developed with the
  assistance of AI.**, bundled in EN/FR/JA/RU. Keep it on About only, not the main menu, gameplay, a popup or the
  legal documents; it adds no focus stop, consent or storage. Reuse the language-preference and responsive
  legal-page cases in [e2e/help.spec.ts](e2e/help.spec.ts) for exact text, wrapping, placement and unchanged return focus.
- **Out-of-date notice and automatic update on the main view:** while the main view is shown and Online, `TitleScreen` runs
  `watchVersion` from [packages/web/src/net/version.ts](packages/web/src/net/version.ts): `checkVersion(__APP_VERSION__)`
  on arrival and whenever the connection permission changes, again when the page returns (`visibilitychange` to
  visible, `pageshow`, `online`), because an installed app resumed from the background never remounts the menu, and
  every five minutes (`VERSION_CHECK_INTERVAL_MS`) while visible. Checks never overlap, and the watch stops once it
  finds `update`/`stale`. Each check reads two sources in parallel. `fetchServerVersion` reads `/health` from the map's active slot, then its sibling, with
  4 seconds per request (a woken phone can exceed the 600ms placement probe) and any protocol range, since an excluded
  range is exactly what makes the page `stale`; standby, warming or drained slots are skipped. `fetchSiteVersion` reads
  the site's own `/version.json` (`{ "version": <build stamp> }`, emitted beside the bundle by the `neonfall-site-version`
  plugin in [packages/web/vite.config.ts](packages/web/vite.config.ts) and served by Vite dev) with `cache: 'no-store'`;
  [staticwebapp.config.json](packages/web/public/staticwebapp.config.json) sends it `Cache-Control: no-store` and the
  Workbox globs exclude JSON, so neither the CDN nor the service worker answers with an old copy. `update` compares the
  running `__APP_VERSION__` with that **site** version, never a shard build: shards deploy before the site, so during a
  release a newer server alone would offer a refresh that reloads the same page. `deploy.mjs`'s live web check also
  waits for `/version.json` to report the released commit. **The main view updates itself:** on an `update` or
  `stale` result it shows *Updating to the latest version…* (`data-auto-refresh`, `role="status"`) and calls
  `forceRefresh()`, which drops the service worker and caches before reloading. It never does this elsewhere (games,
  rooms, replays, submenus and Online Play never check, or keep their manual notice), and waits while it would lose
  something: the Go online dialog, a sign-in or gamer tag choice (`signing-in`, `choosing-tag`, `signing-out`), or a
  score still `submitting`/`verifying` (`scorePending` from `App`); it reloads as soon as that ends. `claimAutoRefresh` in
  [packages/web/src/net/version.ts](packages/web/src/net/version.ts) allows one automatic reload per target
  (`versionTarget`: `update:<site build>` or `stale:<server build>`) per tab, recorded in session storage
  (`neonfall.autoRefresh`) for `AUTO_REFRESH_RETRY_MS` (10 minutes), so a CDN or cache still serving the old build cannot
  loop; without working session storage it never reloads by itself. When the guard holds, the main view shows *A newer
  version is available* or *This page is out of date* as before, each as a `role="status"` line with a 44px **Refresh**
  link (`data-refresh-page`) calling `forceRefresh()`.
  Matching or unstamped (`dev`) builds, an unreadable site version, unreachable servers, Offline and submenus show
  nothing. Online Play keeps its own notice (`this page X · latest Y` for `update`, `· server Y` for `stale`) and still
  blocks play when `stale`. A failed check waits for the next return or interval. Neither read is precached or awaited
  by play, so no network never blocks the game: the compiled `an Online-mode player with no network` case in
  [e2e/security.spec.ts](e2e/security.spec.ts) reloads the installed app offline in Online mode, sees the failed
  `version.json` read, no notice, and plays solo. Keep the main-menu (one reload, then the guarded notice; the
  gamer tag wait), Online Play and mid-deployment cases in [e2e/version.spec.ts](e2e/version.spec.ts), whose Online Play
  cases wait for that reload before navigating, and the `watchVersion`, `checkVersion`, `fetchSiteVersion`,
  `automatic refresh` and `fetchServerVersion` cases in `version.test.ts`/`shards.test.ts`.
- **Fullscreen quick button:** the main title view's footer shows **About** then a **Fullscreen**/**Exit fullscreen**
  text link, styled alike, when the browser supports it outside an installed app window
  (see the exceptions below). It belongs to that footer only: never to submenus, About, the gameplay
  header, pause/results overlays, Settings or a persisted preference.
  [packages/web/src/app/platform/fullscreen.ts](packages/web/src/app/platform/fullscreen.ts) keeps support and current state separate.
  `document.fullscreenEnabled` decides whether the control renders at all, and `fullscreenState()` reports three
  states, because two are not enough: `element` is fullscreen this page requested and can exit, `browser` is
  chrome-level fullscreen the user started with F11 or a macOS shortcut, and `none` is neither.
  `document.fullscreenElement` never reports the chrome-level kind, so that state comes from
  `(display-mode: fullscreen)`, which matches for both. The state chooses the label;
  subscribe to `fullscreenchange` *and* that media query, since F11 raises no fullscreen event. Requests target
  `document.documentElement`, so no match, session or room connection is remounted; the existing `ResizeObserver`
  paths and `100svh` sizing reflow the canvas and HUD.
  **Gamepad Accept cannot enter fullscreen.** The menu accepts by calling `element.click()` from the
  `requestAnimationFrame` poll in [GamepadInput.ts](packages/web/src/input/gamepad/GamepadInput.ts), which carries no user
  activation, so the browser refuses the request. `toggleFullscreen()` therefore resolves a boolean instead of
  swallowing the rejection, and the control renders a localized explanation pointing at a key, click or tap; do not
  restore a silent failure, and do not hide the entry from controller focus instead. Clear that explanation when
  `fullscreenState()` changes, so a real transition cannot leave a stale refusal behind, and do not gate it on the
  `none` state, which would swallow a refused *exit*. Keyboard Enter/Space on the
  focused button, mouse and touch all work normally. No web API can leave chrome-level fullscreen, and requesting
  element fullscreen on top of it would only strand the player, so the `browser` state renders the control disabled
  with a platform-neutral *Use your browser shortcut to exit fullscreen.* title and performs no toggle; keep the
  accessible name at **Exit fullscreen** rather than folding the hint into it, and do not name F11 specifically,
  which is wrong on macOS. Give the button a stable `id`, because gamepad focus memory keys off `id` before text and
  this label changes. Browsers without the API, notably Safari on iPhone, render no button and must not subscribe;
  no gesture-free restoration on reload is possible.
  Installed app windows render no button either: `launchedAsApp()` matches `(display-mode: standalone)`,
  `minimal-ui` or `window-controls-overlay`, since they have no browser chrome to escape. It freezes its first
  answer, because element or F11 fullscreen later reports `fullscreen` instead and would otherwise bring back
  a disabled Exit button. `fullscreen` alone is F11 in a tab, not an install, so the manifest stays `standalone`;
  launching fullscreen by default would be indistinguishable from F11 and needs its own detection.
  The freeze only covers one page lifetime: an installed window reloaded while already in OS/F11 fullscreen
  reports only `fullscreen`, so it shows the disabled Exit button, as a browser tab would. This rare cosmetic
  case is accepted; fixing it needs a real install signal, not another display-mode guess.
  The How to play/Leaderboard/Settings row stays a three-column grid of its own; the fullscreen link sits in the
  footer, not a fourth column (which cannot fit LEADERBOARD at 320px) and not a 2x2 block.
  Menu controller navigation is **spatial**, scored from `getBoundingClientRect()` in
  [useMenuNavigation.ts](packages/web/src/app/menu/useMenuNavigation.ts), so DOM order alone guarantees nothing.
  Offline the disabled centre Leaderboard leaves a gap that scoring would jump straight across, so `enterNavRow` in
  [TitleScreen.tsx](packages/web/src/app/screens/title/TitleScreen.tsx) routes Down from the last enabled mode entry (Multiplayer
  while the Tournament entry is disabled offline) and Up
  from the row just below the nav into the enabled nav entry nearest horizontally (reading order on a tie).
  Right from How to play then reaches Settings when Leaderboard is disabled offline, as
  `controller adjusts settings, returns, and scrolls help` in [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts) asserts.
  Re-run that case after any nav-row or footer layout change. Down from the row reaches the refresh line when shown,
  otherwise the footer. Keep full labels, the 44px minimum height and horizontal containment: `credits fit the ${viewport.width}px viewport`
  in [e2e/help.spec.ts](e2e/help.spec.ts) asserts every main-view button is at least 44px tall and stays inside the
  viewport at 320px, 390px and desktop, in English only, and the French and Russian 320px cases in
  [e2e/fullscreen.spec.ts](e2e/fullscreen.spec.ts) repeat both checks for the nav row and footer. Neither asserts
  that label text is untruncated, so inspect the screenshots when changing them.
  Reuse [packages/web/src/app/platform/fullscreen.test.ts](packages/web/src/app/platform/fullscreen.test.ts), which stubs the document
  and `matchMedia` because the unit suite runs in Node, and [e2e/fullscreen.spec.ts](e2e/fullscreen.spec.ts) for the
  real entry/exit round trip, a browser-initiated exit updating the label, the refusal explanation, the F11 state,
  the installed-window absence and the control's absence from submenus. Two limits make browser coverage indirect, so keep both stubs and their
  comments: automation cannot press F11, and Chromium accepts `Emulation.setEmulatedMedia` while ignoring
  `display-mode`; and the gamepad harness cannot demonstrate the activation refusal at all, because Playwright's
  `page.evaluate` grants transient user activation, which makes a harness-driven Accept succeed where a real
  controller fails. Stub the rejection on `Element.prototype`, since `document.documentElement` does not yet exist
  when `addInitScript` runs.
- **Enforced fullscreen launch flag:** exactly `?EnforceFullScreen=1` (case-sensitive; other values or spellings
  are ignored) makes the page look like a native app for an embedding host. `enforcedFullscreen()` in
  [packages/web/src/app/platform/enforcedFullscreen.ts](packages/web/src/app/platform/enforcedFullscreen.ts) reads
  the launch URL once (the invite strip keeps the flag, and the URL never changes), and `App` installs
  `installEnforcedFullscreen` for the page lifetime. It marks `<html data-enforce-fullscreen>` and:
  requests element fullscreen (`navigationUI: 'hide'`) one task after every `pointerup` or non-Escape, non-blocked
  `keyup` while neither element nor browser fullscreen is active, ignoring refusals. Only a real gesture gives
  activation (page load and gamepad presses never do), and the request consumes it, so it waits for that gesture's
  click: sign-in's `window.open` and Web Share must spend the activation first (Space clicks on release, hence keyup);
  fullscreen then follows on the next gesture. It also
  locks Escape with Chromium Keyboard Lock once fullscreen, so a short press
  still pauses or goes Back; prevents `contextmenu`, `dragstart`, Ctrl/Meta+wheel and `gesturestart`; and calls
  `preventDefault` (never `stopPropagation`, so seat bindings and Settings capture still see the key) on F5, F11,
  F12, Ctrl/Meta with R/F/G/P/S/U/O or zoom keys, and Ctrl/Meta+Shift/Alt with I/J/C/K (`blockedShortcut`). Plain
  Ctrl+C/V and Escape stay untouched. Global CSS removes text selection, callouts and image drag everywhere,
  including the legal and notices readers that are otherwise selectable; inputs and textareas opt back in,
  because Chromium inherits `user-select`. The title footer hides the Fullscreen toggle. This is best-effort
  presentation, not a security control: holding Escape, Alt+F4/Ctrl+W, browser menus and removing the flag from
  the URL all still work, and a controller-only player stays windowed until a tap or key. Nothing is persisted,
  and the manifest and installed-app behaviour are unchanged. Keep `enforcedFullscreen.test.ts`, the flag-keeping
  case in `inviteLink.test.ts`, the enforced and unflagged cases in [e2e/fullscreen.spec.ts](e2e/fullscreen.spec.ts)
  (real entry, re-entry after exit, suppressed defaults observed after the app's listeners, computed selection,
  `navigator.userActivation` still active in a popup-opening click/Enter/Space handler, which spends it before
  the fullscreen request is made; the request's outcome is not asserted, because Playwright's handling of the
  probe popup can grant the page fresh activation in roughly 5% of loaded runs)
  and the native-tap case in [e2e/touch.spec.ts](e2e/touch.spec.ts).
- **Hidden gameplay cursor:** gameplay boards (`data-play-surface`: the `PlayField` canvas when the device owns a
  seat, and the Tactics board) use `cursor: none` while the page is element fullscreen (`:root:fullscreen`),
  browser/installed fullscreen (`display-mode: fullscreen`) or under `?EnforceFullScreen=1`, from
  [global.css](packages/web/src/styles/global.css). Pure CSS, no listener or state. Menus, pause/results overlays,
  the HUD Menu button, replays, spectating and bot-only matches keep the cursor. Keep the `gameplay cursor`
  cases in [e2e/fullscreen.spec.ts](e2e/fullscreen.spec.ts).
- The well is the primary gameplay surface. Menus and overlays must not obscure active play or compete with hold/next
  panels. Reuse existing menu, overlay, and gamepad-focus patterns rather than introducing a second navigation system.
- Renderer consumers use the backend-neutral `Renderer` interface and factory. Canvas-specific types and drawing
  belong in the Canvas2D backend; see [packages/web/src/render/Renderer.ts](packages/web/src/render/Renderer.ts).
- **No per-frame block glow via `shadowBlur`.** Glows are baked into reusable sprites at initialization/resize;
  preserve [packages/web/src/render/canvas2d/glowSprites.ts](packages/web/src/render/canvas2d/glowSprites.ts).
- Canvas2D resize notifications with unchanged integer CSS dimensions and capped DPR must preserve backing buffers
  and baked sprites. Real size/DPR changes and fresh initialization still rebuild them. Keep the resource-reuse and
  reinitialization cases in [packages/web/src/render/canvas2d/Canvas2DRenderer.test.ts](packages/web/src/render/canvas2d/Canvas2DRenderer.test.ts).
- `?debug=perf` is local-only and opt-in. Its bounded rolling five-second measurements also retain the first five
  active seconds and the worst frame interval until Reset stats or a new match. Attribute a gap to the preceding
  frame's CPU/draw costs, and show callback lateness, timer lateness, snapshot receipt gaps and page visibility/focus.
  These are CPU and delivery measurements, not direct GPU or GC measurements. The 250ms probe stops while hidden;
  pause/hidden intervals must not inflate resumed measurements. Keep the panel frozen on pause, refresh its text at
  most once per second apart from visibility/reset, and dispose the probe/listener with the match. Ordinary play adds
  no diagnostic timers or timing reads. Reuse [packages/web/src/app/diagnostics/performanceStats.test.ts](packages/web/src/app/diagnostics/performanceStats.test.ts)
  and [e2e/performance.spec.ts](e2e/performance.spec.ts) for controlled stalls, retention, reset, cleanup and narrow screenshots.
- HUD, hold/next panels, focused-board geometry, and touch hit areas share
  [packages/web/src/render/layout.ts](packages/web/src/render/layout.ts). Preserve `CHROME_ROWS = 4` and
  `FOOTER_ROWS = 1` as baseline reservations, with pixel minimums for the 44px toolbar, 32px stats row,
  player labels, and 24px feedback clearance on short screens. Co-op panel edges must derive from the same
  rounded section boundaries; independent rounding causes overlaps. Measure the well boundaries rather than
  guessing overlay offsets. Renderer, HUD, and touch must use identical integer canvas sizes, garbage gutters,
  focused-board ownership, and the owned pilot's hold panel, not always the shared well's first pilot.
  Five/six-well layouts add 38px of minimum header clearance in ordinary and Architect matches alike. Below 600px
  height, focused opponents occupy at most two rows with 72px minimum columns: two columns for five players,
  three for six. At taller sizes, six-player opponents use two columns and at most three rows so pieces remain
  inspectable on phones; five-player geometry is unchanged. These opponent lanes may use cells below the
  ordinary 4px minimum to remain inside their viewport. Five/six-pilot shared wells allow
  preview cells down to 1px when short-screen sections cannot fit the usual 3px minimum. Do not overlap Hold/Next
  or change one-to-five-player geometry. Retain five/six-player pit/preview bounds and Architect protected rectangles
  at 320px, 390x700, desktop, 480x320 and 568x320, with actual-font/pixel checks in all four locales.
- **One gameplay header:** [packages/web/src/app/hud/Hud.tsx](packages/web/src/app/hud/Hud.tsx) shows score,
  lines, and level directly above each well in every mode. Use authoritative board totals: individual for
  solo/Versus/War, combined for co-op and each Team War well; individual shared-well contributions stay in results.
  The clock stays top-center and the 44px Menu control top-right for local and online play. During finished-board
  review, **Results** uses that same top-right position and 76x44px target, leaving the final time unobstructed for
  players and spectators. Keep the 320px/390px/desktop placement, touch return and real-canvas reveal checks in
  [e2e/review.spec.ts](e2e/review.spec.ts), alongside controller and online watcher review coverage. Keep the Daily Challenge
  status to the left, clear of the centered timer, including at 320px. Multiplayer time
  still uses the match tick after a board stops; online menus must not pause the simulation.
  Player names appear once above their previews, with online ping/connection icons and bounded ellipsis;
  retain full accessible names, mouse tooltips, identifying feedback, and shared-pilot colors. DOM labels use
  the layout's label rectangles; do not draw a duplicate name or HOLD/NEXT label in Canvas2D. Focused opponent
  wells omit previews but retain names and stats. There is no multiplayer scoreboard footer or repeated team
  roster. Combo/back-to-back feedback remains below wells, outside playable cells; retain canvas KO/DONE and review.
- **Disconnect presentation:** every online mode keeps the name-side Disconnected icon and uses a compact
  per-piece disconnect glyph, not a central banner or whole-well tint. The glyph follows only the absent
  human's visible active piece, including while a substitute plays it; it disappears on human return.
  Reuse `BoardView`'s interpolated pilot-badge geometry for single/shared/focused boards, preserve pilot colors,
  and keep locked cells, ghosts, previews, teammate visibility and KO/DONE/review unchanged. Presence changes
  must not rebuild sprites or buffers. Skip badge context/font setup on connected single-pilot or reduced-chrome
  wells when no presence glyph is needed; retain the font-work assertions in `Canvas2DRenderer.test.ts`.
  Check actual glyph and unaffected-pit pixels at narrow/desktop sizes. The HUD keeps Disconnected and
  CPU substitute (Normal) statuses separate; results retain the unranked explanation after human return.
  The online recovery pixel baseline must wait for a real painted frame after hard-drop effects finish;
  observe the existing renderer/effect state in the browser test without clearing effects or stopping gameplay.
  Retain the locked-cell color tolerance and report both RGB samples on failure; a fresh lock can still have particles.
- Preserve stable small-viewport sizing, safe-area handling, and gesture isolation in
  [packages/web/src/styles/global.css](packages/web/src/styles/global.css). Its `100svh` sizing avoids mobile browser
  chrome resizing the board; changes to viewport units or `touch-action` need real mobile checks.
  Installed app windows (`display-mode` standalone, minimal-ui, fullscreen or window-controls-overlay) set
  `overscroll-behavior-y: none` on `html`, the root scroller, so pull-to-refresh cannot reload a game; browser
  tabs keep the browser's own gesture. Playwright ignores `display-mode`, so check this on a real installed device.
- **Screen rotation:** the PWA manifest declares `orientation: 'any'` ([vite.config.ts](packages/web/vite.config.ts)),
  so the installed app and browser tabs follow the device into landscape, which gives five/six-player games room.
  Settings > Gameplay ends with **Screen rotation** (`allowRotation`, default on, device-local, validated as a boolean
  without a `SETTINGS_VERSION` bump), always shown with a note that locking needs the installed app or fullscreen.
  `installOrientation` in [packages/web/src/app/platform/orientation.ts](packages/web/src/app/platform/orientation.ts),
  installed once by `App`, follows it live through `subscribeSettings`: off calls `screen.orientation.lock('portrait')`,
  retried on `fullscreenchange` and on returning visible, because browsers refuse outside fullscreen or an installed
  app (iPhone has no lock at all); on releases only a lock it took, including one that resolves after the switch flips.
  Refusals stay silent. It is best-effort presentation that never touches matches, rooms or layout code; the existing
  layout already sizes landscape. Keep `orientation.test.ts`, the persistence/Settings cases, the Settings gameplay
  branch in [e2e/help.spec.ts](e2e/help.spec.ts) and the 844x390 viewport in the five/six-player cases of
  [e2e/pilots.spec.ts](e2e/pilots.spec.ts). Real rotation and locking need a physical device; installed apps pick up the
  manifest change only when the browser refreshes its copy.
- Menu pages share [packages/web/src/app/menu/MenuScreen.tsx](packages/web/src/app/menu/MenuScreen.tsx) for one
  wide, labelled return button after the page content, with a minimum 44px height. Content and return widths share each
  screen's `--menu-content-width`; do not give the footer an independent width. Do not add top-left returns or per-page back styles.
  The shared Daily/ordinary Leaderboard uses `--menu-footer-gap: 0.5rem` to keep Back close to the DB-IP credit;
  other menus retain the default gap. Avoid stacking extra bottom margins around the credit, preserve its 44px
  height, and check compact table/credit/Back spacing in the existing Daily and leaderboard responsive tests.
  The long [license-notices reader](packages/web/src/app/screens/about/LicenseNoticesScreen.tsx) is the only exception:
  use the shared top return area with separately clipped scrolling text; content must never appear above or behind Back.
  Keep the main title view return-free, preserve initial gamepad focus, and retain the Settings **Done** and
  lobby **Leave** accessible labels. Gameplay overlays keep their separate resume and confirmation actions.
- **How to play is a topic list, not one long page.**
  [packages/web/src/app/screens/help/HelpScreen.tsx](packages/web/src/app/screens/help/HelpScreen.tsx) opens on the entries in
  [packages/web/src/app/screens/help/helpTopics.tsx](packages/web/src/app/screens/help/helpTopics.tsx): The basics, On your own,
  Architect blueprints, Together, Tactics, Online rooms and rematches, Leaderboards and Powers, in that order. Selecting one
  shows only that topic; the `How to play` heading stays on both levels and every topic keeps its own `section` and
  `h2`. The shared `MenuScreen` Back climbs exactly one level, keeping its ordinary label, and returning restores
  visible focus to the topic's own entry. Topic labels reuse the existing section headings where one exists (Tactics
  reuses the match type's name); `The basics` is a new localized string. Entries carry stable `data-help-topic` ids for navigation in any language and keep 44px
  targets at 320px. The controller starts on the first entry; an open topic starts on its `data-pad-scroll` heading so
  Up/Down scrolls that prose before reaching Back. Both levels pass `restoreFocus: false`, so the entry that opened a
  topic takes focus on return instead of an earlier visit's remembered control. Content stays bundled and offline,
  with unchanged keyboard, controller and native-touch scrolling. Reuse
  [packages/web/src/app/screens/help/HelpScreen.test.ts](packages/web/src/app/screens/help/HelpScreen.test.ts) and
  `ArchitectGuide.test.ts` for the index and per-topic content in all four locales, and `openHelpTopic` in
  [e2e/harness.ts](e2e/harness.ts) for the help, gamepad, touch and compiled-offline browser cases.
  **Before/After pictures:** The basics (a full T-spin double) and every Architect blueprint show a `BoardDiagram`:
  an inline, `aria-hidden` SVG of the bottom eight rows of a well before and after one placement, with a localized
  caption as the readable description. [diagrams.ts](packages/web/src/app/screens/help/diagrams.ts) holds only the
  stack letters and the piece (type, rotation, leftmost column, optional final spin); `diagramFrames` drops it,
  clears full rows and finds the T's filled corners, so the picture cannot drift from its own data. Captions
  interpolate the blueprint target, `ROOFLINE_MAX_SPREAD` and `LOW_PROFILE_MAX_HEIGHT`. `diagrams.test.ts` plays
  each picture through the real reducer on a standard well and requires the engine board to match the After
  picture, the T-spin to score `full`, and `architectPlacementProgress` to credit each blueprint (with Roofline and
  Low Profile failing before the placement), so a rules change that breaks a picture fails the test. No raster
  assets, sprites or canvas: the SVG is bundled text and works offline.
  The Powers topic reuses the same figure (`DiagramFigure` in `BoardDiagram.tsx`) through `PowerDiagram`: Purge, Dump,
  Drift and Quake show a well before and after, Reverse a left press moving the piece right, and Blackout and Cargo
  a Next queue; Haste has no picture, since faster gravity does not show in a still frame. [powerDiagrams.ts](packages/web/src/app/screens/help/powerDiagrams.ts)
  builds each After picture with the engine's own functions (`clearRows`, `dropOnTop`, `rotateColumnsLeft`,
  `shakeTopRows`, fixed seeds for the random draws), and `powerDiagrams.test.ts` replays each one through the
  reducer (charged lock, queued dump, `driftingFor`, `quakingFor`, `reversedFor`, `blindFor`, `applyCargo`) and
  requires the same board or queue. Captions interpolate the powers' constants.
- **Settings is a section list, grouped by concept.**
  [packages/web/src/app/screens/settings/SettingsScreen.tsx](packages/web/src/app/screens/settings/SettingsScreen.tsx) opens on
  the entries in [settingsSections.ts](packages/web/src/app/screens/settings/settingsSections.ts): General (Language),
  Gameplay (Rotation mode, Soft drop speed, Hold to slide, auto shift delay/speed, Focus my board, Screen rotation), Controls (Tap rotates,
  per-seat key/pad bindings, Reset all layouts, read-only Tactics controls), Audio (Sound, Sound volume, Sound theme, Individual sounds, Music, Music volume,
  Music version), Graphics (Background animation, Background collisions, Well effects, Streak effects, Leaderboard race,
  Reduce motion, Automatic tuning) and Data (Reset local stats; Delete my account, signed-in only), in that order. Gameplay,
  Controls, Audio and Graphics have their own component files beside the shell; General and Data render inside it (Data's
  Delete my account comes from `DeleteAccountSettings.tsx`). The shell
  keeps shared state: saved settings, the audio preview engine, key/pad capture and the reset dialog.
  Both Data confirmations use the shared [ConfirmationDialog.tsx](packages/web/src/app/screens/settings/ConfirmationDialog.tsx)
  (modal, priority-30 controller scope, Cancel first, closed before focus returns); the shell disables its own menu
  scope while either is open.
  **Reset to defaults** lives on the list only and resets every setting. The list's return is **Done**; an open section's
  is **Back** and climbs one level (MenuScreen, controller B and system Back alike), restoring visible focus to that
  section's entry, like How to play. Entries carry stable `data-settings-section` ids and the open section's `h2` carries
  `data-settings-open`; both levels pass `restoreFocus: false`, and each names its own `data-pad-initial` control.
  Controller Left/Right slider and language adjustment stay in the shell's `onAdjust`, keyed by `data-setting`. Reuse
  [SettingsScreen.test.ts](packages/web/src/app/screens/settings/SettingsScreen.test.ts) for the list and per-section
  content in all four locales, and `openSettingsSection`, `leaveSettings` and `chooseLanguage` in [e2e/harness.ts](e2e/harness.ts)
  for browser flows; the list/section/system-Back cases live in [e2e/help.spec.ts](e2e/help.spec.ts).
- **Graphics settings:** `backgroundAnimation`, `backgroundCollisions` and `wellEffects` in `InputSettings` default to
  on, are device-local and validated as booleans on load without a `SETTINGS_VERSION` bump. `leaderboardRace` (Leaderboard
  race, default on, same validation) turns the whole Daily race off (see Daily race).
  `RenderFrame.backgroundPieces`/`backgroundCollisions`/`wellEffects` carry them from `MatchPresentation`, so local,
  online and every replay honour them (collisions: see Backdrop piece collisions). Background off draws only the baked dark
  backdrop, with no floating pieces, in real-time wells and on the Tactics table (`Backdrop.init` options, read once at
  mount; a static backdrop runs no frame loop). OS reduced motion still freezes pieces that are shown. Well effects off
  resets and ignores the cosmetic `EffectState` (line flash, particles/bursts, shake, combo pulse, level surge, hard-drop
  trails, Cosmic impacts) and draws Cosmic warnings the still way reduced motion does: the markers stay, the approaching bolt
  does not. Neither switch changes simulation, audio cues, sprites or buffers, and the Tactics turn animation is unaffected.
  Reuse the background/Canvas2DRenderer/Canvas2DBackdrop/MatchPresentation/persistence unit cases and the held-clock
  `graphics settings` frame-checksum cases in [e2e/gameplay.spec.ts](e2e/gameplay.spec.ts).
  **Reduce motion** (`reduceMotion`: `system` default, `on`, `off`) decides the canvas's reduced-motion flag through
  `prefersReducedMotion` in [packages/web/src/app/platform/reducedMotion.ts](packages/web/src/app/platform/reducedMotion.ts):
  `system` keeps following the OS `prefers-reduced-motion` query (Remote Desktop sessions often report reduce), `on`/`off`
  override it. Every canvas consumer reads it instead of `matchMedia`: `MatchPresentation.configure` (background drift,
  approaching Cosmic bolts and impact particles, shake, combo pulse) and, once per mount, the Tactics backdrop, turn
  animation and playback pacing. Ordinary lock/clear sparks and line flashes stay under reduced motion (only Well effects
  removes them; `e2e/bot.spec.ts` asserts clear particles with `reduce`). CSS
  `@media (prefers-reduced-motion)` rules in menus/HUD deliberately stay OS-driven. Unknown stored values fall back to
  `system` without a `SETTINGS_VERSION` bump. Keep `reducedMotion.test.ts`, the MatchPresentation/persistence/Settings
  cases and the `reduce motion overrides the system preference` browser cases, which emulate both OS preferences.
- **Streak heat (cosmetic momentum feedback):** every real-time board, CPUs included and every match type, locally,
  online and in replays, gets a heat value 0-1 from the pure, client-only `StreakTracker` in
  [packages/web/src/app/streak/streakHeat.ts](packages/web/src/app/streak/streakHeat.ts). It reads only public snapshot
  stats (`piecesPlaced`, `lines`, `combo`, `backToBack`) against `snapshot.tick`, so pauses and the 20Hz online cadence
  never count, and never touches the simulation, wire, replays or scores. Target heat takes, for pieces and for lines, the
  larger of a surge over the board's own slow (45s) average after a 10s warm-up and an absolute fast pace (1-3 pieces/s,
  0.3-1 lines/s, so a steady Ace stays hot), plus combo and back-to-back; it rises over about 0.5s and falls over 3s,
  and once no piece has locked for 3s its target drops to zero so it decays from there. Tiers Warm/Hot/On fire start at 0.35/0.6/0.85 with 0.1 hysteresis. All values are
  initial playtest tuning at the top of that file. `MatchPresentation` tracks every board, publishes `MatchHudState.streaks`
  (tier plus a tier-up counter) only when a tier changes, queues a `pulse` and a `{ kind: 'streak', tier }` fx on tier-up,
  and passes `BoardFrame.heat` and `RenderFrame.backgroundHeat` (both omitted at zero). The first snapshot, hidden
  snapshots and catch-up never count as a tier-up; catch-up is any snapshot more than 60 ticks (`CATCH_UP_TICKS`) past the
  previous one, as a reconnect delivers (live snapshots are 1-4 ticks apart), so its tier updates silently while later live
  tier-ups still celebrate. A seek, a finished board and the setting turning off clear it silently.
  **Online rivals:** when an online page owns a seat, only the owned board (its shared well included) keeps full
  effects. Every other board's `BoardFrame.subtleHeat` draws the outline glow only (no heat wash, embers or
  fireworks), its tier-ups queue no pulse or burst, and `backgroundHeat` follows the owned board alone. Instead
  `MatchHudState.streaks` marks the rival entry (`rival: true`) and the HUD shows a 2.5s, CSS-timed, `aria-hidden`
  alert (`data-rival-alert`, flame plus Warm/Hot/On fire, flame only on labels under 72px) over that board's first
  name label for every live tier-up, keyed by `rises`. The entry carries `alert: true` only while its current tier
  came from a live rise; cooling to zero or a quiet catch-up rise clears it, so a remount never replays an old
  alert, catch-up stays silent and nothing covers the owned well.
  Local shared-screen play, watchers and replays keep full effects on every board. Keep the online rival cases in
  `MatchPresentation.test.ts`, the subtle cases in `BoardView.test.ts`/`celebration.test.ts`, the rival alert cases
  in `StreakHud.test.ts` and the rival Ace case in [e2e/online.spec.ts](e2e/online.spec.ts), which shares
  `streakGlow` from [e2e/harness.ts](e2e/harness.ts) with the bot case.
  Visuals: [BoardView.ts](packages/web/src/render/canvas2d/BoardView.ts) fades in (from heat 0.1, never popping) layered
  outline strokes and a bottom-up `lighter` wash in [heatColor.ts](packages/web/src/render/canvas2d/heatColor.ts)'s cached
  cyan-magenta-gold `#rrggbb` palette (it must stay hex: `withAlpha` parses only hex, and an invalid gradient colour throws
  and stops the frame loop), plus rising embers. The outer glow strokes reach about 22px beyond a well, so
  `Canvas2DRenderer` draws every board's `drawGlow` first, clipped out of all well rectangles, before any board renders:
  a hot well never paints over a neighbour's cells. [celebration.ts](packages/web/src/render/canvas2d/celebration.ts)
  launches fireworks beside the wells (behind them, never over play) on tier-up, on clears from heat 0.3 and steadily while
  warm; the background drifts up to 4x faster through extra scene time (exactly the ordinary path at zero heat), brighter
  and faintly tinted, and each floating piece gains a heat-coloured rim (three filled outline layers clipped out of its
  own blocks, sharing the pit glow's `heatGlow` fade and `heatBreathe` pulse from `heatColor.ts`). The rim follows the
  piece's traced outline (`pieceOutline` in `background.ts`), each layer an outward offset with small fixed corner
  radii (4 tile px outer, 2 in the notches of L/J/S/Z/T), so the rim stays squarish at every layer rather than
  ballooning; per-block rectangles left square notches. No `shadowBlur`, no
  screen flash, no sprite or buffer rebuild. Well effects off removes the well and
  firework visuals; Reduce motion stops embers, fireworks, pulsing and the faster drift; Background animation off removes
  the background part. Particles are capped (16 rockets, 1260 sparks, 162 embers per board, existing 420 per board) with
  swap-removal, and `Canvas2DRenderer` halves the rocket/spark/ember caps for five or more boards or a canvas under 600px.
  **Frame governor:** `FrameGovernor` ([frameGovernor.ts](packages/web/src/render/canvas2d/frameGovernor.ts)) watches the
  interval of each rendered frame that shows streak effects (heat on a well or the background) and, when at least a
  quarter of a 30-frame window misses 60 Hz (intervals over 1.12/60 s), steps effect quality down by 0.25 to a floor of
  0.25. Quality scales the firework, ember and lock/clear particle caps; trims the well glow outlines (four to at least
  two) and floating-piece halo layers (three to one), innermost kept; at half quality and below drops the full-screen
  heat tint and the combo pulse's three-pass colour split (a single blit instead); and lowers the canvas render
  resolution to `min(1, 0.45 + 0.6 x quality)` of the device pixel ratio, never below one pixel per CSS pixel (the
  resize keeps the layout, so HUD and touch geometry are unaffected). Measured with GPU acceleration off at
  1920x1033 and DPR 1.25 with two Ace boards on fire, it took 27.5 fps to 53; installed Chrome and Edge with GPU
  held 60 with every effect on, so the remaining gap is the device's own compositing. It ignores the first 90 judged
  frames, gaps over 0.25 s (hidden tab, pause, stall) and discontinuities, and never steps back up within a match, so
  effects do not flicker. It judges `RenderFrame.frameInterval` (the raw interval; `delta` is capped at 0.1 s for
  animation) and only frames that draw streak effects: heat on a well with Well effects on, or background heat with
  Background animation on. It keeps judging at the floor, so `effectReport().smooth` is false whenever any window
  missed 60 Hz. A renderer `init` starts at the supplied `effectQuality`, full when omitted. Displays faster than
  60 Hz never count as late. It is cosmetic only: no simulation, input, audio or HUD change. Keep `frameGovernor.test.ts`
  and the trim case in `Canvas2DRenderer.test.ts`.
  **Learned level:** each match starts at the level this device last settled on (`RendererOptions.effectQuality`, from
  `loadLearnedEffects()`), not always full. On disposal `MatchPresentation` reads the renderer's optional
  `effectReport()` and `learnFromMatch` ([effectLearning.ts](packages/web/src/app/session/effectLearning.ts)) stores the
  outcome: a step down becomes the next start; at least 600 judged streak frames with no missed window count a clean
  match (a slow match at the floor is not clean), and
  two clean matches at a level try one level higher, so improved conditions are picked up. Calm or short matches teach
  nothing and write nothing; replays never learn (`learnEffects: false`), keeping viewing storage-free (the compiled
  offline replay case in `security.spec.ts` asserts `neonfall.v1` is unchanged).
  Opening a finished game's in-place **Replay** disposes that game's session first, so the game itself may write
  `learnedEffects` at that moment when the governor stepped down under load. Browser checks that viewing writes
  nothing take their `neonfall.v1` baseline once the replay viewer is showing (the local replay cases in
  [e2e/gameplay.spec.ts](e2e/gameplay.spec.ts)), not on the results screen.
  It is stored as `learnedEffects` beside, not inside, `settings` in `neonfall.v1`, so an in-match settings save
  from a stale copy cannot undo it; invalid stored values mean full quality. **Reset to defaults** clears it
  (`forgetLearnedEffects`). Settings > Graphics ends with a read-only **Automatic tuning** panel (`data-auto-tuning`):
  effect level, the render resolution it uses (`renderScaleFor` in `render/effectQuality.ts`) and clean matches toward
  the next level, for support. Keep `effectLearning.test.ts`, the persistence, MatchPresentation, renderer and Settings
  cases, and `graphics shows what automatic tuning learned` in [e2e/help.spec.ts](e2e/help.spec.ts).
  Audio: one synthesized build-up pulse (`buildUp` voice, a bright rising double pluck, every sound theme) scheduled
  ahead on the audio clock by `AudioEngine.setBuildUp(bpm, intensity)`, 60-170 BPM from heat 0.12, louder and up to a
  fifth higher with heat (only this pulse rises in pitch), following the board audio
  policy (owned board online, first board in replays, hottest board locally). It stops while paused/hidden (music
  suspension), with sound effects off, on finish, seek and disposal, and while the danger heartbeat plays; every stop
  also cancels the beats already queued up to 0.3s ahead. Ordinary cues keep their pitch and the music its
  tempo: speed-ups, pitch ladders and tier stingers were tried and rejected. **Danger heartbeat:** separately, and
  regardless of Streak effects, a lub-dub `heartbeat` (`AudioEngine.setHeartbeat`) starts once the audible board's locked
  stack reaches the top five visible rows (`dangerLevel` in [packages/web/src/audio/danger.ts](packages/web/src/audio/danger.ts),
  one fifth per row) and quickens from 70 BPM on the fifth row to 170 at the top, louder as it rises. Online it follows
  the owned board (first for watchers and replays); locally, the most endangered board with a human pilot, or any board
  when only CPUs play. It stops on finish, seek, pause and with sound effects off, and the build-up waits while it
  plays. The two pulses share one scheduler with independent timers. Keep `danger.test.ts` and the danger heartbeat
  cases in `MatchPresentation.test.ts` and `AudioEngine.test.ts`. The HUD shows a flame chip
  (`data-streak-tier`, Warm/Hot/On fire in EN/FR/JA/RU, icon-only when compact) in the combo/back-to-back row under the
  well, popping on each tier-up. A compact lane fits only two badges, so there the flame yields while both combo and
  back-to-back show. **Streak effects** (`streakEffects`, Settings > Graphics, default on, device-local,
  validated as a boolean without a `SETTINGS_VERSION` bump) turns all of it off. Tactics is unaffected. Keep
  `streakHeat.test.ts`, `heatColor.test.ts`, `celebration.test.ts`, `StreakHud.test.ts`, the streak cases in
  `MatchPresentation.test.ts`, `AudioEngine.test.ts`, `Canvas2DRenderer.test.ts`, `background.test.ts`, persistence and
  Settings tests, and the `streak effects` Ace case in [e2e/bot.spec.ts](e2e/bot.spec.ts) (real glow pixels and chip at
  390px and desktop, then none with the switch off). Pulse audibility on real speakers is not automated.
- **Menu backdrop:** every non-match screen (main view, submenus, Settings, How to play, About, Leaderboard,
  Online Play, lobby, Daily, tournament and the rest) shows the same floating-piece scene through one
  [BackdropCanvas](packages/web/src/app/menu/BackdropCanvas.tsx), a fixed `z-index: -1` canvas marked `data-backdrop`.
  `App` mounts it outside `AppRoutes`, so it keeps drifting across menu navigation, and unmounts it on
  `MATCH_SCREENS` (local/Daily games, Tactics, every replay) and the online game screens, which paint their own scene;
  only one scene loop runs at a time. Tactics' table reuses the same component. It follows Background animation and
  Reduce motion live through `subscribeSettings` in `persistence.ts`, re-creating the `Backdrop` without a reload;
  Background collisions instead switches the running scene through `setCollisions`.
  Tests asserting that no match canvas remains must use `canvas:not([data-backdrop])`. Keep the `menus share one
  drifting backdrop` and `turning background animation off` cases in [e2e/background.spec.ts](e2e/background.spec.ts).
- **Backdrop piece collisions:** the six floating pieces rebound off each other, in menus and in-match alike, while
  the Graphics **Background collisions** switch (`backgroundCollisions`, default on, device-local, validated as a
  boolean without a `SETTINGS_VERSION` bump) is on. It is shown only while Background animation is on and travels as
  `RenderFrame.backgroundCollisions` from `MatchPresentation` and as `BackdropOptions.collisions` plus
  `Backdrop.setCollisions`, which `BackdropCanvas` calls so toggling it never re-creates the menu scene. Off, pieces
  pass through each other and any earlier bump, sideways, vertical or tilt, eases back through damped springs onto the
  original drifting path. A scene that starts with collisions off matches the former time-only formula, measured on
  the scene's own clock, which starts at its first animated render (not the caller's absolute time).
  [backgroundMotion.ts](packages/web/src/render/canvas2d/backgroundMotion.ts) keeps each piece's original sideways
  sway and tilt as its path and integrates its vertical drift, which relaxes back to the piece's own speed. Collision
  impulses add sideways/tilt offsets that ease back onto the path through critically damped springs, so energy never
  accumulates. Collision shapes are four oriented squares at the exact baked block centers (`spriteCells`, shared with
  `bakePiece`), each 18.75 tile px half-extent so the outline is covered: circles let rotated corners poke several
  visible pixels into neighbors. A bounding-circle check (15 pairs) gates per-block separating-axis tests (four dot
  products each, only for blocks within reach). Contacts weight every overlapping block pair by depth, so square
  hits push straight and off-center hits spin; when block normals disagree (deep or interlocked overlap) separation
  falls back to the center line. The rebound normal leans on a sideways-biased center line so pieces sharing a lane
  glance aside and slide past, while overlap correction always uses the true separating axis. Restitution 0.8 applies
  only above 2px/s (slower touches settle) and correction is capped at 1.5px per step. An overlap deeper than a quarter
  of a block's half-size can only come from switching collisions on or resizing, never from one step's approach, so it
  separates by capped correction alone with no rebound. Offscreen pieces collide too,
  so overlaps created by wrapping resolve before they come into view. A fresh layout or resize separates overlaps
  without rebound on the next step when collisions are on; a resize while they are off leaves that to the deep-overlap
  rule once they are switched on. Steps are at most 1/30s
  and one call simulates at most 0.25s, so a long gap never bursts. Reduced motion and Background animation off draw
  the static layout and only `synchronize` the clock, so turning animation back on resumes without catching up; a
  palette-only `configure` keeps the motion and a resize scales it. No `Math.random`, no per-frame allocation, no
  extra draw calls (measured under 1µs per frame). Measured worst visible overlap is about 0.4px at 320px to 2560px
  widths and 30-144Hz. Constants are visual tuning, not a physics guarantee. Keep
  [backgroundMotion.test.ts](packages/web/src/render/canvas2d/backgroundMotion.test.ts) (geometry, centered/off-center
  impacts, rotated corner pokes, energy/momentum, slow settle, ten-minute bounded runs at phone/desktop/landscape
  under 1px overlap by an independent outline-sampling measure, collisions off and on→off returning to the original
  x/y/tilt path, deep approaching overlaps parting without rebound, resize while off, gap cap, synchronize, resize), the
  per-frame stepping and collisions-off path cases in `background.test.ts`, the Canvas2DBackdrop `setCollisions` case,
  and in [e2e/background.spec.ts](e2e/background.spec.ts) the `floating pieces rebound instead of overlapping` and
  `drift through each other with collisions off` cases (the real `BackgroundView` in Chromium at 390px and 1440px,
  drawn poses checked against the former time-only path that overlaps by more than 10px) and the `background
  collisions switch` case (live toggle without re-creating the scene, hidden with Background animation off, saved
  across reload). The help.spec Settings case checks its default and fit.
- **Results open on the score, not on Play again.** `MatchOverOverlay` gives `data-pad-initial` to the
  `Player statistics` region in [packages/web/src/app/hud/ResultsCards.tsx](packages/web/src/app/hud/ResultsCards.tsx)
  and passes `restoreFocus: reviewing` to `useMenuNavigation`, which is false for the results card, so a match that
  ends under the player's own drop presses cannot be restarted by the next one and a previous game's remembered
  button cannot be re-focused. `restoreFocus`
  defaults to true, so menus keep their remembered focus unless they explicitly opt out (results and How to play do). Confirm on the panel does nothing, Up/Down scrolls
  the statistics and then reaches the actions, and Left/Right still changes player. Board review is the true branch,
  so it keeps its own remembered focus and the existing Results control; leaving review reopens the results on the
  statistics panel. The one exception is coming back from that game's replay (`focusReplay`): the player chose Replay,
  so focus returns to it (see Replay on every results screen). Keep the results-focus cases in
  [packages/web/src/app/hud/Overlay.test.ts](packages/web/src/app/hud/Overlay.test.ts) and the controller regression
  in [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts), which must finish a match with pad presses: keyboard or pointer
  input clears the gamepad focus mode. Rate rows (Pieces / sec, Lines / piece, Lines / sec, War's Attack / min) use
  each board's own `elapsedTicks` and show zero rather than NaN; check them in `ResultsCards.test.ts` and the
  review/watcher-review browser cases.
- **Credits & licenses** is the last About entry and shows compact names grouped by license.
  Its **License notices** button opens the in-game reader without changing the URL or opening another tab.
  Preserve wrapping/selectable text, abortable loading, error/Retry states, and keyboard/gamepad return focus.
- **Terms & legal notice** has its own page in
  [packages/web/src/app/screens/about/LegalScreen.tsx](packages/web/src/app/screens/about/LegalScreen.tsx), separate from Credits.
  Its entry appears only on About, second in the vertical list (Server status, Terms & legal notice, Privacy & data,
  Credits & licenses), never on the main title page; retain single-line labels and 44px targets at 320px, 390px and desktop
  widths. Controller Up/Down moves between those entries. Do not show the legal text inline or add
  entries to submenus or gameplay. Both documents are readable on the legal page, using the shared bottom Back
  control, keyboard Escape and menu controller scrolling. Return restores visible focus to its About entry.
  The text is bundled for offline reading, not fetched documents, an acceptance gate, or a stored record of consent.
  Preserve the hobby-project status, qualified warranty/liability language, mandatory legal-rights exceptions,
  third-party licenses and a pointer to Privacy & data. Do not promise blanket immunity, invent an
  operator identity/contact/jurisdiction, or treat these generic terms as a reviewed privacy policy or rights clearance.
  Keep 44px controls, selectable wrapping text, unchanged initial focus and keyboard/controller/native-touch access.
  Reuse the legal-page cases in [e2e/help.spec.ts](e2e/help.spec.ts), controller and touch suites, and the compiled
  offline PWA case for content, About entry/return, main-menu and submenu absence, scroll, storage isolation and narrow layouts.
- **Privacy & data** ([packages/web/src/app/screens/about/PrivacyScreen.tsx](packages/web/src/app/screens/about/PrivacyScreen.tsx),
  screen `privacy`) is the third About entry, before Credits & licenses, English-only like the legal page (entry label included), and reuses its
  `DocumentPage` reader from `LegalScreen.tsx` with the same Back/Escape/controller/touch behavior and return focus
  (`about.focus: 'privacy'`). It is a plain description of current data handling, not a reviewed privacy policy:
  what the browser stores, Offline/guest play, Google `openid` sign-in, room visibility, score/replay/country
  storage and retention, pseudonymous server logs and their 30-day retention, service providers and account deletion.
  It owns the public online activity disclosure the Legal notice used to carry, including the guest `~` marker. Keep each claim true to the code
  and `infra/deploy.json`: changing storage keys, retention, logged fields, sign-in scope or deletion must update this
  text and its last-updated date in the same change. Do not name Azure regions, which change with the shard map.
  Reuse the privacy-page case in [e2e/help.spec.ts](e2e/help.spec.ts), the About order check in
  [e2e/connectivity.spec.ts](e2e/connectivity.spec.ts), the legal controller/touch cases (which extend to it) and the
  compiled offline reader case in [e2e/security.spec.ts](e2e/security.spec.ts).
- **Server status** ([packages/web/src/app/screens/status/ServerStatusScreen.tsx](packages/web/src/app/screens/status/ServerStatusScreen.tsx))
  is a technical, English-only (`lang="en"`) page; only its About entry label is localized. The entry is first
  on About and is disabled while Offline, like Leaderboard; the screen is in `BACKEND_SCREENS`, so going
  Offline while it is open returns home. On open and on each **Refresh** it calls `inspectShardInstances` in
  [packages/web/src/net/shards.ts](packages/web/src/net/shards.ts): a forced shard-map re-read, then up to three
  sequential `/health` samples per slot (5s each, at most four slots at once, through `backendRequest`), with the
  median as the ping. It lists every mapped shard as `Shard N` and each deployment slot (`a`/`b`, or `Primary` for a
  map without instances) with Active/Standby/Drained/Warming up/Restoring/Handing over/Not reachable/Incompatible
  (from `slotStatusLabel`), ping, host, whether the map routes to it, build, rooms, protocol range, accepting,
  generation and successor, plus the slot process's uptime (`/health` `uptimeSeconds`, from `process.uptime()`,
  shown as its two largest units such as `up 2d 3h` by `formatUptime`; it restarts with every app restart).
  Show `in map` as ordinary detail text beside that metadata, not as an outlined tag; the tag remains for
  shard-level `no new rooms` state.
  Above the shards it shows the version line: this page's `__APP_VERSION__` (`data-page-build`) and the site's
  published build from `fetchSiteVersion` (`data-site-build`, `unavailable` when unreadable), re-read on each Refresh;
  About no longer shows any build line.
  No regions and no polling. A new refresh aborts the previous one, and unmount aborts
  both. Reuse `shards.test.ts`, `serverStatus.test.ts` and the server status cases in
  [e2e/connectivity.spec.ts](e2e/connectivity.spec.ts) (entry order and 44px size, real backend probe, Refresh
  re-probing, Back focus, Offline disabling) at 320px and desktop.
- Public license notices list module names without package versions. Preserve copyright dates and license identifiers,
  and retain the complete attribution and license text in the source document and the offline in-game reader.
  [packages/web/public/third-party-notices.txt](packages/web/public/third-party-notices.txt) is the single notice source.
  Retain its dependency, bundled Workbox, music/sample, and data notices when regenerating dependency credits;
  this is not an exhaustive transitive-dependency inventory.
  Explicitly precache it in [packages/web/vite.config.ts](packages/web/vite.config.ts); the ordinary asset glob excludes text files.
  Keep the DB-IP attribution on [packages/web/src/app/screens/leaderboard/LeaderboardScreen.tsx](packages/web/src/app/screens/leaderboard/LeaderboardScreen.tsx)
  as plain, non-focusable text (`data-attribution`, "IP Geolocation by db-ip.com"), never a link: the app
  opens no external web page anywhere, so an embedding host cannot be left. Google sign-in's popup is the only
  exception. New attributions or references likewise show their address as text. Unresolved: the bundled notice
  still records DB-IP's request for a link back to db-ip.com; plain text is the owner's product decision and
  needs confirmation against DB-IP's terms, not removal of that notice.
- Preserve reduced-motion behavior, keyboard focus, gamepad focus restoration, and text fit on narrow screens.
  Web Audio activation needs a trusted user gesture; keep music/sound behavior consistent through pause, backgrounding,
  countdowns, and disposal. Presentation ownership is in
  [packages/web/src/app/session/MatchPresentation.ts](packages/web/src/app/session/MatchPresentation.ts).
- **Audio boards:** live local play (`allBoardsAudible`, set by `MatchSession` for pausable non-replay sources)
  sounds every board's events, humans and CPUs alike, including after P1 tops out; each sound kind plays at most
  once per received snapshot so simultaneous boards never stack the same cue. Online play sounds only the owned
  board (the first board for watchers) and replays only the first board. Keep the `local multiplayer audio` cases
  in `MatchPresentation.test.ts` and the three-Ace case in [e2e/audio.spec.ts](e2e/audio.spec.ts), which expects one
  cue per distinct tick and kind across all boards.
- Music defaults to **On**, **25%**, and **Country** in
  [packages/web/src/input/settings.ts](packages/web/src/input/settings.ts). Settings > Audio lists Country (default,
  leftmost), Oldies and Oriental. **Oldies** is only the label of the stored `original` version (theme-original.mp3):
  keep the `original` ID so saved choices survive. Preserve saved mute, volume, and genre preferences when changing
  defaults; only fresh or invalid stored values take the default.
  [packages/web/src/audio/AudioEngine.ts](packages/web/src/audio/AudioEngine.ts) maps Country to
  [packages/web/public/music/theme-country-western.mp3](packages/web/public/music/theme-country-western.mp3). Muted selections must not load
  new tracks; changes made while suspended take effect on resume.
- **Music never uses a media element.** A playing `HTMLAudioElement` makes Android Chrome (tab or installed app) show a
  "site is playing media" notification with its own pause button, which a game should not have. `AudioEngine` fetches
  the track, decodes it with `decodeAudioData` and loops an `AudioBufferSourceNode` through a dedicated music gain on
  the shared `AudioContext`. Suspend records the loop position and resume starts a fresh source there; switching music
  off or changing version rewinds. A late download never starts a track that was stopped, suspended or disposed.
  One decoded track (about 40 MB of PCM for a ~100 s stereo track) is kept module-wide so each new match's engine
  reuses it; any engine configured with music Off releases it, a version change replaces it, a replaced or
  released download is aborted and never decoded, and a failed download is retried on
  the next start. The whole file must download before music starts, unlike streaming. The recorded effects are
  likewise kept module-wide once decoded, so later matches neither request nor decode them; only the first match of
  a page load fetches them, and a download cut short by disposal caches nothing. Unit coverage lives in
  [packages/web/src/audio/AudioEngine.test.ts](packages/web/src/audio/AudioEngine.test.ts), whose fake `Audio`
  throws. Browser cases use `observeMusic`/`playingMusic`/`playingTracks` in [e2e/harness.ts](e2e/harness.ts), which
  name each looping source by the `/music/` file its buffer was decoded from, and `mediaElementPlays` must stay 0
  (audio version selection and the compiled-CSP case assert it). Effect counters must skip looping sources.
  Playwright cannot show the notification itself; check a real Android device after touching music playback,
  including a listen across the loop point.
- **Music and recorded effects ship with the app.** The Workbox `globPatterns` in
  [packages/web/vite.config.ts](packages/web/vite.config.ts) include `mp3`, with `maximumFileSizeToCacheInBytes` raised
  to 4 MiB because the tracks are 2-3 MB (above Workbox's 2 MiB default, which would silently skip them). The service
  worker therefore installs all three tracks, the four Classic effects and the 30 Retro/Zen theme effects (about 7.7 MB
  of the ~9 MB precache) on the first visit,
  whatever the music setting, and an installed app keeps music and recorded effects with no connection even if music
  never played before. "Muted selections must not load new tracks" still governs the page's own `AudioEngine` requests,
  not the service worker install. Precache revisions come from file hashes, so a changed track downloads again once.
  Adding a larger track needs the size limit raised or it drops out of the bundle. Keep the compiled case
  `music and recorded effects ship with the app and play offline without an earlier play` in
  [e2e/security.spec.ts](e2e/security.spec.ts): every track and effect cached after a music-off first visit, then
  offline music and a recorded Zen effect served by the service worker. Ordinary E2E blocks service workers.
- **Sound themes:** `soundTheme` in `InputSettings` (`zen` default and leftmost in Settings, then `classic`, `retro`) is device-local, validated on
  load by `isSoundTheme` without a `SETTINGS_VERSION` bump, and reaches every `AudioEngine` through `audioSettings`
  (matches, Settings, Tactics, tournament countdown). [packages/web/src/audio/soundThemes.ts](packages/web/src/audio/soundThemes.ts)
  maps each theme's sound kinds to recordings: Classic keeps its four samples and synthesized `VOICES`; Retro and Zen
  cover all fifteen recorded kinds, countdown included (only the two pulses stay synthesized). The engine loads only the selected theme while effects are on, and any
  recording not yet decoded plays the Classic voice, so no download ever delays a cue or the countdown. MP3 encoding pads
  the start with silence, so each decoded sample starts past its leading silence (`leadingSilence`, below 0.001,
  capped at 50ms). Themed countdown recordings are scheduled on the audio clock like the voices and cancel with them.
  Settings > Audio shows the picker only while Sound is On; choosing a theme previews drop, clear and four-line clear 0.4s
  apart once its recordings load (at most 1s, then the Classic voices). Not offered in the pause menu.
  **Individual sounds:** below the theme, while Sound is On, a collapsed **Show sounds** disclosure (`data-sound-groups`,
  `aria-expanded`) lists one On/Off row per group in `SOUND_GROUPS` ([soundGroups.ts](packages/web/src/audio/soundGroups.ts)):
  piece drop, hold, line clear, 4-line clear, bad placement, level up, race milestones, Cosmic attacks, countdown, game
  over, streak build-up, danger heartbeat and leaderboard overtakes (`overtake`, `personalBest`), covering every `SoundKind` exactly once (a compile-time check in
  `soundGroups.test.ts`). The device-local `mutedSounds` setting stores only the groups switched off, so any new sound
  starts on; unknown entries are dropped on load without a `SETTINGS_VERSION` bump. `AudioEngine` skips muted kinds in
  `play`, scheduled countdowns/previews and the two pulses, everywhere that reads `audioSettings` (matches, Tactics,
  tournament countdown, Settings). Turning a group back on previews it once; turning one off also cancels its queued
  preview, countdown and playing sample. The master Sound switch still silences
  everything. Keep `soundGroups.test.ts`, the muted case in `AudioEngine.test.ts`, the persistence/Settings cases and
  `individual sound switches` in [e2e/audio.spec.ts](e2e/audio.spec.ts) (320px fit, persistence, a muted drop staying
  silent in a real match).
  The files are rendered offline by [scripts/generate-sfx.mjs](scripts/generate-sfx.mjs) (`npm run generate:sfx`,
  needs ffmpeg with libmp3lame) into `packages/web/public/sfx/<theme>/<kind>.mp3` and committed; edit a recipe and
  regenerate rather than hand-editing files. Keep low sounds' energy above roughly 300 Hz: a 98 Hz Zen gong was
  inaudible on laptop and phone speakers.
  **Four-line clear voices:** Retro's and Zen's `fourLineClear` are exclamations in an invented "Neonfall language"
  (no real words, no samples), rendered by [scripts/neonfall-voice.mjs](scripts/neonfall-voice.mjs) through a recipe's
  `voice` field: Retro a six-singer choir calling "ka-lu-MEI-aa!" (`kalumeia`), Zen a raspy "o-RRAA-thii!" battle
  cry (`orrathi`). It is a source-filter synthesizer (Rosenberg glottal pulses with jitter, shimmer and pulsed breath
  through five vocal-tract resonators, plus a damped room), seeded so regeneration is byte-identical. Only the choir's
  lead articulates its opening k: six staggered k bursts sounded like a crackle. These two clips may run to 3 seconds
  (2.74 s and 2.07 s) for their room tail; every other themed sound stays within 2 seconds. Classic is unchanged.
  The Daily race cues use the same voice: Retro's choir calls "zii-VAA!" (`zivaa`) and cheers "o-la-VII-ra!"
  (`olavira`), Zen's raspy voice "za-ROO!" (`zaroo`) and "o-la-VII-ra!" (`olaviraShout`); Classic synthesizes a
  whoosh-ping and a rising arpeggio. The choir layout is shared through `choir()`, and regeneration leaves every earlier
  file byte-identical. Because Zen is the default, a fresh page fetches all fifteen Zen recordings;
  browser cases that measure Classic's four samples or synthesized voices (three-Ace clears, Cosmic, countdown beeps)
  store `soundTheme: 'classic'` first. Reuse `generate-sfx.test.mjs`, `soundThemes.test.ts` (every file exists),
  the theme cases in `AudioEngine.test.ts`, persistence/Settings tests and `sound theme selection` in
  [e2e/audio.spec.ts](e2e/audio.spec.ts), which checks real decoded offsets, theme-only requests and in-match playback.
  **Bad placement cue:** a lock that leaves a new covered hole plays `badPlacement` after its lock sound: Retro and Zen
  share a sighed "oh-muu..." in the same Neonfall voice (`ohmuu`, 1.33 s), Classic a soft synthesized falling pair.
  `createsHole` in [packages/web/src/audio/badPlacement.ts](packages/web/src/audio/badPlacement.ts) reads only the
  public board after the snapshot's events: some lock cell has an empty cell below it in a column with nothing above
  the piece (so tucks under an overhang do not count). It stays silent when the same events also clear lines, add
  garbage, fire a power or land a Cosmic shot, or when a lock cell is no longer filled (the stack moved), so online
  batches never guess. It is client-only presentation (no engine, wire or replay change), follows the board audio
  policy (once per snapshot across local boards), honours the sound-effects switch and retriggering cuts the previous
  sigh. Keep `badPlacement.test.ts` and the bad-placement case in `MatchPresentation.test.ts`.

## Gameplay Pitfalls

- **Determinism:** measure gameplay in ticks and use seeded RNG. Do not add `Math.random`, wall-clock reads, timers,
  or browser state to core simulation. [packages/core/src/host/clock.ts](packages/core/src/host/clock.ts) is the
  allowed wall-time boundary. Changing random draw order changes future pieces and replay behavior.
  Every reducer tick must copy the power RNG as well as the bag and garbage streams in every mode, not only
  Cosmic. Powered spawning, hold and hard drop must leave the supplied state unchanged and reproduce identical
  results when repeated from that state. Retain the all-mode cases in
  [packages/core/src/engine/reducer.test.ts](packages/core/src/engine/reducer.test.ts).
- **Timing:** lock delay (`LOCK_DELAY_TICKS`, 500ms) starts at first contact and keeps running while the piece is
  airborne; moving, rotating, kicks and tilts never pause or restart it. The only reset is a **new lowest row**:
  `PilotState.lowestRow` holds the lowest cell row (bottom cell, not origin, so stable alignment and projected
  footprints give no free resets) the active piece has reached since spawning, and `applyGravity` sets `lockTimer` to 0
  whenever the piece's bottom row passes it, so a piece that slides off a ledge gets the full allowance on its lower
  landing. Falling back to an already reached row after an upward kick never resets, so resets are bounded by the
  well height. Team War lifts shift `lowestRow` with the piece. Checkpoints from before this rule lack `lowestRow`;
  `BoardSimulation.restoreCheckpoint` derives it from the active piece's bottom row (no reset granted), without
  mutating the supplied checkpoint. Hosted checkpoints carry `rulesVersion` 2; a version-1 (pre-reset) online round
  handed over mid-play keeps playing and stays ranked from its authoritative result, but its score recording is
  discarded, so no replay mixing both clocks is published. Keep the ledge, rotation-into-gap, rhythm/floor-kick, Team War lift and legacy
  checkpoint cases in `reducer.test.ts`, `garbage.test.ts`, `MatchReplay.test.ts` and `MatchHost.test.ts`; fixtures that place a piece by
  hand must set `lowestRow = bottomRow(active)`. Bots still model the older fixed-from-first-contact clock
  (`HeuristicBot.elapsedLockTicks`, `tuckedPlacements`, the remote planner's `contactTick`), which is conservative:
  they never rely on the reset. Marathon levels and
  gravity continue increasing above level 20. See [packages/core/src/engine/timing.ts](packages/core/src/engine/timing.ts).
- **Immediate line clears:** every new Solo, Versus, War/Powers, Co-op standard/wide, Team War,
  Practice/Chill and Daily game uses zero line-clear delay, locally and on the server. Singles through
  four-line clears collapse rows, resolve pending garbage and spawn the next piece in the clearing tick while
  play continues. Keep scoring/event order, same-tick input ordering and the one-hard-drop-per-player/tick
  budget; do not add an input buffer, global pause, timer or cosmetic-delayed spawn. Lock delay,
  countdowns, gravity and bot reaction/search settings are unchanged. Flash/particle/shake lifetimes
  and audio remain independent, including the 300ms flash and board audio policy (see Audio boards).
  Retain the internal explicit-delay support for custom simulations without selecting it in a normal
  factory. Co-op/Team War keep their canonical explicit `clearDelayTicks: 0`; other factories inherit
  the shared zero default. Preserve all-mode single/double/triple/four-line reducer and input-budget
  tests, explicit-delay spawn coverage, and all supported mode/variant real-clear exact-replay host cases.
  The three-Ace cases in [e2e/bot.spec.ts](e2e/bot.spec.ts) use held manual checkpoints and real next-piece
  pixels at 320px/desktop. Await the real menu before asserting coordinator registration rather than
  imposing a separate bootstrap deadline. Their native-time [e2e/audio.spec.ts](e2e/audio.spec.ts) counterparts verify
  recorded clear/four-line playback and live muting while real worker clears continue without waiting.
  Compare sample requests against startup, allowing development Strict Mode's initial remount but no
  new requests during clears or mute/resume. The [e2e/online.spec.ts](e2e/online.spec.ts) Ace case compares
  the same real server clear snapshot on the human host and watcher, and keeps advancing through the
  host's menu. Keep exact manual canvas checkpoints separate from throttled HUD assertions.
  Fixed-tick Ace unit workloads now perform more placement searches; their explicit runner budgets
  retain the same simulated tick counts and assertions, not a production frame-time allowance.
  [vitest.config.ts](vitest.config.ts) raises `testTimeout` above Vitest's 5s default because this
  suite runs real match simulations, disposable Git repositories and Playwright CLI invocations while
  verification deliberately runs Vitest beside typecheck and lint; that contention has measured
  roughly 3.5x slower than a single worker. Those CPU-heavy host simulations additionally share
  `SIMULATION_TIMEOUT` from
  [packages/core/src/host/botTestHelpers.ts](packages/core/src/host/botTestHelpers.ts), applied once
  per `describe` so every bot simulation inherits it. The listing case in
  [scripts/e2e-runtime.test.mjs](scripts/e2e-runtime.test.mjs) spawns several Playwright processes at
  once and keeps its own larger budget. [playwright.config.ts](playwright.config.ts) raises the browser
  `timeout` above Playwright's 30s default for the same reason: many cases drive several real pages
  through real countdowns and presence expiries while the shard scheduler runs a dozen browser workers
  beside their servers. The heaviest cases, such as the four-well Architect match in
  [e2e/pilots.spec.ts](e2e/pilots.spec.ts), still opt into more with `test.setTimeout`. Its `expect`
  timeout is raised for the same reason: browser assertions wait on a real 60Hz simulation delivered
  at 20Hz over a socket, so the 5s default expires on contention rather than on a wrong value.
  Distinguish an assertion deadline from an assertion mismatch before changing either. These budgets
  bound a genuine hang; never shrink the tick
  counts, drop assertions or treat contention headroom as a gameplay timing guarantee.
  Normal Co-op playability tests keep each width/seed combination in a separate named case rather than
  sharing one runner deadline across three simulations. Retain both widths, seeds 11/31/4242, all
  6,000 ticks per case and every survival, line, placement and hole-density assertion.
  More frequent bot searches can cost more CPU; zero gameplay wait is not a frame-time guarantee.
- **Chill levels:** [packages/core/src/engine/modes/ChillMode.ts](packages/core/src/engine/modes/ChillMode.ts)
  reuses `BaseGameMode` for fixed-level, untimed play. `chillLevel` is a match-level option, not a per-seat input
  preference; validate integer bounds and reject it on other modes. Preserve it through every factory and both
  replay formats, and never mutate the ordinary mode cache with a parameterized instance. Replay-upload limits
  are not gameplay deadlines. Team War permits only Marathon/Cosmic/Architect/Chill and retains its other validation rules.
- **Rotation:** `rotationMode` defaults to `srs`; opt-in `stable` aligns equivalent S/Z/I shapes with a corrected
  origin before the existing kicks. Share [packages/core/src/engine/srs.ts](packages/core/src/engine/srs.ts)
  `rotationOrigin` between reducer and bot prediction; retain four internal states and do not change global piece cells
  or shift only the renderer. Alignment is guaranteed in open space; wall/stack kicks can still move a piece. Origin correction
  is not a collision kick or downward movement for spawn-drop credit. Freeze the mode at local match start or
  online membership join, retain it through reconnect/rematch, and carry it in replay verification. Missing mode
  means SRS; within the current rules version, explicit SRS must not change replay fingerprints.
- **Co-op:** keep canonical `clearDelayTicks: 0`, matching every mode's immediate clears. Active pieces can pass
  through each other; locking must resolve collisions without overwriting occupied cells. Preserve shared-board totals.
- **Team War:** use `teamWarMatchConfig` in [packages/core/src/game/MatchFactory.ts](packages/core/src/game/MatchFactory.ts).
  The first two entries of `playerOrder` form Team A, the last two Team B; each well has zero clear delay and
  the same initial seeded deal. Team garbage lands after either pilot locks, never during initial spawning.
  Cancel queued attacks first, then raise the stack and any still-active teammate together without resetting lock delay.
  Overflow past the simulation grid eliminates the team rather than silently cropping cells. Preserve the separate
  garbage RNG and immutable input state; ordinary War and co-op keep their existing delivery behavior.
  `TeamWarRules` reports `teams` and `winnerTeamId` by board ID, leaving individual `winnerId` null. Both partners
  share a rank, but retain individual score/line/piece contributions. HUD and results show team totals; replay,
  spectator review, and the pending-garbage indicator must work on both wells. Bots combine War priorities with
  shared-stack replanning and the existing teammate ghost reservation/fallback.
- **Seats are not positions:** `PlayerDescriptor.seat` identifies controls; array position determines the displayed
  lane/board. Use `normalizeSeatOrder`; do not move keyboard bindings with the rendered order.
- **Finished is not dead:** distinguish elimination (`blockOut`/`lockOut`) from completion (`goalReached`/`timeUp`).
  Timed versus rules use the match tick, not a stopped board's elapsed time. Sprint and timed modes may let a lone
  survivor continue; do not apply Marathon's last-survivor rule everywhere. See
  [packages/core/src/game/rules/index.ts](packages/core/src/game/rules/index.ts).
- **Inputs:** preserve `TickInputBudget`, including at most one hard drop per player per tick. UI input is not the
  only producer; bots, network clients, and replays also use [packages/core/src/engine/actions.ts](packages/core/src/engine/actions.ts).
- **Replays:** preserve per-player action ordering and the full recorded tick count. Use existing record/playback
  contracts and determinism tests; do not shortcut verification because an intermediate board is finished.
  `Match.step()` applies the same input, board transitions, garbage routing and recording tick as `advance()` without
  constructing a public snapshot. `advance()` still returns snapshots and events for live hosts. Score verification
  uses `step()` and takes only its terminal snapshot; preserve its existing completion, budget and yield checks.
  Keep the event/state/recording equivalence cases in `Match.test.ts` and terminal-snapshot verification assertions.
- **Bots:** use public `BoardSnapshotView` and normal actions, not hidden afflictions or private engine state.
  [packages/core/src/bot/profiles.ts](packages/core/src/bot/profiles.ts) sets reaction/input-interval ticks to
  Easy **96/28**, Normal **36/10**, Hard **12/4**, and Ace **0/1** at 60Hz. Normal and Hard have nominal input
  cadences of 6 and 15 per second, not guaranteed piece rates or win rates. Timing-only tuning preserves the
  existing search depth, beam width, placement weights and skill flags. Keep all-mode profile assertions and
  the existing placement, co-op steering and deterministic host tests when changing pacing.
  The bot's public match-start `rotationMode` travels through `BotContext`, not per-frame pilot snapshots. Carry it
  through current-piece, hold, preview, and under-overhang searches and through path revalidation.
  Projected geometry is read from the active piece's public `projectedOrientation`, never a new context field or
  profile flag, so bot checkpoints keep their shape; Tilt search is `SearchRequest.tilt`, on only above Easy
  (`botTilts`). With it off, planar and Easy candidates and seeded tie draws are unchanged.
  Preserve co-op teammate ghost reservation and its fallback when every placement is reserved; a soft penalty alone
  is not equivalent. Reuse [packages/core/src/bot/ghosts.test.ts](packages/core/src/bot/ghosts.test.ts).
  Architect candidates use public current/progress and normal placement facts, and treat the current blueprint as
  the primary objective: goal progress outranks ordinary placement bonuses, including a four-line clear, so a bot will take a
  qualifying single over an unrelated four-line clear. Buried cells are charged against the goal reward rather than
  cancelling it, and a `safety` factor scales the whole goal term to zero as the stack approaches the ceiling, so
  survival still wins when topping out is imminent. Reuse the engine's pure `architectPlacementProgress` predicate rather than
  creating a second objective ruleset. Do not inspect private objective queues/RNG, skip goals, change tier
  pacing/search limits or disturb established-mode weights. Replan on public shared-stack/objective changes.
  Goal awareness is bounded heuristic play, not a guarantee that every tier solves advanced spins/perfect clears.
  **Covered-hole excavation:** every real-time difficulty also prices `blocksAboveHoles` at -2 per distinct
  filled cell with an empty cell below it in the same column. Count each covering block once even above several
  holes, include hidden rows and charged cells, and keep the separate hole-count penalty. Compute it in
  `boardFeatures`' existing column scan without another grid pass or per-candidate arrays. Score the settled,
  cleared board for current, held and preview pieces, so a covering-row clear can reduce the cost. This is a
  finite preference, never a column ban: useful clears, survival, teammate ghost reservations and Architect's
  existing objective priorities still compete. Tactics keeps its separate evaluator; pacing, search bounds,
  input rules and seeded tie-breaking are unchanged. Stronger trial weights (-4/-6) reduced covering blocks
  but ended the seeded mixed-tier Cosmic Co-op case before its first impact; -2 retained that case. This local
  tuning is not proof of universally better survival or fewer holes. Reuse `placement.test.ts`'s independent
  exhaustive feature reference, `search.test.ts`'s both-width/all-tier burial, clear, Hold/preview and fallback
  cases, and the existing bot skill, Co-op, affliction, Architect and exact-replay host checks.
  Heuristic checkpoint weights include the new field; an older profile missing only that field restores it as
  zero to preserve its in-progress strategy, without mutating the supplied checkpoint. Explicit malformed
  values remain rejected. Keep the legacy/current bot-and-substitute continuation and invalid-weight cases in
  `MatchHost.test.ts`. New rounds use -2; recorded inputs and gameplay replay versions remain unchanged.
  Local play, replays and score verification still plan in-process (`MatchHost` without `remoteBotPlans`); only the
  shard delegates the search to a bot runner page (see **Bot runners**). The same `choosePlacement` runs in both, so
  weight changes apply to both.
- **Practice isolation:** Practice (solo Chill) and Daily are excluded from ordinary best/history writes and score
  replay recording in [packages/web/src/app/screens/local/GameScreen.tsx](packages/web/src/app/screens/local/GameScreen.tsx).
- **Daily rules:** [packages/core/src/net/dailyChallenge.ts](packages/core/src/net/dailyChallenge.ts) owns the fixed-EST
  calendar, versioned descriptor, request and ranking contracts. `dailyMatchRequest` uses the existing solo factory;
  `maxDurationTicks` reaches `MarathonMode` through `MatchConfig` without changing cached ordinary modes.
  The 216,000-tick cap completes through normal mode checks, including on a clearing tick. Keep the exact terminal
  replay, personal preferences and per-tick input budget. Daily IDs/capped configurations are excluded from
  `scoreScopeFor`, and explicitly daily-tagged payloads are rejected by ordinary score endpoints.

## Lifecycle and Input

- **One session, one match:** `PlayField` creates a single-use `MatchSession`. Change `sessionKey` to restart/rematch;
  dispose the old input, playback, presentation, and source together. Do not restart a used session or retain old
  gesture/canvas state. Settings and the online room connection can outlive the session.
- **Chill local records:** [packages/web/src/app/chill/chillStats.ts](packages/web/src/app/chill/chillStats.ts) selects one
  human-owned result per completed match. Local play chooses canonical P1, or the lowest human seat if P1 is a
  CPU; online chooses the playing membership, never the host/winner or a spectator fallback. Co-op/Team War use
  that player's shared-board totals; Versus/War use their own board, including early elimination. Do not use the
  first displayed board as ownership after seat/team rearrangement. CPU-assisted play counts; bot-only games and
  spectators do not. Seven categories (Solo, Co-op, Co-op Wide, Versus, War, Powers, Team War) pool levels, player
  counts and local/online transport. Highest raw score wins; ties keep the earlier best. Store level, source and
  CPU participation as metadata, with at most 20 recent summaries per category and no private identities/replays.
  [packages/web/src/app/chill/useChillRecord.ts](packages/web/src/app/chill/useChillRecord.ts) rejects stale or unfinished
  results and saves once per attempt. Local attempts need unique IDs even with repeated seeds; online uses the
  frozen round/player ID. Retain bounded persisted deduplication for reconnect/catch-up, atomic best/history writes,
  and non-blocking storage failures without a false saved message. The additive `chillStats` field must not reset
  settings or ordinary stats; Reset local stats clears it too. [packages/web/src/app/chill/ChillMenu.tsx](packages/web/src/app/chill/ChillMenu.tsx)
  shares the level/records dialogs and preserves keyboard, gamepad and native touch scrolling/return focus.
  Title-screen best/recent labels share one fresh Chill stats snapshot per render.
- **Daily lifetime:** [packages/web/src/app/screens/daily/DailyChallengeScreen.tsx](packages/web/src/app/screens/daily/DailyChallengeScreen.tsx)
  is play-focused: date/reset context, Blitz/Ultra/Marathon (three 44px buttons in one row, Ultra selected by default,
  names and lengths from `dailyModeName`/`dailyModeLength` in `format.ts`), Play for today's challenge and a secondary
  Leaderboard entry.
  It must not fetch standings or display date tabs, input filters, personal ranking or the standings table.
  Its Leaderboard entry opens the shared screen with Daily Today and the selected mode before the first render
  and request: no ordinary-board flash or preliminary ordinary leaderboard fetch. The same Daily Today/Yesterday
  options are accessible from the main-menu Leaderboard. Back returns to the opening page with visible entry focus;
  Daily return keeps the last supported Daily mode, never an ordinary Sprint/Cosmic/Architect selection. Game quit returns to
  Daily play; its results return uses the shared **Back** label, and it never reaches Daily standings. Every Daily mode and date
  shows signed-in **Your best** and **Your rank** above the shared table, including
  personal ranks beyond the top 200. The table already puts #1 first; do not add a separate Leader/Winner banner.
  The #1 row is the only replay entry when a recording is available. Keep every-mode/day layout checks at
  320px, 390px and desktop widths in [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts), including the play page's
  header/frame comparisons with Single Player, the preselected entry modes and controller/touch replay return. The `Daily Blitz ranks a quick account run` case
  checks the three-button order/fit at 320px, then a real signed-in Blitz run (a quick top-out, not the full 60 seconds,
  since a run ticket refuses fast-forwarded play) through accepted upload, Today standings and its exact replay.
  The main-menu Daily Challenge play entry sits above Single Player, not inside its submenu or among leaderboard
  actions; Back restores focus there. Reuse [e2e/leaderboard.spec.ts](e2e/leaderboard.spec.ts) for the nine-option
  selector, disabled modes, Geometry hiding/restoration and both origins' Back behavior.
  Keep the shared leaderboard table, read-only player name, initial Single Player gamepad focus and MenuScreen Back.
  Controller navigation goes Up through Daily Challenge before the identity row: `enterIdentityRow` in
  `TitleScreen.tsx` sends Up from the first enabled mode entry to the row's account action (Sign in or Sign out),
  since nearest-neighbour scoring alone picks the centred Offline | Online pill above it. Retain that traversal in the
  account cancellation/sign-out case in [e2e/auth.spec.ts](e2e/auth.spec.ts).
  Capture challenge/account/Online permission/settings per attempt. Pause stops active ticks, not the daily deadline.
  Refresh the displayed server clock when visibility returns or play resumes, without changing the frozen challenge
  or ranking lease. Cancel superseded/disposed refreshes; a closed attempt must never become open again.
  A run crossing reset stays on its original board and becomes unranked; Restart/Play again must fetch today's descriptor
  before creating a new session. Preserve review and touch/controller input. Daily results never write ordinary local
  best/history or route through ordinary score submission. Guest/Offline starts and revoked leases cannot later rank.
- **Replay on every results screen:** every finished real-time game offers **Replay** in its results: local solo in
  all seven modes (Architect, Practice and one-player Local Play included), Daily, local multiplayer (CPU seats,
  bot-only, Co-op both widths, War/Powers, Team War) and online rounds, tournament games included, for players and
  watchers alike. Tactics keeps its own playback. It watches the finished game; it never starts a new one, and it is
  entirely browser-side: no server, protocol, contract or storage change.
  **Local and Daily games replay their inputs.** `supportsLocalReplay` in
  [packages/core/src/host/localReplay.ts](packages/core/src/host/localReplay.ts) accepts any recordable real-time config
  (1-6 seats, unique IDs, no stand-in), and the `local` purpose in `ReplayHost` admits CPU seats, whose inputs are
  recorded frames like a human's (playback never runs a bot); `public` playback stays human-only. Every local game,
  Daily and guest/Offline starts included, records independently of leaderboard eligibility, bounded to 216,000 active
  ticks (60 minutes) and 120,000 input frames; exact limits are valid. Overflow releases the log without stopping play
  and results explain why Replay is disabled. Missing recordings report a separate error, not an invented limit failure.
  Capture each completed recording once for local viewing and eligible scoring; the score path keeps its own duration
  limits (Sprint's shorter one, Daily's `maxTicksFor`). Viewing never enables score recording for upload or changes the
  frozen account lease. Keep the multiplayer-with-CPU exact-replay case in `localReplay.test.ts`.
  **Online rounds replay what this page received.** The browser never has an online round's seed or other players'
  inputs, so `RemoteSession` keeps each round's snapshot frames exactly as they arrived (compressed, full and delta),
  in memory only: `RoundRecorder` in [packages/web/src/net/roundRecording.ts](packages/web/src/net/roundRecording.ts),
  capped at `ROUND_RECORDING_MAX_BYTES` (16 MB, about half an hour of six-player War with powers at the measured 4-9 KB/s;
  over it the frames are released and results say the game was too long to keep). Frames are recorded only while the
  round is unfinished (catch-up after the end adds nothing), a reconnect's quiet catch-up frame keeps its events silent,
  and the previous round's frames are dropped when the next round becomes active. `session.roundRecording(matchId)`
  answers only once the round's finished snapshot arrived. `RecordingPlaybackSource` in
  [packages/web/src/worker/RecordingPlayback.ts](packages/web/src/worker/RecordingPlayback.ts) plays them on the main
  thread at their 20Hz cadence (0.25x to 4x), skips gaps over 60 ticks, seeks from the nearest earlier full snapshot without
  sounding events, and never simulates. A page that joined or reconnected late replays from what it received.
  Replay is offered only while the room shows that round's results (`results` prop from `App`), and an open viewer closes
  as soon as the room leaves them (back to the lobby, or the next tournament game). Keep `roundRecording.test.ts` and the
  `keeps a finished round's received frames` case in `RemoteSession.test.ts`.
  **Back returns to that game's results.** `GameScreen` and `RemoteGameScreen` open the viewer in place
  (`LocalReplayScreen`/`RoundReplayScreen` in [LocalReplayScreen.tsx](packages/web/src/app/screens/replay/LocalReplayScreen.tsx)),
  disposing the finished session first so its persistence effects cannot observe replay snapshots; record/score effects
  are also latched by refs and the `over` flag. Back (button, controller B, system Back) shows the same results again:
  locally over a `FinishedMatchSource` session that shows the captured final snapshot (`latestSnapshot`), online by
  remounting the live round session, whose latest snapshot is redelivered. `MatchOverOverlay`'s `focusReplay` then puts
  focus on Replay and scrolls it into view (short landscape scrolls the card). Play again, See the board, the results
  Back to where the game started, and score/record status are unchanged; there is no `localReplay` navigation screen.
  Keep the recording only in memory until leaving results or its viewer; no archive or browser storage. Extend
  recorder/host/client/session/overlay tests and the gameplay (`local Versus War against a CPU`, the per-mode solo loop),
  Daily guest, online `players and watchers replay a finished round`, controller and touch browser cases for exact
  capture-to-playback, return to results, boundary failures, frozen settings, no extra writes/uploads and narrow
  real-canvas layouts. Guest browser checks expect a bounded local recording, while still asserting zero score
  uploads and unchanged ranking/record isolation. Manual-clock tests must advance tick one before waiting
  for a spawned piece; ordinary `startSolo` waits for a piece and therefore cannot drive that checkpoint.
  Local replay startup awaits the real menu before checking coordinator registration; the Marathon case
  holds the actual coordinator import until menu entry is pending. Preserve this controlled ordering
  check rather than adding a separate short bootstrap deadline or weakening playback/pixel assertions.
- **Shared replay lifetime:** `ReplayScreen` in
  [packages/web/src/app/screens/replay/ReplayScreen.tsx](packages/web/src/app/screens/replay/ReplayScreen.tsx) is shared by
  Daily and all 39 ordinary mode/scope boards. It fetches and converts public recordings for
  [packages/web/src/app/screens/replay/ReplayViewer.tsx](packages/web/src/app/screens/replay/ReplayViewer.tsx), also used by
  every finished game's in-place replay without any fetch (online rounds through its optional `source`). The public screen opens the selected #1 row's recording, never an ongoing broadcast
  or a playable attempt. Ordinary replays show the entire solo/shared/competitive match with canonical player labels;
  the header identifies the public score owner, not necessarily the winning pilot or the first displayed seat.
  Ordinary score dates are labelled UTC; Daily keeps its server-owned fixed-EST challenge date.
  `MatchSession.startReplay` keeps saved rotation/soft-drop settings, removes local ownership, and permanently blocks
  gameplay input and recording even when PlayField enables ordinary controls. Reuse the existing canvas/HUD and worker
  transport. [packages/core/src/host/ReplayHost.ts](packages/core/src/host/ReplayHost.ts) advances every recorded tick
  in order at `REPLAY_SPEEDS` (0.25, 0.5, 1, 2 or 4 ticks per fixed 60Hz clock pulse; below 1 a credit carries the
  fraction, so 0.25x runs one tick every fourth pulse and posts nothing in between, and a seek or new start clears it),
  no bot input, and one terminal state per forward traversal. Live hosting is unchanged. The viewer shows the five speeds
  as one 44px button group, formatted for the locale (`0,25x` in French); below 560px it takes its own full-width row
  under Play/Restart, time and Back. Keep the slow-speed cases in `ReplayHost.test.ts` and `RemoteSession.test.ts` and the
  0.25x timing check in the gameplay `local Versus War against a CPU` case.
  Replay startup/resume has no countdown; normal games retain theirs. Hidden tabs pause and require explicit resume.
  Restart replaces the whole session at tick zero, keeps speed, and reuses the loaded recording. Viewer controls use
  shared menu/gamepad focus, not gameplay bindings. Viewing never uploads scores or writes ordinary/Chill records.
  The bottom timeline tracks playback and seeks to any recorded tick, including zero and the exact finish. Pointer
  and native touch drags refresh the board, hold/next, totals and clock before release. Restore prior playback intent
  on release; paused/finished runs remain paused, and cancelled/hidden gestures never auto-resume. Keyboard/controller
  adjustments use five seconds; keyboard Home/End select endpoints and Page Up/Down use thirty seconds. Keep a 44px
  target, visible focus, reduced-motion styling, and separate Hold/Next labels in compact landscape layouts.
  Seeking stays in the worker: replay forward with `Match.step()`, rebuild from the immutable config when rewinding,
  and yield every 3,600 ticks. New seeks, restart and disposal cancel obsolete work; request IDs suppress stale replies
  and in-flight playback snapshots. Do not replay skipped events/audio, record new inputs, refetch or upload on seeks.
  Apply each accepted seek and final pause tick to the HUD without its normal throttle, reset finished/review state on seeks, and clear renderer
  effects/interpolation without rebuilding buffers or sprites. Preserve the speed, frozen preferences and read-only
  ownership. Extend ReplayHost/MatchClient/MatchSession/presentation/renderer tests plus the existing daily and touch
  browser cases for exact forward/backward/end states, rapid seeks, pause/hidden cancellation, progress, keyboard,
  controller and native dragging. Inspect real canvas pixels at 320px, 390px, desktop and short landscape sizes.
  Public fetches need revocable Online permission, omit credentials, and cancel on exit; already downloaded playback
  can continue Offline. Back restores the selected Daily Today/Yesterday entry, mode, Input, visible date, scroll
  and initiating control when still available, falling back to Match type if the leader/date changed. Resolve a
  saved date against the latest catalog so a run crossing reset returns to Yesterday when still visible.
  Original pause durations are not recorded.
  Ordinary Back restores mode, scope, menu/table scroll and the selected #1 entry, falling back to the selected scope
  when that recording is no longer available. Preserve fresh leaderboard defaults and the shared table play button.
- Reject disposed or mismatched-`matchId` callbacks. Keep async results, score status, snapshots, and review state
  attached to the correct round. `RoomRound` freezes completed-round data before async score work can yield.
- **Lobby host departure:** an explicit Leave (the `leave` message) closes the entire lobby,
  including between rounds, for private/public rooms and playing/spectator hosts. Never promote a replacement
  or retain the room for rejoining after Leave. A host whose connection merely drops (socket close or heartbeat
  expiry, as when Android suspends the page while the host shares an invite from another app) is held instead:
  `Room.awayHost` keeps the seat, the host role and resume token for `LOBBY_HOST_GRACE_MS` (60 seconds, in
  `packages/core/src/net/protocol.ts`), measured from the server-observed disconnect. Meanwhile the roster shows
  the host `away`, readiness is cleared, `ensureHost()` never promotes anyone, and host-only commands (settings,
  Start, kicks, CPUs) are unavailable; new members may still join. The host's ordinary reconnect with its resume
  token reclaims the seat through `Room.resume`; a deadline in `checkDeadlines` closes the room exactly at the
  grace end with the same host-departure notice. The grace is lobby-host only: disconnected non-hosts are still
  removed, and a checkpointed away host keeps its remaining window across handover.
  [packages/web/src/net/RemoteSession.ts](packages/web/src/net/RemoteSession.ts) reconnects immediately when the
  page becomes visible with no socket, skipping the pending backoff, and replaces an admitted socket that delivers
  no message for 3 seconds after the page returns (the server pings every second), since a suspended phone can
  hold a dead socket. Keep the `lobby host connection loss` cases in `Room.test.ts`, the grace-expiry socket and
  heartbeat cases in `SocketServer.test.ts`, the `returning to the foreground` cases in `RemoteSession.test.ts`,
  and the reclaim/away case in [e2e/online.spec.ts](e2e/online.spec.ts); real Android suspension is not automated.
  On closure, invalidate memberships and remove the registry entry before notifying
  captured recipients, so backpressure callbacks cannot reenter a live room. Reuse terminal `roomNotFound`
  with localized host-departure copy; remaining players/watchers return to Online Play, including public-browser
  entrants. Clear lobby feedback, retries and only the matching recovery lease. Late messages and replaced
  sockets cannot close or revive another membership. Keep the existing lobby heartbeat detection timeout
  (15 seconds by default), non-host reconnects, never-joined creation grace, and gameplay/results host changes,
  recovery, scoring and substitution unchanged. Extend Room/Connection/SocketServer/RemoteSession tests and
  native-time online E2E for closure, post-round lobbies, public disappearance, failed Join/Watch/recovery,
  reentrant cleanup, and preserved active/results behavior. CPU-room tests must assert immediate registry
  removal before sweeping; host-handoff tests must first enter gameplay or results. Delayed score-save tests
  that change hosts must transfer ownership in results before the new host returns to the lobby, while
  retaining the original round's owner, mode and notification-isolation assertions.
- **In-game host return:** during gameplay or results, in every real-time mode and Tactics, a departing host's
  role passes to a connected human (players before watchers), and the member who started the round
  (`Room.roundHost`) reclaims it whenever they reconnect or Rejoin. `ensureHost()` ranks that starter ahead of
  other players, and ahead of other watchers when no player is connected, so returning non-hosts never take the role. The starter is cleared
  on `returnToLobby()`: a stand-in who returns everyone while the starter is still away stays lobby host and the
  absent starter is dropped as before. Host role is separate from score ownership, which stays frozen at start.
  Keep the `returning round host` cases in [packages/server/src/rooms/Room.test.ts](packages/server/src/rooms/Room.test.ts)
  and the reconnecting-owner rematch in the stable-rotation case of [e2e/online.spec.ts](e2e/online.spec.ts).
- Room reconnects use 50-100% jitter on the existing 500/1000/2000/4000/8000ms backoff, never exceeding 8 seconds.
  Keep randomness outside deterministic core gameplay. Preserve the initial retry limit, frozen membership and
  resume token, and cancellation on room closure, leave, Offline, account revocation, kick or replacement membership. Test delay
  bounds with controlled randomness in the existing RemoteSession tests, not real sleeps.
  Each socket attempt has a 10-second deadline that ends only when the server admits the membership (`joined`);
  a stalled upgrade or missing acknowledgement closes that attempt and goes through the same retry policy,
  always to the same code owner. Tests that deliberately idle past 10 seconds must admit their replacement socket.
- **Sleeping shards (scale to zero):** each shard app is an Azure Container App with 0 to 1 replicas (see
  Operational Boundaries), so it has no replica while nobody uses it and the first request starts one. Container Apps
  holds that request until the replica answers, typically 5-15 seconds, which every ordinary short browser deadline
  (600ms-8s) would turn into a failure, and the failed mapped app would also send the browser on to probe the stopped
  sibling. The deployed shard map therefore marks each shard `sleeps: true` (written by `shardMap` in
  [scripts/handover.mjs](scripts/handover.mjs) and checked by `verifyPublishedShardMap`; the committed local
  `shards.json` omits it, so dev, E2E and unit tests never wake anything). `loadShards` in
  [packages/web/src/net/shards.ts](packages/web/src/net/shards.ts) calls `wakeShard`
  ([packages/web/src/net/shardWake.ts](packages/web/src/net/shardWake.ts)) for every sleeping shard before handing the
  map out, so every backend path (leaderboards, Daily, account, rooms, version and tournament reads) waits for it.
  The wake sends `GET /health` with a 30-second request deadline (`WAKE_REQUEST_MS`), polls every 500ms while the new
  process still answers `warming` (taking its lease), and gives up after 60 seconds (`WAKE_LIMIT_MS`) or three
  consecutive failures under 2 seconds each (a stopped or unreachable app fails fast; a starting one holds the
  request). It never rejects: callers then try the shard and report their usual errors. Any HTTP answer, or any state
  other than `warming`, counts as awake, and a confirmed wake is trusted for 60 seconds, shorter than the 120-second
  idle cooldown. One wake per URL is shared by concurrent callers and ends when going Offline. A wake that outlasts one
  second shows **Waking the server…** (`ShardWakeNotice`/`useShardWaking` in
  [packages/web/src/app/menu/ShardWakeNotice.tsx](packages/web/src/app/menu/ShardWakeNotice.tsx), `data-shard-waking`,
  `role="status"`, EN/FR/JA/RU) on the main view below the nav row (Online only), on Online Play left-aligned under
  the gamer tag and its hint (`.waking` in `RemoteSetupScreen.module.css`) and as the Starting game overlay's subtitle. `requestRunTicket` first awaits `loadShards` (and so the wake) outside
  its 5-second `RUN_TICKET_TIMEOUT_MS`, racing it against the start being given up, so a cold start does not turn a
  ranked start into **Leaderboard unavailable**. Every Online page load (version check, Tournament entry, session
  restore) wakes the shard, so "idle" means nobody has the site open, apart from internet scanners (see Cost model under
  Operational Boundaries). A stopped app (the standby) never wakes on a
  request, so probing it costs nothing. Keep `shardWake.test.ts`, the `wakes only shards the map marks as sleeping`
  case in `shards.test.ts` and the `a sleeping shard shows Waking the server` case in
  [e2e/connectivity.spec.ts](e2e/connectivity.spec.ts) (a held first `/health`, the notice below the nav row, then gone).
- **Regional shard placement:** shards may run in different regions against the one shared Cosmos account and
  central sign-in host. [packages/web/src/net/shards.ts](packages/web/src/net/shards.ts) places only NEW rooms:
  with two or more mapped shards, `createRoom` probes every shard's `GET /health` in parallel (at most four at once)
  within one shared 3-second window, taking up to three round-trip samples each and one jittered retry for a transient
  failure (at most four attempts per shard, never a restarted deadline). Requests run one at a time per shard from a
  shared queue in which every shard's first request precedes any repeat sample, and each request is capped at the
  window divided by the number of four-request rounds the map needs, so neither slow repeats nor four stalled shards
  can leave a long map's tail unmeasured. It ranks healthy, accepting shards by median
  sample; shards within 20ms or 15% of the fastest are shuffled so equally near shards share load. A/B shards probe
  each slot once, then take up to two more samples from a slot that answered active, queued behind every first
  request; the slot's distance is the median of those later samples, because the first request also opens the
  connection (live: 214ms then about 30ms for the near shard, which lost to a steady 105ms one on single samples).
  Keep the `warm round trips` case in `shards.test.ts`. Wrong identity,
  a protocol range (`minProtocolVersion`..`protocolVersion`) that
  excludes the page's `NETWORK_PROTOCOL_VERSION`, or `accepting: false` removes a shard without retrying; unreadable shards follow the
  ranked ones in the usual order. A lone shard is used without probing. The developer-only `?shard=<id>` query (`pinnedShard`,
  integer 0-31) pins Online Play's Create room to that one shard, with no probe or failover, and fails when the id is
  unmapped or the shard refuses. It also shows the unlocalized `ShardDebugPanel`, which freshly measures every mapped
  shard (state, median RTT, automatic pick) through `reportShards`. Joining, rejoin and shared services ignore it.
  Room POSTs stay sequential (never parallel, which
  would strand rooms), each capped at 3 seconds within a 12-second creation budget whenever two or more shards are
  mapped, and any refusal, error, malformed reply or failure (not a 429) forgets that shard's measurement. "Nearest" is the host's measured HTTP round trip, not geography or gameplay latency, and
  every member of a room connects to its one owner. Measurements are cached 30 seconds per Online permission;
  `preferredShards` lets leaderboard/Daily/run-ticket/score calls try the measured nearest shard first without
  probing, while score uploads keep their frozen per-job order and uncertain-write affinity. That affinity is to
  the logical shard, not one app: every retry (attempt 2+) asks `readyShardEndpoints` which of the shard's A/B apps
  is active and posts there, and background verification polls follow the app that accepted the upload. A tab whose
  cached map still names a deploy's draining or stopped app (503 `SCORE_SERVICE_UNAVAILABLE`, stage `handover`, or a
  network error) therefore reaches the new owner; both apps share the store, so saved-run reconciliation still
  prevents a double write. Before this, all four attempts hit the draining app and a Daily best was lost; keep the
  `uploads during a deployment handover` cases in `leaderboard.test.ts`. Joining, watching,
  reconnecting, Rejoin and rematches always follow the room code. `/health` is cheap, uncached (`no-store`), and
  never touches Cosmos; its `accepting` still mirrors `ACCEPTING` for the deploy check, while a full shard answers
  room creation with 503. A failed or empty map refresh keeps the last map this Online session validated (retrying
  after 5 seconds) instead of replacing it with the default shard; only a session that never read a map falls back.
  A code naming a shard absent from the cached map forces one deduplicated re-read, never a loop. An open tab keeps
  its original CSP, so a newly added shard stays unreachable there until reload. Reuse the placement, retry,
  deadline, tie, legacy, cache, Offline and map cases in `shards.test.ts`, and [e2e/shards.spec.ts](e2e/shards.spec.ts)
  (`npm run e2e:shards`, [playwright.shards.config.ts](playwright.shards.config.ts)) with three real independent
  backends: each shard chosen when nearest with a friend near another shard joining it, fallback past a refusing and
  an unreachable shard, and Rejoin to the owner rather than the nearest shard. Latency there is injected by delaying
  health routes; only shard 0 carries Google credentials, the others verify its sessions through one per-run
  `NEONFALL_E2E_SESSION_SECRET`. Three memory stores are not a shared database: shared-score semantics stay covered by
  the store/service unit tests. This suite is separate from `npm run verify`; run it for shard, discovery or room
  connection changes. The ordinary Playwright config ignores it.
- **Online absence and rejoin:** application heartbeats run every second. An active multiplayer connection
  expires after five seconds without a valid confirmation; a heartbeat expiry consumes the entire takeover
  grace, not an additional five seconds. Explicit Leave/socket closure starts a five-second substitution
  grace. Server-owned substitution deadlines are membership/round-bound and canceled on resume, finish and disposal.
  Retained human seats can reconnect or explicitly rejoin for less than ten minutes from server-observed
  disconnection. At exactly 600,000ms, reject recovery with `resumeUnavailable` even if the round is still
  playing or has reached results; the client clears that saved ticket and stops retrying. Expiry does not
  remove the pilot or stop the match/substitute. Only a successful return clears the deadline; a later
  disconnect starts a fresh window. Duplicate disconnects and rejected retries never extend it. Keep the
  599,999/600,000ms admission, results and repeat-disconnect cases in
  [packages/server/src/rooms/Room.test.ts](packages/server/src/rooms/Room.test.ts).
  Among real-time rounds, only Co-op/Team War attach a Normal controller to the original human (Tactics has its
  own turn-based substitute); preserve canonical seat, team,
  name, frozen preferences, current piece/hold/queue and board state. Never rewrite the starting `bot`
  configuration or reset static bot RNG. Aggregate load counts running substitutes as Normal CPUs, not
  connected humans. Normal reaction/input timing stays unchanged. Resume removes the
  CPU before admitting human input; old sockets/timers and replaced browser lifetimes have no authority.
  Losing the last connected human player or spectator immediately disposes an active multiplayer room,
  including its clock and recording. A watcher keeps it alive; lobby/solo retention is separate. Managed party
  rooms are exempt from this disposal and from the rejoin deadline; their party closes them (see Party Mode).
  Keep shared-encoding transport coverage split between watcher-retained recovery and zero-recipient
  abandoned-room disposal, including the stopped clock and rejected resume.
  `roomResume.ts` stores one private latest-round credential in browser-local storage, separate from stats.
  Online Play offers explicit Rejoin after Leave, refresh, crash or browser reopening; reading the ticket
  never connects automatically. The ticket's `seenAt` is refreshed at most every 30 seconds from server pings
  while connected in a round, and on Leave; Rejoin is shown only while `seenAt` is under
  `ROOM_RESUME_MAX_AGE_MS` (5 minutes) old, hides itself at expiry, and legacy tickets without `seenAt` are
  silently expired rather than reported invalid. This client window is shorter than the server's 10-minute seat. Recovery requires the same browser's credential and original valid account
  session, if any. Account invalidation clears its ticket; pagehide/Offline cancellation does not resurrect
  network permission or erase a still-valid credential. Guard storage updates against other tabs, fail strict
  stale recovery without joining a new seat/watcher, and fence obsolete automatic retries by resume generation.
  Serialize ticket writes, removals and account invalidation with the same exclusive browser Web Lock;
  compare and update a membership's storage lease inside that lock, not around an asynchronous wait.
  A one-second lock timeout or unavailable locking/storage warns without blocking gameplay or in-memory
  reconnect. Do not use an unlocked write fallback. Retain controlled interleaving and queued-lease tests
  in `roomResume.test.ts`, plus real two-tab recovery coverage.
  Install replacement socket authority before notifying the old sender: a backpressure close can reenter
  disconnect synchronously and must not close a room whose final human is reclaiming that same seat.
  No recovery is possible after room closure, shard restart, lobby pruning or loss of the original credential.
  A returned player cannot revive a finished board. Keep exact 4,999/5,000ms, bot movement/return, stale
  callbacks, strict rejoin, storage failures and last-human disposal tests, with native-time real-socket E2E.
  The Rejoin target is at least 44px and remains on Online Play beside the directory, not on the hosting subpage.
  Controller setup helpers cover fresh and saved-ticket menus explicitly: a watcher tab sharing the
  players' browser context sees their saved ticket and must traverse Rejoin without activating it.
  Save only playing-human multiplayer seats, using the started configuration rather than lobby settings:
  a one-player Versus lobby starts Solo. Solo/watcher leave copy must not promise a saved playing seat.
  Keep keyboard/controller/native-touch return coverage, account/guest storage recovery, tab replacement,
  spectator-kept rounds and closed-room rejection. Read/drop the reclaimed pilot explicitly in browser checks:
  the harness's default pilot is the first displayed one, not necessarily the returning human.
  First actual substitution permanently disqualifies the Co-op or Team War round and discards its score
  recorder; frozen completion data must retain that decision after human return. The in-process host supplies
  the opening snapshot synchronously and updates the room at 60Hz before throttling socket broadcasts to 20Hz;
  terminal delivery completes the round and cancels deadlines in the same call. Retain the startup,
  intermediate-tick and finish/deadline checks in `startMatch.test.ts`.
  Chill records may still save with additive, match-wide `substituteAssisted` metadata, like static `botCount`;
  a substitute on either Team War side counts. Keep the record owner's original human seat and board totals.
- Local sources can pause; online sources cannot. Spectators have no gameplay seat. Do not simulate an online pause
  by freezing the authoritative match or allowing an unseated viewer to submit input.
- **Frame pulses keep local play at full speed:** the worker's `createIntervalClock` paces ticks with its own
  `setInterval`, which Android can leave throttled after the phone is unlocked with the app open (the game then
  ran at a quarter speed, sluggish left/right included, until a reload). Each drawn frame `MatchSession` calls
  `MatchClient.pulse()`, posting `{ type: 'pulse' }`; `MatchHost` calls the optional `Clock.pulse`, which runs only
  the ticks wall time already owes through the same accumulator and 250ms catch-up cap, so tick timing, inputs and
  replays are unchanged and paused or stopped clocks ignore it. Pulses skip the E2E message log, replays and
  `RemoteMatchClient`, and the manual E2E clock ignores them. Keep `host/clock.test.ts` (starved timer, exact
  counts, shared timer/pulse budget, stop and restart mid-pulse, paused host), the pulse case in
  `MatchClient.test.ts` and the forward/ignore case in `worker/e2eClock.test.ts`.
- Presentation retains at most 128 pending effects per board for at most 250ms. Hiding clears cosmetic queues and
  hidden snapshots do not add effects, but still replace the authoritative displayed state; audio policy is unchanged.
  Expire each effect by its own receipt time, not the first event in a batch, so recent effects survive a slow frame
  even when earlier effects have expired. The cosmetic expiry bound also applies to visible tabs; do not replay stale effects.
  Dispose the presentation's visibility listener with its frame loop. Reuse controlled-frame presentation tests for
  hidden-start, long frame gaps, queue bounds and foreground recovery. The online presentation-recovery cases retain
  real socket inputs/snapshots while holding render callbacks, then inspect recovered effects, input, headers and both
  canvas wells at 320px/desktop; only visibility and render availability are controlled.
- **Lobby presets:** the compact **Say** chooser
  ([packages/web/src/app/screens/online/FeedbackChooser.tsx](packages/web/src/app/screens/online/FeedbackChooser.tsx),
  opened from [LobbyScreen.tsx](packages/web/src/app/screens/online/LobbyScreen.tsx) and online Tactics) offers Hi!, One moment,
  Let's go!, Good game!, Play again?, Thanks!, Good luck!, Last game for me, and Nice one!.
  Every connected human, including spectators and guests, can send in any private/public lobby, and during an online
  Tactics round (playing or results, `Room.acceptsFeedback`); bots cannot. Real-time rounds and tournaments refuse
  them (`roomStarted`). The same `lobbyFeedback` message, revision check and cooldown serve both, so no protocol change
  was needed; admitted older pages drop presets that arrive outside the lobby.
  The room protocol (`NETWORK_PROTOCOL_VERSION`) accepts only a fixed preset ID and current `lobbyRevision`, derives the sender from the current
  socket membership, and broadcasts only to that room, including the sender. No free text, transcript, storage,
  audio, real-time gameplay messages or automatic retries. Feedback never changes readiness, settings or revision;
  Let's go! and Play again? are messages, not commands to start or rematch.
  The server permits one accepted preset per membership every three seconds. Seat changes and replacement sockets
  cannot reset that membership's cooldown; fresh joins remain subject to existing admission limits, not an identity-wide mute.
  [packages/web/src/net/RemoteSession.ts](packages/web/src/net/RemoteSession.ts) retains at most eleven latest sender
  messages for ten seconds from receipt, with a single next-deadline timer. Show only accepted server echoes, preserve
  per-sender expiry across ping/Ready refreshes, and refresh expired state on visibility return. Clear on revision,
  phase, connection or membership changes; no history is sent to late joiners or reconnects. Keep current-connection
  admission separate from the lifetime's successful-join flag used by reconnect policy.
  Reserve name-side feedback space in both rosters and announce each accepted message politely without stealing focus.
  The native chooser supports mouse clicks, native touch, Tab/Shift+Tab, Enter/Space/Escape, and both analog-stick and
  D-pad navigation through the shared menu scope. Keep 44px targets, explicit Tab wrapping among enabled controls,
  held-Confirm/repeated-key protection, Back/Menu cancellation and return focus to Say. Say stays focusable during
  cooldown; disable only the preset choices. Close a stale chooser when the lobby revision or connection changes.
  Controller Down from Say enters the next enabled lobby action in document order, so its right alignment does not
  skip Kick or CPU controls. Clear the previous controller focus marker globally when transferring focus, including
  after keyboard or pointer focus; keep the mixed-input single-marker, moderation and room-setup traversal checks.
- **Lobby roles are self-service:** each connected human switches only their own role between playing and watching,
  through the Watch button on their own seated row or Play on their own watcher row (Play only while a seat is free).
  Nobody, the host included, can move another member: `Room.setSpectator` refuses any target other than the sender,
  and `Connection` answers `badRequest` ("You can only change your own role."), changing no revision or readiness.
  The host still cannot leave their board for a watcher slot outside Team War, where a Team War host may watch
  CPUs. The wire `spectate` message keeps its `playerId` field (no protocol change); it must name the sender.
  A switch still clears readiness like any roster change. Keep the self-only cases in `Room.test.ts` and
  `Connection.test.ts` and the `a player switches themselves to watch and back` case in [e2e/online.spec.ts](e2e/online.spec.ts).
- Hosts can kick other human players and spectators **in the lobby only**, with confirmation bound to the
  displayed `lobbyRevision`. Kicks revoke membership and block its known verified account owner/browser identity
  and resume token until room disposal. Guest blocks are best-effort, not IP bans. Keep block storage bounded
  without evicting earlier blocks. A terminal kick must dispose reconnect attempts and clear room/round UI state;
  rejecting only an old resume token is insufficient because unmatched tokens can otherwise become fresh joins.
- Startup and resume countdowns hold gameplay while leaving menu controls available. Preserve the separation in
  [packages/web/src/app/session/MatchPlayback.ts](packages/web/src/app/session/MatchPlayback.ts), including input release on transitions.
  Prepare the local audio clock alongside worker loading, with a silent warmup bounded to one second; a clock
  reporting `running` at time zero is not yet ready. Muted or missing audio needs no warmup. Keep the startup UI
  until the opening snapshot and bounded preparation are ready, then anchor the three seconds to that monotonic
  start time. Deadline timers update the numbers independently of render cadence; schedule all beeps on the audio
  clock at that same start, never one beep per animation callback. Slow frames must not stretch the count.
  Pause, hiding, failure, and disposal must cancel queued cues and reject late readiness callbacks. Audio interruption
  also cancels queued cues, but unavailable audio must not keep the match waiting beyond the warmup bound.
  Worker errors retain their retry UI, and audio downloads must never gate the countdown or gameplay.
- Share the app's [packages/web/src/input/gamepad/GamepadInput.ts](packages/web/src/input/gamepad/GamepadInput.ts): capture has priority
  over overlays, then menus, then gameplay. On scope transfer, held controls stay blocked until physical release.
  Do not introduce competing polling loops. Blur/disconnect must release controls to prevent stuck movement.
- **System Back (browser/OS Back button):** [packages/web/src/app/platform/systemBack.ts](packages/web/src/app/platform/systemBack.ts),
  mounted once in `App`, keeps exactly one same-URL history entry (`{ neonfallBack: true }`) above the page, pushed on
  the first `pointerdown`/`keydown` because Chrome skips entries added before a user gesture, and reused after reload.
  Each Back returns Forward to that original gesture-created entry before calling `gamepadInput.systemBack()`, which
  runs the active scope's optional `systemBack` handler: the same destination as controller B, one level at a time,
  without entering controller-focus mode. Never re-push the guard from `popstate`: Android Chrome can skip a
  script-created entry without a new gesture, letting the next system Back leave the installed app.
  `useMenuNavigation` honors `onAction('back')` then `onBack`; gameplay (`MatchInput`) sends the pause control, so a
  local game pauses and an online one opens its menu without pausing; Tactics' table opens its menu, and its hand-over
  pauses; Settings key capture cancels. The online lobby leaves exactly like Leave. With no handler (the main title
  view) Back does nothing, by the user's choice: the app never leaves through Back. URL and query flags never change,
  except the one-time removal of an invite's `join` parameter at startup (see Invite links).
  Desktop browser Back and mouse back buttons take the same route. Any new menu, overlay or gamepad scope needs a
  Back destination (`onBack` or `systemBack`) or it silently ignores the OS button.
  Reuse `pressSystemBack` in [e2e/harness.ts](e2e/harness.ts): it requires the guard, calls `page.goBack()` and
  asserts unchanged URL and history length. Cases: menus/Help/Credits/root/reload in [e2e/help.spec.ts](e2e/help.spec.ts),
  consecutive Server status/About/main returns in [e2e/connectivity.spec.ts](e2e/connectivity.spec.ts),
  pause/resume/review/results in [e2e/gameplay.spec.ts](e2e/gameplay.spec.ts), lobby leave and non-pausing online menu
  in [e2e/online.spec.ts](e2e/online.spec.ts), Tactics hand-over/turn in [e2e/tactics.spec.ts](e2e/tactics.spec.ts) and
  native taps in [e2e/touch.spec.ts](e2e/touch.spec.ts), plus `systemBack.test.ts`, `GamepadInput.test.ts` and
  `MatchInput.test.ts`. Disabling the guard in `App` makes the menu and gameplay cases fail.
- **Navigation history:** [packages/web/src/app/navigation.ts](packages/web/src/app/navigation.ts) owns the `Screen`
  union and an in-memory stack (`useNavigation`); the browser URL and history never change. Every Back, Leave, Quit
  and results Back (and so controller B and the OS Back button) returns to the previous screen, so shared screens
  such as Leaderboard return to wherever they were opened from. The title's Single Player/Multiplayer submenus are
  stack entries (`title.view`, TitleScreen is controlled). Reaching the main screen by any route clears the stack,
  and Back there does nothing; the stack is capped at 16, and reopening a screen already in it truncates the stack
  to that position and replaces the entry with the newly opened one.
  Openers record one-shot return hints on the entry they leave (`push(next, hint)`: `focus` (title `about`/`daily`/
  `leaderboard`, About `credits`/`legal`/`serverStatus`, Credits `notices`), `soloFocus`, Daily
  `focusLeaderboard`, leaderboard `returnTo`), cleared when that entry is left again; closing
  screens can update the parent with `back(update)`. Local Play instead keeps the setup it last started: a real-time
  start records its `request` (match type, players, CPUs, positions, game mode, Chill level) and a Tactics start
  records `mode: 'tactics'`, so quitting reopens that setup; the bot case `plays ${mode} without human seats` in
  [e2e/bot.spec.ts](e2e/bot.spec.ts) checks it. `replace` swaps the current entry so Back skips it: Tactics Play
  again. A finished game's replay is not a screen: it opens inside the game screen (see Replay on every results
  screen). Online: a room appearing on Online Play or Host a room
  pushes the lobby; leaving the lobby or a match drops the room and pops back to its opening screen. Host a room's Back
  then returns to Online Play. The legacy `publicRooms` screen key is only an alias for Online Play; no UI opens it.
  A host closing the
  lobby returns everyone to Online Play (`backTo`). Going Offline on a backend screen returns home. Unit cases live in
  `navigation.test.ts`; the browser case is `leaving a hosted lobby returns to Host a room, and Back climbs one level at
  a time to the main screen` in [e2e/online.spec.ts](e2e/online.spec.ts). E2E flows that quit or leave and then use
  a main-menu-only control must climb back explicitly with `climbToMainMenu` in [e2e/harness.ts](e2e/harness.ts)
  (the solo `startSolo` helper accepts an open Single Player menu).
- **Scroll panels never trap the controller:** in
  [packages/web/src/app/menu/useMenuNavigation.ts](packages/web/src/app/menu/useMenuNavigation.ts), Up/Down on a
  focused `data-pad-scroll` region scrolls only while that region still has room; at its edge, or when it cannot
  scroll at all, the same press falls through to ordinary spatial focus movement. This covers every such panel:
  results player statistics, Architect details, leaderboard/Daily standings, Chill records history and the
  Help/Credits/Legal/License readers. Results intercept Left/Right for player cards, so Up/Down is their only
  escape. Resolve the region from the focused element's nearest scrolling ancestor inside the menu root, falling
  back to the menu's own scrolling area; explicit scroll actions keep using that fallback. Keep the Left/Right
  neighbor escape, the single `data-pad-focus` marker and unchanged scrolling before the edge. Remembered focus
  also stays, except where a menu explicitly opts out with `restoreFocus: false`, as results do so a finished
  match always opens on its statistics panel.
  Boundary arithmetic lives in the pure
  [packages/web/src/app/menu/scrollNavigation.ts](packages/web/src/app/menu/scrollNavigation.ts): sub-pixel
  remainders and overscrolled positions count as the edge. Reuse its Node unit tests plus the results-card and
  standings-panel controller cases in [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts), which drive a region to its end,
  require the next control to take focus and confirm the panel still scrolls when room remains.
- [packages/web/src/input/keyboard/KeyboardRouter.ts](packages/web/src/input/keyboard/KeyboardRouter.ts) routes each key to the first
  claiming seat. Bot-only local games still need pause/restart bindings.
- Held keyboard/D-pad auto shift counts elapsed 60Hz simulation ticks, not received snapshots: local delivery is
  60Hz and online delivery is 20Hz. Keep the same DAS/ARR settings for both. `MatchInput` bounds each advancement
  to the source's normal snapshot interval; first, duplicate and older snapshots do not charge repeats, and gaps
  must not accumulate a movement backlog. Disabling/releasing input resets its timing baseline. ARR zero emits
  at most one 32-move slide-to-wall burst per delivery, while ordinary keyboard/D-pad holds survive piece spawns.
  The delay counts only from the press: `MatchInput.ticksBeforePress` credits the fraction of the next delivery
  that ran before it (time since the last snapshot's receipt, capped at one interval), and a controller press
  polled during a delivery forgoes that whole delivery. So the first auto-shift move never fires before the
  configured delay is held, at the cost of up to one delivery late (16.7ms local, 50ms online). Charging the whole
  delivery fired up to 17ms (local) or 50ms (online) early, turning press-rotate-release chords into an extra
  column. Keep the credit cases in `AutoRepeat.test.ts` and `MatchInput.test.ts`; tests asserting exact repeat
  counts pin `performance.now` so a press lands at the snapshot's receipt time.
  Keep batched-tick and lifecycle checks in AutoRepeat/MatchInput/MatchSession tests and the real-socket held-direction
  cases in [e2e/online.spec.ts](e2e/online.spec.ts). Those browser cases use native time; network latency and the
  online snapshot granularity remain, even though neither may multiply the configured repeat delay.
  Defaults (`DEFAULT_DAS_TICKS`/`DEFAULT_ARR_TICKS` in [timing.ts](packages/core/src/engine/timing.ts)) are a 9-tick
  (150ms) delay and a 5-tick (83ms) repeat gap; soft drop stays 20×. The wider gap is deliberate: controller and
  display latency become fewer overshoot cells after a release. These are device-local input preferences, never
  replay or scoring inputs. Changing a default does not bump `SETTINGS_VERSION` (that would reset bindings), so
  players with saved settings keep their stored values; tests read the constants rather than literal tick counts.
- Online input must preserve canonical `PlayerDescriptor.seat` values in the match configuration.
  [packages/web/src/input/MatchInput.ts](packages/web/src/input/MatchInput.ts) maps the owned human to device
  binding seat 0 at the keyboard router only; rewriting its match seat can duplicate a teammate's seat.
  Shared-piece badges use canonical seat numbers even after team reassignment.
- Touch requires exactly one locally controlled human seat; multi-human shared-screen play is ambiguous. Keep the
  decision centralized in [packages/web/src/app/play/touchInput.ts](packages/web/src/app/play/touchInput.ts).
- Horizontal touch spacing is the larger of the rendered column width and `dragCellPixels` (26 CSS pixels by
  default), shared by local and online play. Keep snapping, reversals and upward-stroke re-anchoring on that same
  spacing; tap, hold, downward drag and hard-drop thresholds are unchanged. Retain compact-column one-step nudges,
  longer swipes and reversal checks in [packages/web/src/input/touch/gestureLogic.test.ts](packages/web/src/input/touch/gestureLogic.test.ts).
- **Rotation preference:** Settings offers **Standard (SRS)** and **Stable alignment**. Local seats share the device's
  choice via `gameConfigFrom` in [packages/web/src/input/settings.ts](packages/web/src/input/settings.ts).
  [packages/web/src/net/RemoteSession.ts](packages/web/src/net/RemoteSession.ts) captures each human's choice on a fresh
  room join; the host must not override peers, and reconnects/rematches must not reload changed settings. Configured online
  bots use SRS; temporary substitutes inherit their original human's frozen rotation preference.
- `tapRotation` is touch-only; keyboard rotation comes from bindings. Additive/defaulted settings changes should
  preserve saved bindings, not wipe them via an unnecessary persistence version bump. Check
  [packages/web/src/app/persistence.ts](packages/web/src/app/persistence.ts) before changing stored formats.

## Networking and Scores

- **Schema-first API contract:** [packages/contract](packages/contract) is the single source of truth for every
  browser/shard payload. JSON Schema 2020-12 definitions live in `spec/schemas/**`; HTTP is OpenAPI 3.1
  ([spec/openapi.yaml](packages/contract/spec/openapi.yaml) with path items in `spec/paths/`), the room socket is
  AsyncAPI 3.1 ([spec/asyncapi.yaml](packages/contract/spec/asyncapi.yaml)). Edit the specs, then run
  `npm run contract:generate`; never hand-edit `src/generated/**`. The generator
  ([scripts/generate.mjs](packages/contract/scripts/generate.mjs)) enforces a small keyword subset, requires
  `additionalProperties: false` on objects with properties, a `discriminator` for unions of several object shapes,
  and `$ref` payloads, then emits types, precompiled ajv validators (standalone ESM, no eval, so the strict CSP holds),
  bundled `openapi.json`/`asyncapi.json` and operation/message tables. `npm test` fails when generated output is stale.
  The contract package is a leaf: it imports nothing from core/web/server.
  **Tolerant reader:** runtime validators strip undeclared fields in place, so a newer peer's extra fields never
  reach state, storage or replay hashes; they still reject wrong types, unknown enum values, unknown message
  `type`s and properties declared `false` (forbidden, e.g. caller-supplied identity on account uploads). Semantic
  rules (rules versions, budgets, seat permutations, cross-field settings, Daily windows) stay in the existing
  `core/net` predicates and server code, layered after structural validation; keep their names and signatures.
  Explicit forbidden-key lists in `Room.ts`, `Connection.ts` and `core/net` remain as a second guard.
  `@neonfall/contract/testing` offers strict validators that reject undeclared fields; only tests may import it
  (ESLint), and [contract.test.ts](packages/server/src/contract.test.ts) plus
  [core contract tests](packages/core/src/net/contract.test.ts) validate real payloads after a JSON round trip.
  [contract.types.ts](packages/core/src/net/contract.types.ts) asserts generated and core types stay mutually
  assignable; the flattened `ScoreSubmission` is checked core-to-generated only. Network snapshot `cells`
  use canonical padded base64 of exactly width times height bytes, including hidden rows and charge bits.
  Runtime snapshots remain detached `Uint8Array`s; `decodeSnapshotCells` rejects legacy objects/arrays,
  malformed padding, incorrect lengths and oversized geometry. `encodeServerMessage` respects byte offsets
  and creates one compressed Buffer per broadcast/protocol version; sockets send it with `binary: true`.
  **Binary frames:** every room message, both directions, is one binary WebSocket frame holding the raw DEFLATE
  (RFC 1951, no header) of its UTF-8 JSON, at `WIRE_DEFLATE_LEVEL` 1 from
  [wireCodec.ts](packages/core/src/net/wireCodec.ts). The shard compresses with Node `zlib` (`deflateRawSync`)
  and inflates client frames with `maxOutputLength` `MAX_CLIENT_MESSAGE_BYTES` (8 KiB, the bound the 8 KiB text
  payload limit used to set), so a small frame cannot inflate into a large one; an undecodable or oversized frame
  is dropped and counted (`socket badFrame`) without closing the socket. A text frame is an outdated page: it gets
  a text `versionMismatch` error and the socket closes (`socket textFrame`). Flood limits and `maxPayload` count
  compressed bytes. The browser uses `fflate` synchronously (`binaryType: 'arraybuffer'`), so message order is
  unchanged; `decodeWireText` inflates into one reused 256 KiB buffer and falls back to a growing one when it
  fills, because fflate without a supplied buffer zeroes 128 KiB per block (about ten times the work). This hides
  traffic from a casual look in DevTools and cuts snapshot bytes about 80-87%; it is not secrecy, since the
  bundle decodes it. `npm run bench:capacity -- --scenario wire` measures sizes and costs on real Hard-bot
  snapshots (see [docs/performance.md](docs/performance.md)). `RemoteSession.test.ts` stubs the codec so its
  assertions read JSON text; the real codec is covered by `wireCodec.test.ts` and the transport/SocketServer tests,
  which use `encodeClientFrame`/`decodeServerFrame` from `transport.ts` (as do the network benchmark peer and the
  handover integration client).
  **Snapshot deltas:** a live 20Hz broadcast goes as `snapshotDelta`, the change from the previous broadcast, with a full
  `snapshot` once every `SNAPSHOT_KEYFRAME_EVERY` (20, one a second), on the first broadcast of a round, the final one,
  the first after any catch-up (`Room.catchUp` clears the base, since its snapshot is not the broadcast one) and the
  first after a handover restore (the base is never checkpointed). `Room.broadcastSnapshot` diffs once and shares one
  compressed delta among members at `SNAPSHOT_DELTA_PROTOCOL` (37) or later; older members share one full payload,
  built only when present. Since the admitted minimum reached 37 no older member can join, so the `startMatch.test.ts`
  older-member cases lower an admitted member's `protocolVersion` after joining. [snapshotDelta.ts](packages/core/src/net/snapshotDelta.ts) is hand-written: changed cells
  as index/value pairs, changed keys only for stats, Architect progress, same-length player entries, outcome results
  and team totals, whole values for every other changed field (falling piece, Next, charged cells, Cosmic warning, and
  the players/results/teams lists when their length changes), explicit removals for optional fields, and a full
  snapshot when a fixed field (match ID, modes, geometry, board IDs, dimensions, pilot IDs) or the board or pilot count
  changes. Applying refuses generic patches that set or remove the match's fixed fields, `boards`, `outcome` or
  `tick`, a board's ID, dimensions, cells, stats or pilots, or a pilot's ID or stats, and non-canonical index keys,
  so rebuilt cells always keep the validated full snapshot's geometry.
  Unlisted fields fall through to the whole-value rule, so a new snapshot field
  needs no delta code, but keep the all-mode round trip in `snapshotDelta.test.ts`. Clock fields (match and board
  ticks, every `elapsedTicks`) are derived from the tick on both sides and sent only for a board whose clock stopped.
  Events are never diffed: each delta carries the merged events exactly like a full snapshot. Everyone receives the
  same state; a mode that hid state from some viewers would need per-viewer deltas. `SnapshotFollower` rebuilds the
  stream: [RemoteSession.ts](packages/web/src/net/RemoteSession.ts) applies each delta to its last snapshot,
  validates the rebuilt snapshot with the full snapshot schema (cells stand in as a placeholder, already range-checked
  by `applySnapshotDelta`) and feeds the existing snapshot path; a delta from another base is dropped silently until
  the next full snapshot, and an invalid result reports the usual snapshot error and waits likewise. Unchanged parts
  are shared with the previous snapshot, so client consumers must not mutate snapshots. `npm run bench:capacity --
  --scenario delta` measures bytes and both sides' CPU (see [docs/performance.md](docs/performance.md)). Server tests
  read rebuilt snapshots through `snapshotRebuilder`/`latestSnapshot` in `rooms/testHelpers.ts`; the cadence,
  catch-up and older-member cases are in `startMatch.test.ts`, the browser path in `RemoteSession.test.ts`.
  Keep byte-count backpressure, message ordering and per-broadcast freshness. Transport tests compare each
  shared payload's bytes once, then check that exact buffer identity, binary-frame options, message identity,
  ordering and counts at every recipient; avoid repeated deep traversal of identical byte buffers.
  Recordings and checkpoints
  retain their existing formats. The earlier numeric-object validator measured about 0.18ms for six boards;
  that is not a measurement of the compact format. The validators are the largest part of the main chunk
  (about 530 KB of its 1.9 MB minified).
  Reuse `snapshotCells.test.ts`, `transport.test.ts` and `RemoteSession.test.ts` for every byte/offset,
  standard/wide/shared/six-board shapes, immutable encoded buffers and atomic rejection followed by a valid frame.
  E2E `observeServerFrames`/`readServerFrame` and `observeClientFrames`/`readClientFrame` in [e2e/harness.ts](e2e/harness.ts)
  exclude the frontend's Vite socket, require binary frames and independently inflate them with Node `zlib` before
  existing state comparisons; in-page test sockets use the browser's `CompressionStream('deflate-raw')`.
  `observeServerFrames` turns deltas into the rebuilt `snapshot` messages, so observers never see `snapshotDelta`.
  Keep online Cosmic/Architect/presence/feedback observers and both handover instances on that helper.
  The six-player reconnect/rematch case compares the complete terminal snapshot, including every cell, on host,
  P6 and watcher against observed wire state; retain its real-canvas checks and native controller/touch recovery.
  **Protocol 36 hard cutoff:** the cutover is 36 (binary deflate frames: an older page sends and reads
  only JSON text); protocol 37 added snapshot deltas compatibly, and the N-1 minimum is `MIN_NETWORK_PROTOCOL_VERSION` (protocol 41 moved
  Tactics to its shallow pit; 42 added the profile totals and the claim's `ownPieces`; 43 added the optional `botPlan`
  `orientation`; 44 changed Tactics burn falls; 45 added Tactics blows),
  with later compatible releases above
  it (current version: `NETWORK_PROTOCOL_VERSION`); tabs below the cutoff must refresh. The previous cutoff, 34,
  moved CPU planning to bot runners.
  `NETWORK_PROTOCOL_CUTOVER_VERSION` in core `net/protocol.ts` is the explicit compatibility floor. Older released
  baselines were deleted with the Neonfall rename; capture each new baseline separately. Fixture capture must
  apply the same runtime-to-wire conversion before writing JSON, not serialize typed arrays as numeric objects.
  Room checkpoint restoration rejects members below the admitted minimum, so old-protocol rooms must finish
  before a cutover; do not promise seamless handover of those rooms or silently select cold recovery.
  Room-specific capability minimums (`roomMinimumProtocol`) must also respect the global floor; projected rooms
  require protocol 32 (`BLOCK_GEOMETRY_PROTOCOL`), which every admitted page now exceeds, while planar rooms return the
  admitted minimum. Compute a capability floor as `Math.max(capability, MIN_NETWORK_PROTOCOL_VERSION)`, never as
  `NETWORK_PROTOCOL_VERSION`: that only coincides with the minimum while current equals it, and after the next
  `contract:release` bump it would lock admitted N-1 members out of the room (the `accepts projected geometry with every
  admitted protocol` case in `Room.test.ts`). Check both explicit old-version and default discovery reads.
- **Backward compatibility (N-1):** normal compatible releases admit clients from the previous release, and shards
  always deploy before the browser. Joins accept `MIN_NETWORK_PROTOCOL_VERSION`..`NETWORK_PROTOCOL_VERSION`
  (`isSupportedProtocolVersion`); out-of-range clients get `versionMismatch`. Each `RoomMember` keeps its joined
  version; `joined.protocolVersion` echoes it (older clients require exact equality with their own) and adds
  `serverProtocolVersion`/`minProtocolVersion`. Protocol rejection tests use `MIN_NETWORK_PROTOCOL_VERSION - 1`,
  not `NETWORK_PROTOCOL_VERSION - 1`, which remains admitted under N-1. Cover both supported endpoints and
  assert the actual negotiated `joined` version on reconnect instead of pinning a historical protocol number.
  Every outbound message passes through
  [downgrade.ts](packages/server/src/net/downgrade.ts), a stepwise per-version registry that is currently empty:
  no admitted version needs a transform. `Room.broadcast` encodes at most once per distinct member version. `roomMinimumProtocol` gates rooms whose
  settings need a newer client. `/health` and `/rooms/public` advertise `protocolVersion` (newest) and
  `minProtocolVersion`. The browser blocks online play only when its protocol is outside the shard's range
  (`version.ts` `stale`); a compatible build mismatch shows the non-blocking `update` notice.
  Every deploy, including app-only and risky-fast, runs `npm run contract:release` before verification: it regenerates
  output, ignores annotation-only changes when comparing with the newest released contract, and does not bump an
  unchanged protocol. A compatible wire change bumps to the next version, sets MIN to the previous version (never
  below `NETWORK_PROTOCOL_CUTOVER_VERSION`), updates
  AsyncAPI, captures the released baseline and fixtures, then commits `Release contract v<N>` before verification.
  A hand-bumped protocol gets MIN repaired without crossing that floor and its baseline/fixtures captured.
  Even an unchanged release repairs a minimum below the cutoff. Ordinary breaking changes stop the deploy for
  a downgrader/allowlist decision; an explicitly approved hard break needs a new current version and cutoff,
  matching AsyncAPI metadata and new baseline/fixtures. Reuse `scripts/contract-release.test.mjs` for cutoff
  preservation and later N-1 releases; generic mixed-version tests use injected future ranges rather than
  requiring production admission below the cutoff. Keep inbound schemas additive and register downgrade transforms for outbound
  shapes older admitted clients cannot read. `npm run contract:compat` ([scripts/compat.mjs](packages/contract/scripts/compat.mjs), also run by
  [compat.test.ts](packages/contract/src/compat.test.ts)) checks pending changes against the newest release; when
  current output matches newest, it checks the oldest admitted protocol instead (falling back to newest if absent).
  It fails on inbound narrowing (new required fields, removed
  messages/operations, narrower enums/bounds/types, newly forbidden fields, including newly declared optional ones,
  and HTTP query/header/path parameters that become required or narrower) and outbound breaks (removed or
  newly optional fields, type changes, widened enums or new message types). Annotations are ignored only at schema
  positions: properties and literals named `description`, `title`, `default` or `x-*` still count. Released
  `operations.json` baselines record each operation's effective parameters; one without them only warns that
  parameter compatibility is unchecked. Reviewed exceptions go in
  [compat-allow.yaml](packages/contract/compat-allow.yaml) with a reason; stale entries fail, so remove an entry
  once the oldest admitted baseline already contains its change. It is currently empty. `contract.fixtures.test.ts`
  still expects any older released Daily submission fixture to fail only on its rules version. HTTP evolves additively;
  a breaking HTTP change needs a new `/v2` path beside the old one for a release. Gameplay rules versions
  (`RULES_REVISIONS`, Daily, public replay) are separate and still refuse old clients on purpose. A future
  third-party SDK will need its own, longer deprecation policy.
- **Daily score service:** [packages/server/src/scores/daily/DailyChallenges.ts](packages/server/src/scores/daily/DailyChallenges.ts)
  creates descriptors only for today, using create-if-absent shared storage, not shard-local random seeds on every request.
  Daily rule versions are independent of build stamps; do not change an active day's seed or gameplay semantics during
  deployment. `GET /daily` and daily leaderboard reads are public; `/account/daily/leaderboard` adds private own rank,
  and only `/account/daily/scores` accepts new results. Authenticate before body reading, reject caller-supplied
  identity/seed/geometry/duration, and reconstruct canonical completed solo replays. Normal solo's partial-replay policy
  is not sufficient for daily verification. Share ordinary verification queues, HTTP rate limits and store budgets.
  Retire in-flight leaderboard reads when invalidating after a write. A superseded read may answer its original
  request, but must not repopulate the page cache or remove a newer pending read.
- A daily upload must be fully received and validated before `endsAt`; opening a request or claiming a client finish
  time is insufficient. An admitted job can finish processing afterward on the old board. Post-cutoff retries may
  reconcile an already-saved identical result or join its admitted job, but cannot admit a new run. In-flight writes
  can briefly update Yesterday after reset. Hashes are private and account/challenge-scoped: identical legal inputs
  from different daily players are allowed, while ordinary duplicate protection stays unchanged. Replay verification
  proves legal simulation results, not human-only input or prevention of practice outside the app.
- **Daily storage:** [packages/server/src/scores/daily/DailyScoreStore.ts](packages/server/src/scores/daily/DailyScoreStore.ts) is separate
  from the ordinary 200-row store. Keep one best per account and input type in each `daily:date:mode` partition:
  at most four rows (`keyboard`, `touch`, `gamepad`, `unknown`) per account, with no extra source dimension.
  Show top 200 score rows plus the authenticated player's personal entries/ranks even below that cutoff,
  and retain only Today/Yesterday visibility. `DailyLeaderboardPage.own` is an array of zero to four entries,
  with distinct required input types and `isMine: true`; guests receive an empty array. No singular/null fallback.
  [packages/server/src/scores/daily/CosmosDailyScoreStore.ts](packages/server/src/scores/daily/CosmosDailyScoreStore.ts) uses bounded
  create/ETag retries so lower scores or later equal scores cannot overwrite better/earlier results across shards.
  Ranking is score descending, server admission time ascending, then private document ID ascending. Document IDs
  include the account/input slot; the in-memory tie-break must match that same ordering. Personal metadata reads
  and rank counts are bounded to four input categories and use the shared store budget, without recording payloads
  or increased allowances. Live Session-consistent reads are not a transactional global snapshot.
  Retries locate the original saved fingerprint across the account's categories, return its actual rank and never
  create or relabel another input row, including after cutoff. Daily results show the finished run's input-specific
  best; the leaderboard's Input selector chooses its summary independently.
  Descriptor documents use a separate metadata partition. Daily documents use absolute-expiry-derived TTL ending
  when their Yesterday view ends; updates must not extend it. Container `defaultTtl: -1` leaves ordinary rows without
  item TTL non-expiring. Reject daily operations when TTL/index configuration is missing. API visibility changes at
  reset even if physical TTL cleanup lags. Retention/rate limits are not Cosmos spending caps.
- **Daily replay retention:** [packages/server/src/scores/daily/DailyReplay.ts](packages/server/src/scores/daily/DailyReplay.ts)
  allowlists canonical settings/descriptor/inputs after verification, normalizes solo frame identities to `p1`, preserves
  same-tick input order, and clips only the harmless tail beyond verified terminal `replayTicks`. Private submission hashes
  and retry semantics stay unchanged. Store gzip/base64 recording data and a random public replay ID in the same daily-best
  document under its existing create/ETag condition and absolute expiry. Do not add these fields to shared `ScoreEntry`.
  Keep recordings out of top-200 queries and page caches using explicit metadata projections. A current leader read
  selects one result with the existing ranking order and shared store budget; its query projects recording data only
  when the requested public replay ID matches, so stale-ID reads return metadata without downloading another recording.
  Keep score and recording in that same read. `GET /daily/replay` accepts only date,
  mode and public replay ID; it serves the observed current #1 only, rejects changed IDs with 409, and rechecks expiry
  after awaits. It does not simulate on reads or expose account IDs/private hashes. Coalesce identical in-flight reads,
  cap distinct replay reads at four shared across Daily and ordinary endpoints, and retain HTTP read limits/no-store responses. Bound compressed recordings to 1 MiB,
  decoded public envelopes to 4 MiB plus 128 KiB, and Cosmos document serialization to 1,900,000 bytes. Browser reads
  enforce the decoded byte bound while streaming. Missing/unsupported recordings are unavailable, not another player's run.
  All participants' best recordings expire after Yesterday; only #1 is public. This increases storage/bandwidth and is not
  a spending cap. Downloaded public recordings cannot be revoked, and Today viewing exposes the leader's strategy.
- **Rules revisions:** gameplay tuning that changes what a seed plus inputs produce must not reset data.
  `RULES_REVISIONS` in [packages/core/src/net/leaderboard.ts](packages/core/src/net/leaderboard.ts) has `modes`,
  `scopes` and `boards` (`mode:scope`) levels that add together; bump the narrowest level covering the change and
  never decrease an entry. Shared `SCORE_RULES_VERSION`/`PUBLIC_REPLAY_VERSION` are 2 (the lowest-row lock reset)
  and only `modes.cosmic` is set (1), so the seven Cosmic boards use version 3 and every other board version 2 for
  planar runs. `scoreRulesVersionFor(mode, scope, geometry)` and `publicReplayVersionFor(mode, scope, geometry)` add that
  revision to the shared `SCORE_RULES_VERSION` and `PUBLIC_REPLAY_VERSION`, which stay reserved for changes to
  every board; projected runs also add `geometryVersionOffset` (`PROJECTED_GEOMETRY_VERSION_OFFSET` 1000 plus
  `PROJECTED_RULES_REVISION`), so a projected-only rules change bumps `PROJECTED_RULES_REVISION`. Uploads must carry their board's version, derived via `submissionScope` only after the match fields
  validate; browsers built before a bump are refused for that board only and must update. Stored rows keep their
  `replayVersion`: a mismatch hides Watch and returns 404 without decoding, while the score stays ranked. Fingerprints
  and hosted receipt hashes already include the board's version. No old rules stay playable, and no reset, migration,
  index or protocol change is involved; online rooms are server-authoritative. Update the pinned 39-board table in
  `leaderboard.test.ts` deliberately with each bump. Daily keeps its own `DAILY_RULES_VERSION`: tuning solo
  Marathon, Ultra or Blitz still needs a Daily cutover on a fresh fixed-EST date. Deploy verifiers before the browser.
- **Ordinary winning replays:** [packages/core/src/net/publicReplay.ts](packages/core/src/net/publicReplay.ts) defines
  shared version 2 plus each board's rules revision for every supported competitive scope, including War, Powers and
  Team War. Older ordinary replay versions and the mixed-width `coop` scope are unsupported. Rebuild only
  canonical factory configurations; preserve the actual seed, all pilots' inputs, seat/display order, co-op width and
  per-seat rotation/soft-drop settings. Never publish private owners/hashes, room IDs or the other participants' names.
  [packages/server/src/scores/replay/LeaderboardReplay.ts](packages/server/src/scores/replay/LeaderboardReplay.ts) shares the bounded
  gzip/base64 codec with Daily. Score and optional recording are one conditional best-row write; same-run retries keep
  the saved public ID. A metadata-only improvement must remove the old recording, never attach it to a new score.
  Recordings live until their best row is replaced or trimmed; ordinary records have no Daily expiry. Only #1 gets a
  public replay ID. Existing scores are not backfilled; incomplete solo, over-limit or missing recordings stay ranked
  without playback. Use the verifier's one terminal snapshot to decide completion; do not re-simulate or tighten ranking.
  `GET /leaderboard/replay` accepts exactly mode, scope and public replay ID. Read the observed current leader and its
  matching recording together using ordinary ranking order, never Daily tie rules or a cached page. Keep payloads out
  of top-200 projections/page caches and reuse shared HTTP/store/replay-read limits, streaming bounds and no-store replies.
  Return 409 when the leader's ID differs, including a replacement row without a recording; empty boards or matching
  IDs with missing/unsupported recordings return 404. Daily retains its existing unavailable/expiry response rules.
  Incompatible replay-rule changes bump the affected boards' rules revision; do not tie compatibility to every build stamp.
  Eligible hosted account-owned games use the existing `MatchReplayRecorder`, bounded by ticks and 120,000 input frames.
  The internal replay message precedes the terminal snapshot; capture it in the current `RoomRound` before disposal,
  freeze it with completed data and never broadcast it on live sockets. Preserve mixed per-pilot preferences and the
  original host's score ownership/status recipient through reconnects, rematches and retries. Overflow discards frames
  without stopping the match or preventing an otherwise eligible hosted score. Ineligible rooms never start recording.
  An initially eligible Co-op or Team War round that acquires a substitute immediately discards score recording and remains
  unranked after human return; do not infer final eligibility solely from its immutable starting roster.
  Permanent recordings add storage/indexed-write/bandwidth costs; a nominal 39 active boards, each with 200 rows, is not a spending cap or a
  strict instantaneous bound during conditional overflow trimming. No new resource, index, TTL setting or reset is needed.
  Removing obsolete API support does not delete previously stored documents or their storage costs.
  Reuse codec/Leaderboard/Cosmos/startMatch tests for canonical multiplayer playback, payload privacy, same-row ETag
  pairing, stale-page/current-leader reads and lost acknowledgements. Extend the ordinary cases in
  [e2e/leaderboard.spec.ts](e2e/leaderboard.spec.ts), controller and native-touch cases, and retain Daily acceptance.
  Check all 39 active mode/scope combinations, rejection of obsolete scopes/replay versions, real authenticated capture-to-playback, P1's early elimination, full
  multiplayer terminal cells/totals, zero viewing uploads/history writes, and real pixels at 320px/390px/desktop.
  Skilled Co-op replay fixtures must drive every shared-well pilot with legal inputs; an idle teammate can top out
  a standard-width Sprint before its 40-line goal. Keep that goal and exact replay-state assertions. Controller
  leaderboard adjustment goes through Co-op Wide between Co-op and Versus. Real ingestion fixtures retain
  native time and bounded retries for store backpressure or accepted-but-unknown rank, then require confirmed #1
  and exact playback. Count one accepted client score within the four-attempt limit, not one HTTP attempt regardless
  of service backpressure; viewing still makes no score uploads. Never raise production budgets for these tests.
  The ordinary stored-leader test captures a clone of the actual browser fetch response before the app consumes
  its stream, then restores the wrapper in `finally`. Keep one real request, credential checks and exact payload/
  playback assertions. A 200 streamed response can end as `ERR_ABORTED` in the trace while the viewer loads;
  a later DevTools response-body read may be unavailable even without navigation. Do not refetch or mock the payload.
- **Online Chill:** the room protocol (`NETWORK_PROTOCOL_VERSION`) carries the host's validated `chillLevel` through room settings, public
  summaries and immutable started configurations. Editing it is host-only, lobby-only, revision-bound, and clears
  human readiness when changed. Team swaps and reconnect/rematch preserve it; leaving Chill removes the option.
  Lobby pointer/keyboard gestures preview the level locally and send one configuration on release or blur;
  cancellation, lost edit permission or a newer lobby revision discards the draft without replacing the focused
  input. Ignore further events from a superseded gesture until release. Gamepad steps remain discrete.
  Public/private visibility and match-type filters are unchanged; listings show the Chill level. Reject Chill
  and its level field at ordinary score boundaries, including disguised Marathon payloads, before verification or
  storage. The ranked mode list is Marathon/Sprint/Ultra/Blitz/Cosmic/Architect; do not add a Chill partition or alter Daily.
- **Online teams:** `RoomSettings.teamOrder` is a four-seat permutation,
  defaulting to `[0, 1, 2, 3]`; the host swaps slots through revision-bound lobby configuration. Reject duplicates,
  wrong counts, unsupported objectives, extended wells and powers. Team edits reset human readiness, and a start
  requires all four playing seats to be available and every playing human ready. Freeze the board assignments
  for the round and retain the lobby order through reconnects/rematches; vacancies still require refilling.
  A Team War host may watch and fill all four seats with CPUs, but spectators never gain gameplay input.
  Publish the Team War room type without exposing the team order in public discovery. All-human Marathon/Cosmic/Architect ranks
  P1's team locally or the original host's team online, even on the second displayed well. Spectator hosts have
  no competitive scoring team. Static CPUs, substitution and Chill remain excluded from recording and ranking.
- HTTP request-target parsing must reject malformed URLs with 400, not throw out of the Node callback.
  Socket message parsing in [packages/server/src/net/Connection.ts](packages/server/src/net/Connection.ts)
  separates join identity, revision-bound lobby commands and gameplay input validation before dispatch.
  Keep guest/account identities mutually exclusive and filter action/control-source pairs together only after
  validating metadata against the raw action count; retain the malformed-message and attribution tests.
  [packages/server/src/net/SocketServer.ts](packages/server/src/net/SocketServer.ts) owns pre-upgrade socket quotas,
  first-join/heartbeat deadlines, message/control-frame budgets, and fragment limits. Preserve sender backpressure,
  idempotent cleanup, and current membership ownership on resume. Proxy trust is explicit: direct servers ignore
  forwarded headers; behind Azure the server trusts only the last `X-Forwarded-For` hop, which Container Apps ingress
  appends. Bicep sets `TRUST_PROXY=azure` on every shard app, since the `WEBSITE_INSTANCE_ID` auto-detection only
  recognized App Service; without it every player would share the ingress address's rate limits and socket quota.
  Defaults and overrides are in [docs/security.md](docs/security.md).
- **Room creation and first admission:** HTTP creation and the host's socket join are separate operations.
  [packages/server/src/rooms/RoomRegistry.ts](packages/server/src/rooms/RoomRegistry.ts) must retain never-joined
  rooms across sweeps for a 30-second first-join grace, measured from creation. Abandoned creations expire on
  the first sweep at or after that deadline; they count toward the ordinary room cap and remain absent from
  public discovery. Once any human is admitted, becoming empty again receives no new grace; bot-only abandoned
  rooms are still reclaimed. A lobby closes immediately on the host's Leave, or at the end of
  the lobby host grace after a dropped connection; other lobby/solo retention keeps
  the existing 15-minute idle policy. Active multiplayer
  rooms instead close immediately when their final human player or spectator disconnects.
  Keep the forced create/sweep/join, exact grace-boundary and capacity cases in the Connection/router tests.
  Do not mask this server lifecycle race with browser retries, longer Lobby waits or increased creation limits.
- **Public room discovery:** each shard serves `GET /rooms/public` from its live `RoomRegistry`; there is no
  Cosmos room directory or persistent room state. Private, unoccupied, disconnected-only, expired, and fully
  unjoinable/unwatchable rooms never appear. Publish only generated names, codes, settings, phases, and capacities,
  never private identities, resume tokens, seeds, or member rosters. Bots and retained disconnected pilots use seats.
  A Tactics summary still carries placeholder `matchMode`/`gameMode` fields; consumers must test `tactics` first.
  [packages/web/src/net/publicRooms.ts](packages/web/src/net/publicRooms.ts) queries trusted
  [packages/web/src/net/shards.ts](packages/web/src/net/shards.ts) endpoints with bounded parallelism, timeouts,
  cooldowns, and revocable Online permission. Partial failures must not hide healthy shards. Browser HTTP latency
  estimates are per viewer/shard, not other players' pings; gameplay opens a socket only to the selected shard.
  Listing health checks (`readyShardEndpoints`) ask the map's `url` app first and its siblings only when that app
  is not active: stopped standby apps answer Azure's `403 Site Disabled` without CORS headers, which every
  browser logs as an error. Each check may use the whole 3-second window, because a cold HTTPS connection to
  a far region (measured 0.9-1.2s from Canada to `southeastasia`) outlasts the 600ms room-lookup cap and
  falsely reported that shard unavailable. Room lookup keeps its 600ms checks inside its retry loop.
  Refresh lists only while browsing and visible, and periodically refresh the static shard map. Shards that are
  draining can still list and admit players to existing rooms. Preserve creation/read and room-count limits.
  Public **Join** explicitly requests a playing seat; **Watch** explicitly requests a spectator slot. Recheck live
  capacity at admission and never silently substitute watching for Join. Ordinary code entry retains its automatic
  spectator fallback. Visibility and generated names are not mutable `RoomSettings` or account preferences.
- **Optional Google accounts:** never load a provider SDK or send auth requests for a fresh guest.
  The compact menu link opens Google through the existing server; account state is independent of
  `MatchSession`. See [docs/authentication.md](docs/authentication.md) for direct-Google configuration.
  Guests can play, keep local records and browse leaderboards, but cannot submit new scores.
  Signed-in main-menu identity shows only the read-only gamer tag (labelled **Gamer tag**) and Sign out; hide the guest
  gamer tag without overwriting the saved guest tag, which returns after sign-out.
  Submenus and Daily Challenge show the tag without sign-in or sign-out actions.
  Online Play shows the same read-only line (`data-player-name`): the account's gamer tag, or the guest's dealt
  gamer tag with its `~` marker and a **Sign in on the main menu to verify your gamer tag.** hint (`data-verify-hint`),
  with no text box. Guests cannot change their tag anywhere: the main view shows it as plain text (`data-guest-name`,
  not a button). New room memberships freeze that tag;
  account changes must not rename an existing membership.
  **Go online onboarding:** a player with no guest tag who taps Online (or opens an invite while Offline) sees one
  **Go online** dialog (`data-go-online`, `GoOnlineDialog` in `TitleScreen.tsx`): a 44px **Sign in with Google**
  (`data-online-sign-in`, initial focus) above "Or play as a guest", the dealt guest tag shown read-only
  (`data-guest-preview`, drawn once per dialog by `randomGuestTag` in
  [packages/web/src/app/account/guestTag.ts](packages/web/src/app/account/guestTag.ts)), Cancel and Continue; without an
  auth server only the guest part shows and Continue takes focus. Opening it sends nothing. Sign in, inside the click so the popup
  keeps its activation, goes Online with `setConnectivity(..., nameless)` and no guest tag, unsaved, then calls
  `accountStore.signIn()`, so a new player names themselves once, on the account. The pure `onboardingStep` in
  [packages/web/src/app/account/onboarding.ts](packages/web/src/app/account/onboarding.ts) decides the rest from account
  status changes: success remembers Online (`saveNetworkPreference(..., nameless)`); cancel or failure returns to
  Offline and reopens the dialog with any error; a player Online without a guest tag whose account ends (sign-out,
  deletion, expiry, failed restore) goes Offline, and the next Online tap shows the dialog again. Page hide drops the
  account in memory only, so Offline is saved only once `accountStore.canRestore()` is false (sign-out, deletion and
  expiry remove the marker; an unreachable restore keeps it and retries on the next load). Reload with Online
  saved, no guest tag and `accountStore.canRestore()` goes Online and restores; without a restorable session it stays
  Offline with the dialog open. Online with a saved guest tag still connects directly. The account `GamerTagDialog`
  starts empty. Keep `onboarding.test.ts`, `guestTag.test.ts`, the nameless connectivity/persistence/`canRestore`
  cases, the `Go online` cases in [e2e/connectivity.spec.ts](e2e/connectivity.spec.ts) (four locales at 320px), the
  controller and native-touch Go online cases and `a new player signs in straight from Go online` in
  [e2e/auth.spec.ts](e2e/auth.spec.ts).
- **Gamer tags:** an account's only public name is a gamer tag the player chooses once, at first sign-in. It is
  5-10 ASCII letters, digits, `_` or `-` (`isValidGamerTag`/`gamerTagProblem` in
  [packages/core/src/net/account.ts](packages/core/src/net/account.ts)), unique regardless of case (`gamerTagKey`
  lowercases; the display keeps the chosen case), screened by the shared name check (also with `_`/`-` read as
  spaces) and not a reserved word (player, guest, moderator, support, system, official, admin, anything containing
  neonfall). `isAccountName` checks only the format, so a later moderation change never invalidates existing tags;
  moderation runs once, at claim. Tags never change.
  **Guest gamer tags:** every player's public name is a gamer tag. Guests never choose theirs: Go online deals an
  anonymous `Anon-#####` tag (five digits, `randomGuestTag`) that the player cannot edit. `isAnonGuestTag` in
  [packages/core/src/net/account.ts](packages/core/src/net/account.ts) is the one rule: exactly `Anon-` and five
  digits that also pass `isValidGamerTag`, since about 120 of the 100,000 digit runs read as blocked words
  (`randomGuestTag` draws again, falling back to `Anon-00000`). Browser storage (`anonGuestTag` in `persistence.ts`),
  `App` and Online Play keep or send only such tags, so an older chosen guest tag is dropped and the next Online tap
  deals a new one; settings, controls and records stay. **Server rule:** `Connection` admits a guest joining at
  `ANON_GUEST_PROTOCOL` (41) or later, player or spectator, only under an `isAnonGuestTag` name (an empty name is
  refused too). `acceptableName` still has a guest gamer tag branch for pages from `GUEST_GAMER_TAG_PROTOCOL` (31)
  to 40; since `MIN_NETWORK_PROTOCOL_VERSION` is above 41 it is unreachable dead code to remove, and the `legacyGuests`
  cases in `Connection.test.ts` are skipped (`it.runIf`). No admitted client can bring a chosen guest tag. Accounts are
  unaffected: their name is the session's gamer tag, checked by the final `isValidNickname` branch. The tag is not reserved and need not be
  unique; `GamerTagDialog` still says not to include private information in an account tag. The server marks account members `verified: true` on `RoomPlayer` (`Room.state()`); guests and CPUs
  never carry it. Everywhere other players see a name online, guests show a `~` prefix, which an account tag can
  never contain. Duplicate names are suffixed only within the same class (guests against guests and CPUs, accounts
  against accounts), so a guest never renames a signed-in tag. **Tests:** server tests join guests under Anon tags;
  E2E specs keep readable guest names and the harness maps
  each to one stable tag (`anonTagFor`, used by `guestTag`, `presetOnline`, `enableOnline` and `setGuestGamerTag`,
  which sets the saved tag and applies it like a change from another tab, since the app has no rename).
  Assert guest names through `guestTag()`/`anonTagFor()`, never the readable name.
  The stored field keeps its `nickname` key, as do the wire `nickname`, `sanitizeNickname`,
  `uniqueNickname` and `RoomMember.name`. **One marker module:** [gamerTagIdentity.tsx](packages/web/src/app/account/gamerTagIdentity.tsx)
  owns `GUEST_TAG_PREFIX`, `displayGamerTag` (for strings: titles, aria labels, status text), `TaggedName`/`PlayerTag`
  (for visible names) and `TagIdentityProvider`. `App` provides the room's identities around the online game and
  Tactics screens; local play provides none, so local names stay unmarked. The lobby, HUD names, results cards,
  Architect well labels, Tactics chips/holds/status/results, Say feedback and kick confirmation all go through it,
  so changing the marker (for example to an icon) changes only this module. Reuse `gamerTagIdentity.test.ts`,
  the `verified`/dedupe cases in `Room.test.ts` and, in `Connection.test.ts`, the current-protocol gamer-tag format,
  oldest-admitted-protocol and player/spectator legacy free-form name rejection cases.
  **Registry:** `AccountDirectory` in [packages/server/src/accounts/](packages/server/src/accounts/) (`find`, `claim`,
  `delete`); `CosmosAccountDirectory` keeps `owner:<ownerId>` and `tag:<lowercase tag>` records in the scores
  container's `accounts` partition; the owner record also holds a random 22-character `account` incarnation drawn at
  each claim. A claim creates the owner, tag and incarnation records in one transactional batch, so the tag record's id enforces
  uniqueness; a 409 on the tag is `taken`, an existing owner record returns that account (`existing`, as when another tab
  claimed first), and a timed-out batch is settled by reading the records back. An own tag record without its owner
  record (never expected, since claims and deletions are atomic) is repaired by creating the owner record. A third
  record, `incarnation:<ownerId>`, names the current incarnation: every claim upserts it in the same batch.
  `delete(ownerId, account)` removes only the session's own incarnation: one transactional batch replaces the
  incarnation record on the ETag it read (as a one-hour `ttl` tombstone) and deletes the owner and tag records, so a
  stale deletion whose account was meanwhile deleted and made again (whatever tag either now holds) fails as a whole.
  Conflicts and timed-out batches are re-read and tried up to three times. `MemoryAccountDirectory` serves dev/E2E; it
  reports `shared: false`.
  **Sign-in:** `GoogleTransactions.complete` looks the account up; with no tag it keeps the attempt in a `naming` phase
  for `GAMER_TAG_CHOICE_MS` (10 minutes), refreshes the flow cookie and answers `409 GAMER_TAG_REQUIRED`; no session
  ever exists without a tag. `POST /auth/google/gamer-tag {attemptId, gamerTag}` claims it and issues the session, or
  answers `409 GAMER_TAG_TAKEN`/`400 GAMER_TAG_INVALID` (malformed bodies too) and leaves the attempt open. After each
  directory await the attempt must still be registered and unexpired, so a cancelled, replaced or expired attempt
  never gets a session (a claim that already landed stays). The browser closes the popup and
  shows `GamerTagDialog` ([packages/web/src/app/account/](packages/web/src/app/account/), portaled to `document.body` by
  `AccountControls` so the row's compact 32px link-button styles cannot shrink it,
  status `choosing-tag`, 44px buttons, inline length/character/blocked/taken messages, priority-30 controller scope);
  Cancel, Back, Escape, Offline, leaving the main view or the 10-minute timer cancel the attempt and leave a guest
  (or, for a sign-in started from Go online, return to that dialog Offline).
  Google is asked only for `openid`; profile names and emails are never read. **Deleted accounts:** sessions stay
  stateless, but they carry the account incarnation (`acc`), and `AccountAuth.verifySocket` (every account route,
  `/auth/session` restore and account room join) compares the session's tag and incarnation with the directory, so a
  deleted account's sessions stop working and a recreated one, even with the same tag, never revives them. Answers are
  cached 30 seconds per shard (`ACCOUNT_CHECK_MS`, 10,000 entries): the deleting shard caches the deletion, the issuing
  shard caches a new session's account, and a cached answer refuses a session without a read only if it is under
  `ACCOUNT_RECHECK_MS` (2 seconds) old and was read more than 5 seconds after that session was issued, so a newer
  session is always re-read and a recreated account's session works on every shard straight away. A read that
  finishes after a newer cached answer does not replace it. A directory
  outage fails open (the signed session stands, logged `accountCheckUnavailable`) rather than signing everyone out.
  Only a shared directory, or the process that runs Google sign-in, performs the check: a memory directory on a
  verifier-only process has never seen the account (the multi-backend shards suite relies on this).
- **Account profiles and achievements:** the signed-in main-menu account row shows only the gamer tag and
  Sign out. The gamer tag is the sole profile entry: a 44px, text-link-styled button, not an editor. Do not add
  a separate Profile button beside it. Click, Enter/Space, controller Confirm and tap open the profile;
  Back restores focus to the gamer tag. Profile focuses its Achievements heading on arrival for keyboard as
  well as controller users, keeping Escape within the screen. Submenu names and read-only guest tags are unchanged.
  Retain the account browser checks for name activation, return focus and absence of a duplicate Profile button,
  alongside the name's native-touch round trip. Reuse
  [GamerTag.tsx](packages/web/src/app/account/GamerTag.tsx) for account-tag presentation: supply `tag` and optionally
  `onOpenProfile(tag)` and `identity` (`'guest'` draws the shared marker). It owns its text-link styling, 44px target and focus states, has no account-store, fetching
  or navigation dependency, and renders plain non-focusable text without a callback. Default action labels name
  the displayed player; the main account row retains its existing Gamer tag label. The caller decides whose profile
  to open. Do not route other players to the signed-in account's private endpoint; public lookup remains deferred.
  Keep the standalone `GamerTag.test.ts` cases alongside the existing account/controller/native-touch flows.
  The private `GET /account/profile` derives ownership from the
  session, accepts no query parameters and performs no writes. It returns only the tag, server clock, unlocks,
  completed Daily modes, a capped streak summary, today's `dailyLines`, the lifetime `dailyRuns` total and the lifetime
  `totals` (see Lifetime totals). No public lookup, guest/Offline earning,
  device-history import, ordinary-mode awards other than Daily Lines, profile editing or settings sync. `ProfileScreen` and its reusable `ProfileView`
  in [packages/web/src/app/screens/profile/ProfileScreen.tsx](packages/web/src/app/screens/profile/ProfileScreen.tsx)
  reuse the shared menu, backdrop and controller scope, restore the entry on Back, cancel obsolete reads and
  keep unavailable distinct from zero achievements. Refresh moves focus to the heading before disabling its
  button. EN/FR/JA/RU copy is bundled in `i18n/profile.ts`; no gameplay toast or HUD overlay is added.
  **Profile groups:** show Unlocked first, then In Progress, then Locked, each a disclosure (`AchievementGroup`,
  toggle `data-achievement-group-toggle=earned|progress|unachieved`, region `data-achievement-group`; Locked's toggle
  keeps `data-unachieved-toggle`). Unlocked and In Progress start expanded; Locked holds only
  untouched goals and starts collapsed. Every group resets on each visit and refresh; do not persist
  expansion. Omit empty groups. Known partial progress means completed Daily modes toward all three (n/3), the
  lifetime Daily run total toward a still-locked Daily Runs tier, or a positive active Daily streak toward a
  still-locked streak goal. An expired streak returns its locked goals
  to the collapsed section; earned grants stay visible. Speed and tournament goals have no saved partial
  counters: never infer progress from another badge or invent a personal rate. Reuse the same cards and catalog
  once per badge, without duplicating Daily/Tournament sections. Each 44px disclosure is a real button with
  `aria-expanded` and `aria-controls`; hidden content must leave keyboard/controller navigation. Expanded
  group regions and the Stats heading use the shared `data-pad-scroll` scope, retaining Back and entry focus.
  Reuse profile unit cases for empty/partial/expired/fully-earned states and the existing account/native-touch
  browser cases for default visibility, mouse/Enter/Space/controller/tap toggles, refresh reset, all four locales
  and 320/390/desktop/short-landscape fit.
  The profile frame grows with the display up to 60rem (`.screen.screen` in `ProfileScreen.module.css`: doubled so it
  outranks the composed `brandedScreen` 24rem, which silently won before).
  **Achievement cards** are neon trading cards in a CSS grid (`minmax(min(100%, 11rem), 1fr)`: one column at
  320/390px, two in short landscape, five on desktop): a glowing hexagon emblem with its own icon per badge
  (each tier of a series gets a stronger icon, plus diamond pips showing its tier; `gives every achievement a glyph
  of its own` in `ProfileScreen.test.ts` renders each `achievementBadge(id).Icon` and compares the drawn SVGs, because lucide keeps renamed icons as aliases, e.g.
  `Layers3` is `Layers`), a background block pattern of its own, then the full name, a one-line hint and a footer
  (`data-achievement-footer`) with progress and status. The footer's single grid column is `minmax(0, 1fr)` and the
  progress row wraps, so a count such as `12,345 / 20,000` that cannot sit beside the bar drops under it instead of
  widening the column past the card, which clipped the count and pushed "Not unlocked" off-centre in two-column
  cards. The `profile achievements fit` browser case requires every footer part inside the card and the status
  centred within 1px. **Block patterns:** `achievementPattern(id)` in
  [achievementPattern.ts](packages/web/src/app/screens/profile/achievementPattern.ts) hashes the id (FNV-1a) into a
  seeded mulberry32 draw of seven non-overlapping tetrominoes (overlapping draws are redrawn, at most eight
  attempts per piece) on a 12x16 grid, drawn as an `aria-hidden` SVG
  (`data-achievement-pattern`) that scales with the card. It reads nothing but the id, so every device and player
  sees the same pattern for a badge; changing the generator changes everyone's cards, so `achievementPattern.test.ts`
  pins one id's cells and requires every id's pattern to differ. The rules' fine print (05:00 UTC reset, the 60-second speed minimum, which games count lines, tournament
  byes/forfeits) lives once in the note under the cards, not on every card. State drives the palette: gold for earned, cyan for progress, dim violet with diagonal stripes and a lock
  badge for untouched goals; the status text and lock keep the state readable without colour. All decoration is
  static CSS/SVG (no `filter: blur`, no animation) and `aria-hidden`; keep the `<progress>` element, the
  `data-achievement*` attributes and `h4`/`p` text that the unit and fit checks read.
  **Twenty-eight permanent awards:** Daily Debut is one finished server-verified Daily Blitz, Ultra or Marathon with
  positive score (top-out counts); Daily All-Rounder is every mode in `DAILY_MODES` on any dates. Its id stays
  `daily_both_modes` from when Daily had two modes: grants earned then are permanent and keep their timestamp, while
  accounts without the grant need all three. Neither requires a personal best or rank.
  Tournament Debut goes to both participants in a completed `played`/`cap` series; First Tournament Win goes to
  its winner, in any round. Byes, walkovers, noShow and empty series do not earn those two. Tournament Champion
  follows the official title, including a walkover final. The four Daily streak awards require 5/10/30/90
  consecutive challenge dates. Ninety means days, not calendar months. Any Daily mode counts once per date;
  retries, modes and input categories never add a second day. Use the authoritative challenge date and fixed
  05:00 UTC reset, not local midnight or a rolling 24 hours. Yesterday's streak remains active until Today
  ends. A missed date resets active progress, never earned badges; show 90+ at the capped target, not an
  uncapped lifetime record. The open page updates this clock-derived value at reset without a database job.
  **Daily speed awards:** Daily Pace has 1, 1.5 and 2 pieces/sec tiers; Daily Clears has 0.25, 0.5 and
  0.75 lines/sec tiers. Every Daily mode qualifies with a finished, positive-score, server-verified run lasting
  at least 3,600 active ticks (60 seconds), including a top-out after that minimum. Compare each verified
  `piecesPlaced`/`lines` total times 60 against verified `elapsedTicks` times the threshold, without rounding
  displayed rates. These are whole-run averages, not peaks or rolling windows; pauses and countdowns do not
  consume simulation ticks. `DAILY_SPEED_TARGETS` and `DAILY_SPEED_MIN_TICKS` in core `net/profile.ts` are shared
  with the localized profile requirements. Repeated attempts on an already completed date and non-best scores
  can earn new tiers without adding a streak day; grant timestamps remain unchanged on retries. Never use
  claimed totals, replay viewing or client clocks, and do not backfill old scores or retain new per-run history.
  The existing extensible unlock-ID contract and profile document need no schema/protocol change or migration.
  Keep exact-threshold/one-tick/minimum-duration, verified-every-mode, legacy two-mode All-Rounder, duplicate-date, concurrent Cosmos grant
  and deletion tests. Reuse profile browser cases for every badge (they count `ACHIEVEMENT_IDS`), earned/locked speed tiers and
  EN/FR/JA/RU text at 320/390/desktop/short-landscape sizes, plus native touch and short-run non-award checks.
  **T-Spin Clear, T-Spin Chain 2/5 and Clear Streak 10/20** (`DAILY_TSPIN_ID`, `DAILY_TSPIN_CHAIN_TARGETS`,
  `DAILY_CLEAR_STREAK_TARGETS`, ids `daily_tspin`, `daily_tspin_chain_<n>` and
  `daily_clear_streak_<n>`) come from verified Daily runs only, in any mode and of any length. `verifyCanonicalRun`
  reads the scoring board's `lineClear` events while it replays: `tSpinClears` counts full T-spins that cleared at
  least one row (minis and zero-line spins do not count); `tSpinChain` is the longest run of consecutive line clears
  that were all such full T-spins (pieces that clear nothing keep the chain, any other clear, minis included, resets
  it; on a shared well only the scoring pilot's own clears count either way). `clearTracker` in `verify.ts` folds the
  events and `verify.test.ts` covers it; `clearStreakLines` is the most lines cleared by
  consecutive clearing pieces, restarting whenever a lineClear's `combo` is 0 (the first clear after a piece that
  cleared nothing; hold does not break it). `storedRun` drops all three, like `ownLines`, so they never reach score rows.
  Ordinary uploads compute them but award nothing. The Daily award passes them in `stats`; `applyAchievementFact`
  validates them as safe non-negative integers (absent means zero). Keep the threshold and invalid-stat cases in
  `ProfileStore.test.ts` and the bot-run case in `DailyChallenges.test.ts`, which checks the verifier's numbers
  against an independent per-piece reference built from public totals.
  **Daily Runs awards:** Daily Runs 10, 100, 1,000 and 10,000 (`DAILY_RUNS_TARGETS`, ids `daily_runs_<n>`) count
  every finished, server-verified, signed-in Daily run with a positive score, in any mode, on any days (no
  consecutive days needed): retries of the same mode and day, top-outs and runs that are not a personal best all
  count, like Daily Debut. Guests, Offline and replays never do. `DailyChallenges.submitRun` passes the run's private
  replay fingerprint as the Daily fact's `run` key (`daily:<hash>`), and `applyAchievementFact` keeps
  `progress.dailyRuns` (`total`, `date`, up to `MAX_DAILY_RUN_KEYS` (1,024) hashed run keys, `previousKeys`).
  A retried upload that was not a personal best is verified and awarded again, so the keys are required: they are
  kept by **challenge date**, not award time, because an upload is admitted only before its challenge ends, so a
  run's retries share its date. A newer date moves the keys to `previousKeys` when it is the next day (for jobs
  admitted before the reset that finish after it); older dates are ignored. Once a date holds 1,024 runs, further
  runs that date stop counting rather than forgetting earlier keys. There was no backfill: the server never kept a
  per-run history, so every account started at zero when the awards shipped. The profile view adds only the
  `dailyRuns` total (never the keys); the profile shows it toward each locked tier. Keep the Daily Runs threshold,
  dedupe, cap and malformed-key cases in `ProfileStore.test.ts`, the non-best retry case in `DailyChallenges.test.ts`,
  the router privacy case, the profile screen case and the `daily_runs_10` assertion in
  [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts).
  **Daily Lines awards:** Daily Lines 100, 1,000, 10,000 and 20,000 (`DAILY_LINES_TARGETS`, ids `daily_lines_<n>`)
  count lines cleared within one fixed-EST Daily day (05:00 UTC reset), by the day the server awards the game, so a
  game crossing the reset counts wholly toward the day it finished. Only the player's own clears count: the scoring
  pilot's lines on a shared Co-op/Team War well. Sources: every Daily run (folded into the existing `daily` award,
  one write), ordinary account uploads (`Leaderboard.submit` takes the session's account incarnation), every
  signed-in human of a ranked online round (`awardOnlineLines` in `scores/online.ts`, after `onMatchFinished`, using
  each member's private `profileAccount`, which `Connection` records at join and room checkpoints carry but
  `Room.state()` never sends) and both players of a played/capped tournament series (each game's private `lines`
  on `TournamentGameResult`, summed into the existing per-side `tournamentMatch` award; public views keep only
  winner/scores). Guests, Offline, Chill/Practice, CPU-assisted, unranked and pace-rejected rooms never count: online
  awards reuse `recordOnlineResults`' hard-drop pace and piece-rate checks (`roundPace`). Every award passes
  `lines: { key, count, trusted? }`; `applyAchievementFact` stores `progress.dailyLines` (`date`, `lines`, `trusted`,
  up to `MAX_DAILY_LINE_KEYS` (1,024) hashed game keys) so a retried upload or award never counts twice, starts a new
  day's count from zero, ignores an older day's late award and never removes an earned badge. Keys are never evicted:
  once a day holds 1,024 games, further games that day stop counting rather than forgetting which were counted.
  The first counted game of a new day moves the previous day's keys to `previousKeys`, so a retry arriving just after
  the 05:00 UTC reset cannot count the same game again; only that one previous day is kept.
  Ordinary uploads count lines only with a run ticket and are keyed by it (`ticket:<jti>`): a ticket names one game
  whatever recorder tail a retry carries and bounds when it can be retried, while a ticketless legacy upload could be
  resent at any time, so it counts nothing. The profile view adds
  only `dailyLines { date, lines }`; `profileDailyLines` shows zero once the day has passed, and the profile screen
  shows today's count toward each locked tier. Ordinary and online awards are best-effort: a failed write logs
  `profileLinesFailed` and never changes the score result. They use their own small store allowance (`lineProfiles`
  in `main.ts`), never the shared score `ScoreStoreBudget`: sharing it starved score writes and the Daily catalog
  with 503s in the real score-ingestion browser cases. **Limitation:** an ordinary upload that cannot rank is not
  replayed for the board. When the verification queue is idle (`VerificationQueue.idle`) and the run is at most
  `IDLE_REPLAY_MAX_TICKS` (20 minutes), it is replayed anyway after replying and counts its verified own lines, still
  subject to the run ticket's timing check;
  otherwise the browser's claim is trusted (`claim.ownLines`, else `claim.lines` for unshared wells) only with a valid,
  timely run ticket, a passing hard-drop pace check, at most `TRUSTED_LINES_PER_SECOND` (2) and own lines at most the
  board's lines. A modified client can therefore inflate its private count within those bounds; trusted lines are
  stored separately and `trafficSummary` counts `profile lines trusted/verified/refused`, so this can be tightened
  later (for example by replaying every run once capacity is measured). Keep the Daily Lines cases in
  `ProfileStore.test.ts`, the `daily lines from ordinary uploads` cases in `Leaderboard.test.ts`, the online case in
  `online.test.ts`, the checkpoint case in `Room.test.ts`, the tournament lines assertions and the profile screen cases.
  **Lifetime totals:** every game Daily Lines counts also adds to `progress.totals` (`{games, lines, pieces, ticks}`),
  through the same award, key and dedupe branch: the award's `lines.played` (`GamePlayed {games, pieces, ticks}`)
  carries the player's own pieces (`VerifiedRun.ownPieces`, the pilot's `piecesPlaced` online) and their board's
  active `elapsedTicks`; a tournament series counts `match.games.length` games, summing private per-game `pieces`/
  `ticks` on `TournamentGameResult` (never in public views). Games that clear no lines now count too, so callers no
  longer skip zero-line games; a fact without `played` counts one game. The 1,024-games-a-day key cap and the
  previous-day retry window apply alike, and nothing was backfilled: totals started at zero when they shipped.
  A believed (trusted-claim) ordinary upload adds its game, lines, `min(claim.elapsedTicks, totalTicks)` and the
  optional `claim.ownPieces` (the browser's own piece count, refused with the whole claim when it exceeds
  `exceedsHumanPieceRate`; browsers that omit it add no pieces). The profile view adds `totals` only once any game counted; the
  profile shows a **Stats** section (`data-profile-stats`, tiles `data-profile-stat=games|lines|pieces|time`, zeros
  when absent) between the summary and the groups, with play time as `formatPlayTime`. The tiles are a 2x2 grid,
  becoming one row of four through a container query once the frame itself is 40rem wide (a viewport media query
  gave four cramped columns in a narrow frame and wrapped every value); play time draws its units
  smaller and keeps each number with its unit (`data-play-time-part`), and no value may wrap. Keep the totals cases in
  `ProfileStore.test.ts`, `Leaderboard.test.ts`, `online.test.ts`, `DailyChallenges.test.ts`, `TournamentService.test.ts`,
  the router profile case and `ProfileScreen.test.ts`, and the stats fit checks in the `profile achievements fit` case.
  **Storage:** [ProfileStore.ts](packages/server/src/profiles/ProfileStore.ts) owns the pure evaluator and memory
  adapter; [CosmosProfileStore.ts](packages/server/src/profiles/CosmosProfileStore.ts) uses the existing scores
  container's `/leaderboardId = profile:<account incarnation>` partition. Never key achievements by reusable
  gamer tags or provider owner IDs alone. `profile` holds versioned progress and grants; `daily:YYYY-MM` holds
  sorted unique completed day numbers (at most 31). Monthly records are private, non-expiring account-lifetime
  activity receipts: at most twelve small documents per active year, not constant total storage. Definitions
  and labels stay in code; reads of an absent profile return empty progress without creating it. New dates read
  at most seven neighboring months to reconcile out-of-order admitted completions, then atomically update the
  month, profile projection and grants in one ETag-guarded batch. Repeated dates need only profile/month reads;
  a newly completed mode can still update Daily All-Rounder. Every calendar mutation guards the profile ETag.
  Account deletion fences the partition with a minimal non-expiring deleted profile marker, removes its
  calendar records in bounded pages, then permits tag release. Old jobs must never reactivate that marker.
  The random-ID marker is intentionally retained without achievement/history data; a recreated account gets
  a different partition. The account-deletion confirmation explicitly includes achievements and Daily progress.
  No new container/index, data reset or production budget increase is required.
  **Authority and retries:** Daily awards happen after replay/admission/ticket/positive-score checks and before
  `saveBest`, including non-best attempts. Existing saved-result reconciliation makes no historical backfill.
  Profile failure is a retryable persistence failure; successful profile progress can precede a later score
  save failure because these are different partitions, not a distributed transaction. Existing Daily cutoffs
  and bounded retries remain; no outage-proof delivery is promised. Tournament registrations and persisted
  entrants retain the account incarnation, including the Cosmos registration projection. Legacy entrants
  without it earn nothing rather than guessing their identity. Separate per-participant/title `profileAwards`
  checkpoints retry independently of Elo (one recipient per pump, five-second failure backoff), so one-token
  refills cannot keep replaying a saved winner and starve the runner-up. Maximum checkpoint count is 127.
  Profile IO uses the existing shared score-store budget (Daily Lines from ordinary uploads and online rounds use
  their separate `lineProfiles` allowance, see above), never per-frame work or increased allowances.
  Error logging redacts profile partition identities, including URI-encoded addresses quoted by Cosmos.
  Daily's `beforeSave` hook runs the raw profile award inside the existing `daily.saveBest` write admission,
  after store readiness and challenge availability/expiry checks, before the score write. Recheck expiry after
  the awaited award before writing the score. Do not charge separate admissions, which can starve the score on every one-token
  refill. Both operations remain non-atomic across partitions and consume their actual Cosmos request units.
  Keep profile store/transport/render tests, Daily non-best/failure tests, tournament participant/title/recovery
  and one-token retry tests, and authenticated router privacy/deletion tests. Browser coverage extends the
  existing account, Daily, tournament and native-touch suites: real awards, reload, zero viewing writes,
  controller/system Back, unavailable/refresh and all four locales at 320/390/desktop/short-landscape sizes.
  Unit calendars cover exact thresholds, duplicate days, month/year/leap boundaries and shuffled 100-day
  sequences against a full-calendar reference; SDK mocks are not live Cosmos concurrency certification.
  The real account-deletion browser case retains native countdown timing because score/profile sweeps share
  the server's real write budget. After the burst of real Daily standings reads, the profile check may retry
  an observed 503 through Refresh with bounded native-time backoff; other response failures still fail.
- Identity is frozen at run start and room join. No guest-score claiming or local-settings sync.
  Signed HttpOnly cookies and an expected session marker authenticate `/account/*` requests;
  `acct:` is reserved at every guest entry point. Guest routes ignore ambient account cookies,
  and account failures must never fall back to guest uploads. Keep private owner IDs, real names,
  emails, OAuth codes, and cookies out of public DTOs, URLs, logs, and browser storage.
- [packages/server/src/auth/google.ts](packages/server/src/auth/google.ts) owns one-time OAuth
  transactions; [packages/server/src/auth/session.ts](packages/server/src/auth/session.ts) owns the
  30-day first-party session. Preserve state/nonce/PKCE, callback completion guards, exact origins,
  HttpOnly/Secure cookie scope, bounded requests, and fresh account proof at reconnect/new-round start.
  Offline closes pending login and revokes the browser lease without sending logout; Online never
  resurrects revoked jobs. Stateless sessions do not promise all-device logout or instant global revocation.
  Session version 3 carries the gamer tag as its `name` claim and the account incarnation as `acc`; version 2 sessions (Google-derived names) are refused,
  so every player signs in again and chooses a tag. Preserve private/public identity separation. Do not retain
  surnames, email, pictures or Google tokens. Browser persistence keeps only marker/expiry, never the tag.
- **One Google callback on the site:** the only registered redirect URI is the site origin's static
  [callback.html](packages/web/public/auth/google/callback.html) (`<web origin>/auth/google/callback.html`
  locally), never a shard app, so adding, moving or swapping shard slots needs no Google console change.
  Its script holds no credentials: it strips the query and posts `{ type: 'neonfall-google-callback', state,
  code }` only to its same-origin opener. [account.ts](packages/web/src/net/account.ts) accepts it only from
  the attempt's popup and `window.location.origin`, then calls `POST /auth/google/exchange` and
  `/auth/google/complete` on the app that ran `/auth/google/start`; the server checks attempt ID, Origin,
  state and the host-only flow cookie (same-site, so sent) before the PKCE exchange. Each attempt pins
  that app: `authServerUrl` in [shards.ts](packages/web/src/net/shards.ts) maps the baked
  `VITE_AUTH_SERVER_URL` (any app of the sign-in shard) to that shard's current map `url`, with a fresh
  map read at sign-in start and the cached map for restore/sign-out, falling back to the baked URL.
  `accountAuthFromEnvironment` and `productionAccountSettings` require the redirect to be an allowed
  frontend origin plus `/auth/google/callback.html`; `scripts/local.mjs` derives it from the web port.
  The legacy `GET /auth/google/callback` handler in `auth/http.ts` is unused since the site callback shipped and can be
  removed. Reuse `http.test.ts`, `account.test.ts`, `shards.test.ts`, the local/
  release/handover script tests and [e2e/auth.spec.ts](e2e/auth.spec.ts)/security cases, whose
  `fakeGoogle` asserts the web-origin callback path.
- **Name moderation:** `containsProfanity` in [packages/core/src/net/nameModeration.ts](packages/core/src/net/nameModeration.ts)
  backs `isValidNickname` in [packages/core/src/net/roomCode.ts](packages/core/src/net/roomCode.ts), so guest gamer tags,
  room names and account gamer tags share one check in browser and server. A name is rejected if any part matches: the
  `@2toad/profanity` English whole-word list (as the name, with digits read as spaces, and with spelled-out letters
  such as `f_u_c_k` joined); `obscenity`'s English preset with its recommended transformers, which catches leetspeak
  (`f4ck`), stretched letters (`fuuuck`), glued words (`bigdick`) and Unicode look-alikes, with `ENGLISH_ALLOWED`
  (Dickinson, Shiitake, Cockpit, Penistone...) on top of its whitelist; a curated French whole-word list (accents
  folded) and curated Russian/Japanese stems matched as substrings (katakana folded to hiragana). The package's own
  French/Russian/Japanese lists are machine translations of its English list that block ordinary words (login,
  password, best, full), so they are deliberately unused. Both matchers are built lazily once. Keep sanitization
  separate from acceptance; preserve legitimate names such as Cassidy, Scunthorpe, Sexton, Dickinson, Assassin,
  Grasshopper and Dominique, which the `roomCode.test.ts` table pins. Browser feedback does not replace server admission.
  Account room names come from the verified principal, not client nickname fields. Guests are dealt Anon tags
  (see Gamer tags), so a blocked or chosen stored guest name is replaced without resetting controls or local records.
  Revalidate duplicate-name candidates after truncation and suffixing: an accepted original can become blocked.
  Fall back to a room-unique `Player` name for both player and spectator joins when this happens.
  This raises the bar, not comprehensive moderation: other languages and inventive spellings still pass, and
  historical score rows are not rewritten.
- **Offline-first:** all backend work must respect the revocable permission in
  [packages/web/src/net/connectivity.ts](packages/web/src/net/connectivity.ts). Going Offline aborts requests/retries;
  re-enabling Online must not revive revoked work or upload a run started Offline. Static assets (including the
  precached music and effects), PWA caching, and audio downloads are separate from backend permission.
- [packages/web/src/app/scores/useScoreSubmission.ts](packages/web/src/app/scores/useScoreSubmission.ts) freezes run-start policy,
  name, and private identity. Preserve cancellation, stable retry data, and the four-total-attempt limit;
  honor server cooldowns and existing duplicate/reconciliation handling. Do not add an unbounded upload queue.
  Guest/Offline starts never record score-upload replays or become ranked after later sign-in. Preserve
  separate local best/history writes. `POST /scores` rejects guest writes; `/account/scores` verifies the
  session before reading a replay and rejects client-supplied owner/name fields. Keep shared write guards;
  a private account-ID prefix is not authentication. Public reads and historical rows remain unchanged.
- Leaderboards have seven active match categories: **Single player (`solo`)**, **Co-op (`coopStandard`)**,
  **Co-op Wide (`coopWide`)**, **Versus (`versus`)**,
  **Versus War (`war`)**, **Versus War: Powers (`powers`)**, and **Team War 2v2 (`teamWar`)**.
  Marathon/Sprint/Ultra/Blitz/Cosmic/Architect support the first six; Team War ranks Marathon/Cosmic/Architect, giving 39 active partitions.
  Keep `leaderboardSupportsMode` consistent across catalog, HTTP admission and replay validation; never serve a
  blank unsupported Team War Sprint/Ultra/Blitz board. All ranked multiplayer requires 2-6 humans (exactly four
  for Team War). Practice/Chill, static CPUs and temporary CPU assistance remain unranked.
  Local competitive uploads save **P1/seat 0's individual result**, or **P1's shared-team total** for Team War,
  under the browser's frozen account. Online scores use the original host's player/team result, never the winner,
  current host or first displayed board. The score owner need not win: retain early elimination and surviving-board results.
  Standard and wide Co-op have separate partitions. The retired mixed-width `coop` and transport-specific
  `onlineVersus` categories are unsupported by menus, ordinary reads/writes and replay downloads; add no aliases,
  compatibility reads or dual writes. Do not reclassify, migrate or delete stored scores as part
  of removing compatibility; data maintenance needs separate authorization.
  Every category and its database partition combine local and online play. Partitions stay `mode:scope`;
  document IDs append the private account/input slot from `scoreSlotKey`, plus `:projected3d` for projected runs
  (planar IDs keep the input-only form). Either source can improve that slot's
  best, and weaker same-slot runs cannot replace it. Player counts share a category. Keep at most eight rows
  per account per board (`MAX_ORDINARY_SCORES_PER_PLAYER`): one for each `keyboard`, `touch`, `gamepad`, and
  `unknown` input in each block geometry, and the existing
  200-score-row capacity (not 200 accounts or 1,600 rows). Different modes/scopes have independent eight-slot bounds.
  A lower result in a new input category can rank if it meets the board cutoff. Ordinary trimming can remove
  personal categories; the eight-slot cap is not a promise to retain every account's eight bests.
  Keep dominant-input detection and shared-team aggregation unchanged; one mixed-input run writes only one slot.
  Input categories are attribution, not hardware attestation; legal replay verification does not prove a
  physical device was used.
  Required public `source` metadata is server-owned: verified browser uploads are `local`, hosted round writes
  are `online`. Local means one-device play, not Offline. Preserve source and dominant input with the winning
  score/recording under the same conditional write; retries or weaker runs must not relabel the saved best.
  Include source in bounded Cosmos metadata projections and public replay entry validation, never in the key,
  ranking order or replay fingerprint. Reject client-supplied sources and ordinary stored/public rows missing
  source or input metadata; stored player counts are required too, with no legacy solo-count default. Explicit
  `unknown` input remains valid when device attribution is unavailable. Never guess sources or backfill stored
  rows. Daily's shared score statistics remain source-independent. Filters show the saved input-specific bests,
  never separate per-source bests. All retained rows for the account have `isMine: true`. Retain shared-best
  replacement, source round-trip and missing/malformed metadata tests.
  Saved-run receipts remain owner/fingerprint based, not merely the first owner row or the newly claimed input.
  Return the actual saved run's rank without a second write or relabelling, and preserve input-independent replay
  hashes and cross-owner duplicate protection. Genuine unfinished prefixes still require verification.
  Memoize retry-prefix hashes per distinct saved tick count within the request, reusing the already computed
  full-request hash. Equal-tick input slots must not re-encode the same frames, including below-cutoff retries.
  Browser label fixtures must satisfy `LeaderboardPage` with explicit source and input; missing-field cases
  assert unavailable standings separately, while literal `unknown` input still renders its accessible label.
  Reuse `scoreScopeFor` and the DTOs in [packages/core/src/net/leaderboard.ts](packages/core/src/net/leaderboard.ts).
  Scope and public replay encoding depend only on the canonical configuration, not transport; callers cannot select
  a scope or scoring pilot. Preserve local-upload/hosted-write shared-best and Cosmos same-key/ETag cases.
  Sprint needs the scoring board's own line goal and ranks by time;
  other modes require a positive score and rank by score. Opponent Sprint completion never qualifies P1.
  Both rotation modes use these same boards. Local uploads require a uniform normalized rotation mode from the frozen replay config;
  mixed-mode online rounds remain server-owned and must not be converted into client uploads.
- Local competitive replay uploads preserve every participant's inputs, count, board seat order and canonical powers setting, but never accept a
  caller-selected scoring seat or account owner. Validate every board's standard geometry and uniform preferences;
  rebuild via `localMatchConfig`. Shared-screen HUD focus is not score ownership: `selectLocalBoard` can return
  the first displayed board, so score capture must find `p1` explicitly. Individual control labels use P1's actions;
  shared wells aggregate only their team's actions, never the opponent's. Keep competitive games out of solo personal-best/history persistence.
- Never trust client score claims or arbitrary match rules. The server reconstructs canonical replay configurations;
  validated soft-drop and rotation preferences are intentional replay inputs. Keep verification bounded and yielding in
  [packages/server/src/scores/verify.ts](packages/server/src/scores/verify.ts), and retain queue/rate/store limits.
  These safeguards are not a Cosmos spending cap.
- **Background score verification:** a one-core B1 shard (the former App Service host) measured about 10x slower than a desktop for replay work,
  and a cold worker/JIT slower again, so a flat 2-second budget failed every honest Marathon over roughly six minutes.
  On shards, ordinary and Daily uploads replay in one long-lived `worker_threads` worker
  ([WorkerVerifier.ts](packages/server/src/scores/WorkerVerifier.ts), entry
  [verifyWorker.ts](packages/server/src/scores/verifyWorker.ts)) behind the existing serial `VerificationQueue`, so a
  replay no longer blocks the event loop that serves rooms; on the 0.5-vCPU container it still shares the CPU. `verificationBudgetMs`
  gives `max(2 s, 0.25 ms x totalTicks)` capped at 60 s (54 s for a 60-minute run), charged in the worker's own **CPU
  time** (`process.threadCpuUsage()`), not wall time: measured on s0 while it was B1, the VM was memory-starved (about 1.3 GB swap in
  use, our process partly swapped out, roughly 26% CPU pressure from platform processes), so wall time ran 2-5x ahead of a
  replay's CPU work and failed honest runs. A real 23,053-tick human Daily Marathon costs about 150-250 ms CPU there and
  about 20-40 ms locally, the same per tick as bot replays: there is no human-input engine hot spot. The worker serializes
  its jobs so a warm-up never shares a run's CPU accounting. `start()` boots and warms the worker at server start with
  `verifierWarmUpRun` (a 1,200-tick scripted solo Marathon, no bots or randomness) and repeats it every 60 s while idle,
  so code stays compiled and pages resident; on s0 this halved the first upload (1.1-1.2 s to about 0.57 s elapsed).
  A worker exceeding `budget x wallFactor (6) + 5 s` of wall time is terminated and replaced; a crash rejects its pending
  runs (503 to the browser) and the next run starts a fresh worker; a replaced worker's late messages are ignored.
  `Leaderboard`/`DailyChallenges` accept an optional `verifier` and fall back to inline wall-clock `budgetMs` replay,
  which unit tests use. [__fixtures__/human-daily-marathon.json](packages/server/src/scores/__fixtures__/human-daily-marathon.json)
  is a real human touch run (seed and inputs only, published with the player's consent), recorded under Daily rules v1.
  The lowest-row lock reset makes those inputs diverge, so `WorkerVerifier.test.ts` replays it under the current rules
  and pins that outcome (`HUMAN_RUN_UNDER_CURRENT_RULES`); the file's `expected` keeps the original v1 result. It must
  replay to those exact stats inline and in the worker. The bundle ships `dist/verifyWorker.cjs`
  beside `server.cjs` (`build.mjs` defines `NEONFALL_VERIFY_WORKER`; the shard image includes it); source runs (dev,
  E2E) load the TypeScript entry with `--import tsx`. Uploads sent with `Prefer: respond-async` (every current browser)
  that are not settled within 500ms answer **202** with `SubmitResult.verification` `{ id, pollAfterMs }` and no
  reason/code; [ScoreVerifications.ts](packages/server/src/scores/ScoreVerifications.ts) keeps at most 64 owner-bound
  jobs in process memory, each finished result for 5 minutes, and waits synchronously when full. The background work is
  tracked for handover drains. `GET /account/scores/verification?id=` (account session, origin, `reads` limiter) returns
  the pending result again or the final one; another account's, unknown or expired ids are 404. Daily admission is still
  decided at receipt, so a job may finish after the reset as before. Uploads without the header keep the synchronous reply,
  so older browsers are unaffected. Jobs are not checkpointed:
  a restart or handover forgets them and the browser's 404 resubmits the same run to the same shard, where saved-run
  reconciliation answers. The browser polls the shard that accepted the upload at `pollAfterMs` (at most 240 polls,
  tolerating three consecutive failed reads), showing **Score submitted for verification...**; this `verifying`
  progress state is browser-only (`ScoreUploadProgress`), never sent on the room socket. `SCORE_VERIFY_TIMEOUT` is no
  longer retryable: replaying the same run is deterministic, so other shards would time out too. Keep
  `WorkerVerifier.test.ts` (real worker parity on the human fixture and a bot run, warm-up/keep-warm, wall ceiling,
  stuck/crash/late-reply cases, budget bounds), `ScoreVerifications.test.ts`,
  the router `background verification` cases and the web `background verification` net tests.
- **Ranked-run integrity:** verification proves legal inputs, not human play or when a run happened, so two server
  checks bound what a legal replay can rank; [docs/security.md](docs/security.md) describes them for operators.
  **Pace caps:** `HUMAN_PACE_WINDOWS` in [packages/core/src/net/pace.ts](packages/core/src/net/pace.ts) allow each
  player at most 50 hard-drop ticks in any 300 ticks, 180 in 1,800 and 1,350 in 18,000: roughly elite human rates at
  each duration plus about 10%, from a 10-per-second burst ceiling to 6 and 4.5 per second sustained. Count only
  ticks containing `hardDrop`, per player (solo frames pool), so held keys, soft drop, rotation, hold and mashing
  cannot trip them; there is deliberately no one-second window. `verifyCanonicalRun` rejects
  `SCORE_REPLAY_IMPLAUSIBLE` before simulating ordinary and Daily uploads. Hosted rounds check every seat's recorded
  frames, or `exceedsHumanPieceRate` on each board when no recording exists, and send the owner the same code without
  saving. Keep fixtures and benchmarks under human pace rather than exempting them: Hard bots (about 2 PPS) pass,
  Ace-speed inputs do not. **Run tickets:** a signed-in Online ranked local start (solo, all-human local multiplayer,
  Daily; `runTicketRequestFor`) first sends `POST /account/run-tickets`; guests, Offline, Practice/Chill,
  CPUs, replays and online rooms never do. [packages/server/src/scores/RunTickets.ts](packages/server/src/scores/RunTickets.ts)
  signs `v1.<claims>.<HMAC-SHA256>` with `derivedKey('neonfall-run-ticket-v1')`, HKDF from `AUTH_SESSION_SECRET`, so
  every shard verifies it and it cannot pass as a session. Page-readable claims bind a keyed account digest, never the
  private owner ID, plus match options, times, a random `jti` and, for ordinary runs, the server-chosen seed the
  browser must play; Daily keeps its descriptor seed and needs an open challenge (409). Issuance is authenticated,
  origin-checked, per-IP read-limited and per-owner limited (30, one restored every 2s). A presented ticket must match
  owner/options/seed (`SCORE_TICKET_INVALID`), admits only retries of the same replay fingerprint (in memory per shard,
  at most 20,000 unexpired claims with the oldest forgotten first, not a cross-shard lock) and must arrive no sooner
  than `iat + 0.98 x played - 2s` and no later than `min(exp, iat + played + allowance)` (`SCORE_TICKET_TIMING`),
  allowing 10 minutes for Sprint/Ultra/Blitz and 20 otherwise for countdowns, pauses and retries. Keep saved-result
  reconciliation before the expiry check so lost acknowledgements resolve. **Rollout:**
  [packages/server/src/main.ts](packages/server/src/main.ts) keeps `required: false` so older browsers can upload, and
  ticketless uploads can still choose their seed. Flip it only in
  a later release after the ticket-aware browser is live; ticketless uploads then fail `SCORE_TICKET_REQUIRED`, which
  also blocks re-uploading another player's published seed and inputs, and the direct-API ingestion fixtures in
  [e2e/leaderboard.spec.ts](e2e/leaderboard.spec.ts) must obtain real tickets. No storage, index, TTL or protocol change.
  **Browser:** `GameRound` waits for the ticket behind the existing Starting game overlay before mounting `PlayField`:
  first the shard map and any sleeping shard's wake (bounded by their own deadlines, shown as **Waking the server…**,
  see Sleeping shards), then 5 seconds across shard failover (`RUN_TICKET_TIMEOUT_MS`), then plays its seed (never shown to the player). Failure shows **Leaderboard unavailable** with Retry, Play unranked and
  Back, which quits like Quit to menu. Never fall back to a silent seed. Retry reuses the same run; Play unranked marks it
  `startUnavailable`, so pause/results give "the leaderboard server could not be reached when this game started" and
  results report `noTicket`, never a guest status. That dialog passes `restoreFocus: false`, so the controller always
  starts on Retry. Reuse the pace/runTicket, RunTickets/Leaderboard/router/online, eligibility/overlay/net tests and
  the leaderboard/gamepad browser cases for the failure dialog, controller Retry-first focus and real uploads that
  assert the uploaded ticket and seed. A signed-in browser case that mocks a Daily catalog the backend cannot open
  must also fulfil the ticket endpoint. Human-speed bots, assisted play, collusion, input categories and copying
  Today's Daily replay remain possible; these checks raise the cost of fabricated scores, not prove humanity.
- A competitive board's `elapsedTicks` can stop before the match does. Store the verified terminal match tick as private
  `replayTicks` for multiplayer retry/fingerprint reconciliation; legacy rows retain the elapsed-time fallback. Keep this
  field out of public leaderboard entries alongside owner IDs and replay hashes. Preserve existing solo/co-op
  fingerprints, including missing versus explicit SRS equivalence, when extending replay hashing.
- Hosted results are saved by the server, not uploaded again by clients. Preserve frozen participants, owner,
  configuration, and original-recipient score status across disconnects, host changes, and subsequent rounds.
  Only an authenticated original host creates a score owner, using its verified gamer tag rather than
  a client-supplied nickname. Guest human teammates are allowed; guest-host rooms remain unranked even
  with account teammates. Shared-screen co-op needs only the browser owner's account.
  Freeze the host's public scoring-pilot ID with completed-round data; competitive results with no owned board
  must not invent a fallback. The owner alone receives private submission status. Upgrade all score verifiers
  before publishing clients that submit the expanded competitive payloads; no cloud reset or migration is needed.
  Public `started` configurations mask the authoritative seed with `seed: 0`; preserve this on reconnect/catch-up.
- **Private identity:** leaderboard/device `playerId` is a bearer credential, distinct from public `p1`/`p2` seat IDs.
  Do not expose it or private replay hashes in leaderboard rows, URLs, or logs. Keep `X-Device-Id`, request-specific
  `isMine`, `Cache-Control: private, no-store`, and `Vary` behavior. See
  [packages/server/src/scores/Leaderboard.ts](packages/server/src/scores/Leaderboard.ts) and
  [packages/server/src/http/router.ts](packages/server/src/http/router.ts).
- **Deleting your account:** a signed-in player's Settings > Data shows **Delete my account**
  ([DeleteAccountSettings.tsx](packages/web/src/app/screens/settings/DeleteAccountSettings.tsx)); guests never see it and
  Offline disables it. The Cancel-first confirmation names the gamer tag and says it is deleted too, anyone can then
  claim it, and the player is signed out. `deleteAccount` in
  [packages/web/src/net/leaderboard.ts](packages/web/src/net/leaderboard.ts) sends a bodiless `POST /account/delete`
  with only the session marker, failing over between shards on network errors (deleting twice is harmless); on success
  `accountStore.forgetDeleted` signs out locally and the section shows a focused confirmation. The router
  checks handover admission, origin, the shared per-IP `submissions` limiter, the session, then a per-owner
  `scoreDeletions` limiter (2 per 30 seconds); the owner comes only from the verified session, never the request.
  It answers 409 while `TournamentService.activeEntry` finds the account registered in a tournament that is open for
  registration, or playing in a running one (registrations are read from the store, so any shard can tell).
  `ScoreStore.deleteOwner` point-deletes the known slot IDs (`${leaderboardId}:${scoreSlotKey(...)}`) on all
  39 `ACTIVE_BOARDS` x 4 inputs x 2 geometries, eight at a time, with no query; `DailyScoreStore.deleteOwner` does the same for Today's
  and Yesterday's existing challenges (older days have expired), loading those six descriptors one at a time: six cold
  reads at once exceed the shared budget's four concurrent operations and failed deletion with 503. Then the tournament rating goes, then the
  profile is fenced and its calendar records removed (one additional shared-budget write admission), and,
  last, the gamer tag (`AccountDirectory.delete`), so a failed sweep can be retried with the same session; the response clears the
  session cookie. Missing rows are skipped; any other Cosmos error fails
  the request with 503. Replays live in those rows, so they go too. `daily:challenges` and `handover:*` are never
  targeted. Each store sweep is one write admission of the shared `ScoreStoreBudget`. `Leaderboard` invalidates every
  board and `DailyChallenges` its pages on this shard; other shards may serve their 10-second page cache, other
  shards honour the deleted account's sessions for up to 30 seconds, an upload or hosted round in flight can save
  afterwards, finished tournament brackets keep the tag text until their 30-day TTL, and downloaded replays cannot
  be recalled. Local records are untouched. Keep the router deletion cases, the Cosmos point-delete cases in
  `CosmosScoreStore.test.ts`/`CosmosDailyScoreStore.test.ts`, `CosmosAccountDirectory.test.ts`, the `deleting the
  account` cases in the web net tests, the cold-descriptor case in `DailyChallenges.test.ts` and the signed-in delete-and-reclaim case in [e2e/auth.spec.ts](e2e/auth.spec.ts).
- Cosmos ordering must match composite indexes, including the `c.leaderboardId ASC` prefix before score/time and
  creation ordering. Protect query changes with
  [packages/server/src/scores/store/CosmosScoreStore.test.ts](packages/server/src/scores/store/CosmosScoreStore.test.ts).
- **Cosmos timeouts and retries:** `createScoreContainer` sets `connectionPolicy.requestTimeout` to
  `COSMOS_ATTEMPT_MS` (5 seconds) instead of the SDK's 60, and every call passes a 5-second `abortSignal`
  through [packages/server/src/cosmosRetry.ts](packages/server/src/cosmosRetry.ts). `retryCosmos` repeats only
  calls that are safe to repeat (point reads, queries, container reads, point deletes that skip a 404,
  create-if-absent where a 409 means "already there", upserts) on transient failures (timeouts/aborts, network
  codes, 408/449/500/502/503/504), three attempts by default with jittered backoff of at most 1 second, logging `cosmosRetry`.
  ETag-conditioned replaces and best-row creates get one `cosmosAttempt`: a timed-out conditional write may have
  landed, and repeating it would meet its own 412 and report a false conflict; callers' existing ETag loops and
  saved-run reconciliation handle it. The SDK's own 429 throttle retries keep their defaults. Keep
  `cosmosRetry.test.ts`, the real-client `cosmosTimeout.test.ts` (a server that never answers) and the retry case
  in `CosmosScoreStore.test.ts`.
- Ordinary score stores enforce best-per-owner/input replacement, including Sprint's lower-time ordering, at the storage
  boundary. Cosmos uses create-if-absent or ETag-conditioned replacement with at most four attempts; process-local
  deduplication is not a cross-shard lock. Trim at most 20 overflow candidates with their queried ETags, ignoring only
  missing/changed rows so a newer improvement cannot be deleted. Real store failures remain retryable; logical
  store limits do not cap Cosmos request units or the SDK's internal retries. Public reads remain capped at 200.
  Leaderboard writes invalidate their board cache and obsolete reads by generation; old reads must neither publish
  nor remove newer in-flight reads. Reload ranks after writes, allowing accepted results with unknown rank when that
  read fails. Write invalidation preserves an established read cooldown; obsolete read errors must not install a
  cooldown over a newer generation. Preserve stale-while-refresh/backoff and same-replay lost-ack reconciliation. Test competing creates,
  replacements, trims and delayed reads in the existing Cosmos/Leaderboard tests; SDK mocks are not live Cosmos
  integration proof. Replay-hash uniqueness across owners or input slots is not a distributed transaction:
  simultaneous changed-label copies on separate shards can race, although the per-account slot bound still holds.
  Clients must keep attribution frozen across retries; same-service coalescing and sequential saved-run
  reconciliation are not an atomic cross-shard fingerprint lock.
- **Input-specific score cutover:** no legacy key fallback, migration or dual writes are provided. Before deploying
  this schema, separately authorize a clean leaderboard-score reset with target/count preview, stopped writers,
  a private recoverable backup and fresh exact confirmation. The existing reset script only allowlists ordinary
  boards; Daily score partitions need separately reviewed bounded targeting, not the ordinary 200-row assumption.
  Preserve `daily:challenges` descriptors/seeds, local records, accounts, settings and infrastructure. Upgrade all
  score-writing shards before publishing the browser. Daily storage can grow to four recordings per account and
  personal-rank reads can increase; neither this cap nor the unchanged store budgets is a spending cap.
  Verify exact slot bounds (eight ordinary, four Daily), different accounts/modes/scopes/dates, same-slot conflicts, distinct-slot writes,
  lower cross-input scores, Sprint ordering, matching retry ranks, and Daily own ranks beyond 200. Reuse core
  contract/store/service/router/view tests and the control-attribution/leaderboard/Daily browser cases for real
  same-account inputs, local/online slot sharing, filter-selected summaries, #1-only replay and zero viewing writes.
  The real Daily multi-input browser case can exhaust the unchanged shared read budget after results, replay
  return and multiple personal-rank reads. Retry only observed 503 standings reads through the existing Refresh
  control with bounded native-time backoff; retain exact rows/ranks and reject other response failures. The
  `both daily modes` case's #1 replay read can hit the same burst; it retries an observed 503 through the
  viewer's Retry control the same way. Never
  raise production budgets or weaken unavailable-state cases to make this burst pass.

## Development and Verification

### E2E Reliability Lessons

Use this checklist before changing a failing browser test; the detailed contracts and test locations follow below.

- **Start with the actual failure.** Inspect the newest matching error context and trace before rerunning, and
  compare their embedded source with the current file. The same test name can fail for different reasons.
  Separate an assertion mismatch, an assertion deadline, the overall test timeout, an HTTP rejection, and a
  runner/browser exception. A teardown pipe error does not establish the cause of an earlier failure.
- **Close live pages before their traced contexts.** The six-player reconnect, Cosmic/Architect rematch and
  presence-recovery cases in [e2e/online.spec.ts](e2e/online.spec.ts) create explicit contexts for their extra
  pages. `closeOnlineParticipants` closes those pages in a named step, then always attempts every owned context
  in a second step, retaining disposal errors. `browser.newPage().close()` instead closes its implicitly owned
  context directly; it does not provide that ordering. Cosmic Co-op and Architect team-recovery traces reached
  their final assertions before timing out in cleanup, so keep gameplay assertions and the test budget intact.
  Page-first cleanup passed the affected concurrent cases, but context disposal can still take seconds; the
  traces do not identify the underlying browser/trace-finalization stall, and the original P6 case had no ZIP.
- **Choose clocks by what the test proves.** Use manual worker checkpoints for exact simulation/render states,
  not a timed pause/countdown window. Keep native timing for touch velocity, controller repeats, audio, countdowns,
  reconnects and performance. Accelerating browser time neither advances server budgets nor preserves native
  touch timestamps. Keep the existing real-time exceptions and isolated native-audio stage.
- **Wait for the owning acknowledgement.** Page load is not coordinator registration; registration is not worker
  readiness; sending input is not its application; receiving a snapshot is not drawing it. Follow the existing
  bootstrap, input, simulation and render checkpoints in order, bound to the current session/revision. Assert HUD
  DOM separately. Capture a paused tick only after the worker-confirmed Paused UI, not immediately after Escape.
- **Keep visual proof independent.** After an exact frame is acknowledged and the simulation is held, assert
  actual pixels directly. A short poll can time out even when its browser callback returns true under load.
  Keep row, color, geometry, DPR, Hold/Next and pose checks; logs or render receipts cannot replace them.
  Retain the stress case's deliberate bad-pixel rejection and subsequent real repaint.
- **Finish input before waiting.** Keep a short button press's down/up in one `press` browser evaluation;
  use `button` for intentional holds. Batch short analog samples through neutral with `stickSequence` before focus
  assertions, and await submenu focus before the next confirm. Before one return tap after native scrolling,
  confirm release and completion using the flow's existing contract: Practice records require `observeNativeScroll`
  release-and-stability readiness even without `scrollend`; notices require the actual scroller's `scrollend` event.
  Do not add sleeps, second taps or production input workarounds for test races.
- **Account for shared resources.** Batch stable DOM statistics into one polled read per card while retaining
  exact values and duplicate checks. Respect backend admission budgets: a cold Daily catalog GET can require
  writes. Use bounded real-service readiness and the existing live-score timing exceptions, not increased
  production limits. More browser workers can increase contention; low-load reruns alone do not prove a fix.
- **Make failures explainable, not ignorable.** Attach bounded state/clock/input/render diagnostics before
  disposal, without secrets or private identities. An empty audio-note list or an unlocated JSON parse error
  needs evidence of its source; do not declare audio readiness, cache corruption or browser transport the cause
  from the symptom alone. Keep unresolved causes explicitly unresolved even when isolated reruns pass.
- **Prove the repair at its boundary.** Prefer a controlled reproduction, such as delaying the real coordinator
  import, then rerun that check immediately after the edit. Remove temporary instrumentation or account for its
  timing effects; inspect screenshots before another run clears them. Preserve meaningful assertions and release
  gates. Test controls must remain build-excluded, with compiled-browser checks proving URL flags cannot enable them.
- **Keep iteration and release separate.** Run affected tests while editing; do not repeatedly spend a full E2E
  run discovering one local defect. Report targeted passes as targeted, not a release receipt. Concurrent commits
  can capture unfinished probes: recheck the diff before declaring completion, preserve others' work and never
  commit experimental fixes or start deployment without authorization.

### Commands and Checks

Run commands from the repository root. Install workspaces with `npm ci`; browser tests need Chromium
(`npx playwright install chromium`). Scripts are defined in [package.json](package.json).
The runtime is Node 24 LTS. Change it in one release across root `engines` and `@types/node`, the esbuild
`target` in [packages/server/build.mjs](packages/server/build.mjs) and the shard image's `FROM node:<major>-slim` in
[packages/server/Dockerfile](packages/server/Dockerfile). Every deploy builds a fresh image, so the base image
changes with the next rollout (app-only deploys included) and never needs an infrastructure deploy.

- **Toolchain versions:** typechecking (`npm run typecheck`, the web `build` and `npm run fast`) runs the
  native TypeScript 7 compiler through the `typescript-native` alias (`npm:typescript@7`), always by its
  explicit `node_modules/typescript-native/bin/tsc` path, because both packages ship a `tsc` bin. The plain
  `typescript` package stays on 6.x: typescript-eslint (`<6.1`) and the AST scripts need its JavaScript API,
  which TypeScript 7 does not ship. TypeScript 7 removed `baseUrl`, so `paths` entries start with `./`.
  Vite 8's Rolldown keeps top-level property writes, so the contract generator wraps each ajv validator as
  `/*#__PURE__*/ Object.assign(function validateN(...) {...}, { evaluated })` and moves exports after their
  declarations; without it every validator lands in each worker. It throws if ajv's layout changes. Vitest 5
  takes Vite as a peer, hence the root `vite` devDependency; root scripts load `--import tsx`, hence the
  root `tsx`.

- **Reserve the user's `npm run fast` ports.** [scripts/local.mjs](scripts/local.mjs) defaults to web **4173**
  and backend **8787**; `LOCAL_WEB_PORT` and `LOCAL_SERVER_PORT` in the user's local configuration can override them.
  Agents must never bind either configured port for their own previews, development servers, watchers, tests, or
  temporary services, even when the ports are currently free. Do not launch `npm run fast` autonomously or change
  the user's configuration to work around a collision. Default `npm run dev`/`dev:server` also use backend 8787,
  so changing only the web port is insufficient. Choose separate unused web **and** backend ports and keep their
  shard map/auth origins consistent; preserve the existing isolated Playwright port allocation.
- **Own and clean up agent servers.** Before starting a server, inspect listeners and their owning process/launcher
  ancestry; an occupied port is not permission to reuse or terminate another session. Record every agent-owned
  server's ports and terminal/process IDs. Stop its complete process tree when finished, cancelled, or failed,
  and confirm its listeners are gone; closing a terminal alone may leave npm/Vite/Node children running on Windows.
  Retain a preview only when the user explicitly asks, and only on non-reserved ports. For stale-server cleanup,
  stop only positively identified agent-owned Neonfall processes, never every Node process or an unrelated worktree.

| Command                                                   | Purpose                                                          |
| --------------------------------------------------------- | ---------------------------------------------------------------- |
| `npm run dev`                                             | Start browser/server with shared optional local Google configuration. |
| `npm run fast`                                            | Typecheck/build and serve the same account-enabled local setup.   |
| `npm run dev:web` / `npm run dev:server`                  | Start only one side.                                             |
| `npm run dev -w @neonfall/web -- --port 5174 --strictPort` | Choose a web port explicitly; use another free port if occupied. |
| `npm run build`                                           | Typecheck and build the web only.                                |
| `npm run build -w @neonfall/server`                        | Build the production server bundle separately.                   |
| `npm run build:engine`                                    | Build and pack the `neonfall-engine` library in `packages/core/dist/`. |
| `npm run typecheck` / `npm run lint`                      | Check types across core/web/server/E2E, or lint the workspace.   |
| `npm run analyze:complexity`                             | Rank TypeScript functions/methods and class complexity totals. |
| `npm run contract:generate` / `contract:check`           | Regenerate, or verify committed, contract types/validators/bundled specs. |
| `npm run contract:release`                               | Prepare and commit a compatible protocol release before deploy verification. |
| `npm run contract:lint` / `contract:compat`              | Spectral-lint bundled specs; check pending changes against newest or the admitted minimum baseline. |
| `npm run contract:snapshot`                              | Capture `packages/contract/released/<protocol>/` at a protocol release (refuses to overwrite without `--force`). |
| `npm test` / `npm run e2e`                                | Run Vitest or Playwright.                                        |
| `npm run check`                                          | Daily feedback: typecheck, lint, unit tests, and browser smoke tests. |
| `npm run e2e:smoke`                                      | Startup, gameplay, online-rematch and four `@smoke-touch` native-touch checks. |
| `npm run e2e:prune`                                      | Delete all but the two newest browser runs under `test-results/`. |
| `npm run e2e:security`                                    | Compiled SPA with enforced headers in the locked SWA emulator.   |
| `npm run e2e:handover`                                    | Isolated room-transfer browser integration; four HTTP listeners share one Node process and memory store, not crash-isolation or Azure proof. |
| `npm run e2e:shards`                                      | Room placement and cross-shard play against three real backends. |
| `npm run e2e:canary`                                      | Production canary on shard 0: real network payload plus shard logs (see Production canary). |
| `npm run audit:security`                                 | Audit production and development dependencies.                   |
| `npm run audit:runtime`                                  | Audit npm production dependencies; deployment gate.              |
| `npm run bench:capacity`                                 | Bounded local room/transport and replay performance measurements. |
| `npm run bench:network`                                  | Dry-run-first, capped real network gameplay benchmark; remote load requires explicit authorization. |
| `npm run verify`                                          | Typecheck, lint, unit, ordinary browser, handover, and security gates; resumes an unfinished run. |
| `npm run verify -- --full`                                | Force a fresh full verification, discarding any resumable progress. |
| `npm run deploy:risky-fast`                               | User-only deploy: static, unit, smoke and security checks; skips ordinary browser and handover suites. |
| `npm run deploy:fast-fast-risky`                          | User-only deploy: static and unit checks only; skips every browser suite, including smoke and security. |
| `npm run deploy -- --cold`                                | Authorized recovery deploy: every shard's A app in place, accepting downtime and lost games. |
| `npm run deploy -- --cold --skip-e2e`                     | User-only cold deploy with fast-fast-risky checks: static and unit only, no browser suite. |

- Start with the touched behavior: `npm test -- packages/core/src/game/rules.test.ts`,
  `npm test -- packages/web/src/app/session/MatchSession.test.ts`, or `npm run e2e -- e2e/sessionLifecycle.spec.ts` are examples.
  Use `npm run check` for day-to-day feedback plus the affected behavior's targeted tests. Do not run the full browser
  suite after each edit, small follow-up, or documentation change. Broad integration changes and release readiness
  still require `npm run verify`; quick checks never create a release receipt and are not full verification.
  When deployment is authorized, prefer quick/targeted checks while editing, commit with permission, then let deployment
  run the full gate once on the final clean commit. Do not deliberately run it both before and after that commit.
- `npm run build:verified` needs an exact valid verification receipt; it is not a bypass for checks. See
  [scripts/verify.mjs](scripts/verify.mjs). `npm run format` rewrites the workspace; avoid unrelated formatting churn.
- **Resumable verification:** `npm run verify` resumes by default. A full run keeps a progress record
  (`verify-progress`) and, for the single-invocation browser plan, Playwright's failed-or-unrun record
  (`e2e-last-run`, via `PLAYWRIGHT_LAST_RUN_OUTPUT_FILE`), both in Git metadata beside the receipt. While that
  record shows unfinished browser work, `npm run verify` repeats typecheck, lint and unit tests, then
  resumes unfinished phases in order: ordinary E2E, `e2e:handover`, and `e2e:security`. Ordinary E2E uses
  `npm run e2e -- --resume`; handover and security run only when their own progress flags are incomplete.
  `resumeE2E` in [scripts/e2e.mjs](scripts/e2e.mjs) runs `PROJECT_PHASES` in dependency order, each with
  `--no-deps --last-failed --last-failed-file`: a plain `--last-failed` would re-run every dependency project in
  full. The record shrinks as tests pass; a failing phase stops later phases and keeps their tests; tests renamed
  or removed since the record are reported and dropped; a missing record falls back to the whole suite. A resume
  writes a receipt only when the recorded run's commit, clean tree, install, runtime and environment are all
  unchanged, so every test has passed once on that exact state; otherwise it passes without a receipt and
  `npm run verify -- --full` is needed. A fresh full run deletes both records first, so a stale failure list is
  never reused. Deploy's own verification never resumes; it reuses a matching receipt or runs the full gate.
  `--quick` and risky-fast runs neither read nor write progress. Sharded runs (`NEONFALL_E2E_SHARDS`) and filtered
  `npm run e2e` invocations write no record. Keep the resume cases in
  [scripts/release.test.mjs](scripts/release.test.mjs) and [scripts/e2e-runtime.test.mjs](scripts/e2e-runtime.test.mjs),
  including the check that `PROJECT_PHASES` names every configured Playwright project once.
- [scripts/complexity.mjs](scripts/complexity.mjs) uses the installed ESLint classic cyclomatic-complexity
  rule and TypeScript AST names/locations. It scans package source, excluding `.test.ts`/`.test.tsx`, declarations,
  and `__tests__`; `--top 20` changes the displayed ranking and `--json` emits all metrics. Class totals sum
  declared callable members, not nested callbacks or implicit initializer scopes. These are maintainability
  indicators, not runtime costs; method extraction may increase a class total while lowering its maximum.
  See [docs/complexity.md](docs/complexity.md) for metric definitions and a fixed before/after example.
  Keep refactors behavior-preserving: round effects stay with their keyed session, upload retries retain their
  frozen identity/payload and uncertain-shard affinity, and gesture/gamepad dispatch retains mutation/input order.
  Validate each touched behavior with its existing tests, then use the full gate for cross-layer refactors.
- Reuse [e2e/harness.ts](e2e/harness.ts) and [e2e/gamepadHarness.ts](e2e/gamepadHarness.ts). Preserve port/output-directory
  isolation, blocked service workers, serialized shared-backend tests, and touch-project ordering in
  [playwright.config.ts](playwright.config.ts). Do not replace the test backend with an unrelated running dev server.
- **Browser artifacts stay bounded:** every run writes to `test-results/<run id>/`. `pruneE2ERuns` in
  [scripts/e2e-artifacts.mjs](scripts/e2e-artifacts.mjs) keeps the two newest run-ID folders and deletes the rest,
  skipping any touched in the last 15 minutes (another session's suite may still be writing) and any a Windows
  process still holds. It runs after every `npm run e2e` (so `verify` too) and at the start of every deploy mode,
  including receipt reuse; `npm run e2e:prune` runs it by hand. Non-run files such as `.last-run.json` stay.
  Tests write artifacts through `testInfo.outputPath`, never the repository root, so pruning covers them; the
  streak videos in [e2e/streakVideo.spec.ts](e2e/streakVideo.spec.ts) follow this. A full run's per-worker trace
  scratch (`.playwright-artifacts-*`) can reach a few GB until the workers exit; a full disk fails tests with
  `ENOSPC`, which is not a product failure. Keep `scripts/e2e-artifacts.test.mjs`.
- `npm run e2e:smoke` is two chained Playwright invocations: the desktop/online smoke files, then only the
  `@smoke-touch` cases from [e2e/touch.spec.ts](e2e/touch.spec.ts) in the `touch` project. The second run cannot be
  merged into the first, because a `--grep` there would also filter the untagged desktop files. The four tagged cases
  cover native menu taps, pause/resume, tap rotation, Hold-panel taps and flick hard drops at 320px (the Cosmic solo
  case), plus sideways drag, soft drop and two-finger hold. Keep the tag set small and offline; it only selects tests,
  so the full `touch` project still runs every case. `npm run check` and risky-fast deploys inherit this subset.
  A focused touch rerun can use `--project=touch --no-deps` after checking its desktop and native-audio dependencies; otherwise those
  dependency projects run in full despite file/grep filters. Keep dependency ordering in the full verification gate.
- With no filters, `npm run e2e` uses [scripts/e2e.mjs](scripts/e2e.mjs) to serve the **whole run from one
  web server and one backend** in a single Playwright invocation. That measured faster than multi-pair
  sharding on an 8-physical-core machine (1,849s versus 2,088s) and deliberately exercises a long-lived
  backend. Backend specs run in two lanes: `desktop-online` in parallel (`NEONFALL_E2E_ONLINE_WORKERS`,
  default 3) and `desktop-online-serial` at one worker, which depends on the parallel lane so the two never
  overlap. The `@serial` tag selects that lane and is required for cases observing genuinely global state -
  leaderboard ranks and store budgets, replay-hash duplicate protection, the public room list, spectator
  capacity, Daily descriptors and account identity - plus four-page online cases whose idle tabs otherwise
  miss the server's real five-second heartbeat. A shared long-lived backend accumulates rows across a run,
  so assertions must identify their own data rather than assume a single match: each fake Google subject claims
  the stable tag `gamerTagFor(subject)` from [e2e/authHarness.ts](e2e/authHarness.ts) (`signIn` returns it and
  fills the gamer tag dialog only the first time the backend sees that subject), and deterministic replays from
  different cases collide on duplicate protection.
  Raising worker counts past the measured ceiling produces false failures that move between runs; lower
  concurrency instead of loosening limits, timers or assertions. `touch` runs two gesture workers, matching
  what the previous two-shard scheduling already proved; one worker would serialize it into a regression.
  `NEONFALL_E2E_SHARDS=2-4` still selects isolated shard pairs, each with its own backend, web server,
  optimizer cache, result directory and browser workers.
  After every desktop lane passes, the `@native-audio` countdown and Cosmic cases run once in the single-worker
  `desktop-audio` project. Touch runs only after native audio succeeds; security
  acceptance remains a separate final gate. Project dependencies preserve this order.
  Fixed-port/run-ID
  overrides default to one invocation and cannot be combined with explicit parallel shards. Filtered commands pass
  through to one normal Playwright invocation without changing dependency behavior. Keep the exact test-list equivalence,
  failure propagation, and cache-cleanup tests in [scripts/e2e-runtime.test.mjs](scripts/e2e-runtime.test.mjs).
  Explicit shard counts come from `availableParallelism`, which reports logical processors; on a machine with fewer
  physical cores the default can oversubscribe it. Multi-page online cases then starve their idle tabs past the
  server's real five-second heartbeat expiry, so teammates are substituted by CPUs before the case reaches its
  own departure step and its shared well destabilizes. That is a scheduling limit, not a product or assertion
  defect: never extend the heartbeat, weaken substitution or relax the affected assertions to hide it. Lower
  `NEONFALL_E2E_SHARDS` for that machine and confirm the run from a fully passing shard set.
- [playwright.security.config.ts](playwright.security.config.ts) runs compiled-SPA acceptance separately after ordinary E2E,
  using the same isolated backend and a locked SWA emulator. It deliberately enables service workers for PWA/CSP coverage.
  Preserve strict production script policy, Google popup completion, audio, gamepad input, and actual canvas pixels.
  The production header artifact and local backend origins are generated by [scripts/web-security.mjs](scripts/web-security.mjs);
  do not treat unconfigured Vite preview as proof of deployed headers or add broad inline-script/eval exceptions.
- Use `restartLocalMatch` to wait for the old canvas to detach and the replacement to publish a piece and advance ticks.
  A same-seed restart can reuse `matchId`, so ID equality is not proof of session freshness. `dropPiece` rejects an already
  finished game; `finishMatch` handles completion between reads using the checked snapshot. Do not reintroduce a second
  asynchronous state read between the finish check and the drop, or use repeated equal positions as proof input was consumed.
- Watcher review statistics in [e2e/watcherReview.spec.ts](e2e/watcherReview.spec.ts) use one polled DOM read per
  player card. Preserve every label, exact value and duplicate check, all player/watcher perspectives, navigation,
  and the final real-canvas reveal. Per-statistic browser round trips can exhaust the unchanged overall timeout.
- **Deterministic rendering tests:** isolated Playwright Vite servers use mode `e2e`; only there can
  `testClock=manual` install [packages/web/src/app/testing/e2eDriver.ts](packages/web/src/app/testing/e2eDriver.ts).
  Await coordinator registration before requesting worker readiness: page `load` can precede completion of
  the main entry's dynamic coordinator import. Keep the delayed-import regression in
  [e2e/spawn.spec.ts](e2e/spawn.spec.ts), including its real startup, tick-one checkpoint and canvas checks.
  [packages/web/src/worker/e2eClock.ts](packages/web/src/worker/e2eClock.ts) supplies `MatchHost`'s existing clock
  interface without replacing its simulation, inputs or renderer. Configure before startup, advance at most 600
  ticks per request, and keep native pause/resume semantics. Wait for readiness, then ordered real input delivery,
  the requested simulation checkpoint, and a post-draw receipt for that exact session/snapshot revision. A render
  receipt does not replace actual pixel assertions or prove that a throttled React HUD has committed.
  Replacement/disposal rejects old work; retain bounded input history (64) and diagnostic events (128), with no
  account identities, tokens, seeds or full replay payloads. Spawn failures attach the timeline before disposal.
  Controls require an isolated run ID and loopback-only serving; normal dev and all builds hard-disable them.
  Building mode `e2e` is forbidden. The emitted-JavaScript guard in [packages/web/vite.config.ts](packages/web/vite.config.ts)
  rejects control identifiers in both main chunks and worker assets. Keep the configuration/guard tests in
  [scripts/e2e-runtime.test.mjs](scripts/e2e-runtime.test.mjs) and compiled CSP cases proving the query cannot expose
  the coordinator or stop normal gameplay. Do not add these commands to the server/socket protocol or score endpoints.
  Manual timing is for functional/render assertions, not touch velocity, countdown duration, audio, reconnects,
  background delivery or performance. Ordinary E2E without the query retains real worker time.
- E2E specs import `test` from [e2e/fixtures.ts](e2e/fixtures.ts). Ordinary tests install the context clock before
  navigation and automatically fast-forward each displayed local countdown by three seconds, then resume real-time
  progression. This covers solo, local multiplayer, Daily, restarts and resumes, including direct UI actions.
  It waits for the real countdown announcement, never bypasses worker readiness, and rejects stale announcements;
  worker/server simulation, inputs, authentication and retry assertions are unchanged. Browser timers and wall time
  advance with the test clock; tests that inspect those timings must opt out. Online rounds already start immediately.
  Use `test.use({ realCountdown: true })` for a suite or `{ tag: '@real-countdown' }` for a single test. Startup,
  countdown, audio, performance and session-lifecycle suites, and bot restart-during-countdown
  cases retain real time. Spawn tests retain native browser timing with the separate manual worker clock.
  The real score-ingestion suite and Daily account submission/replay case also retain
  real time for the shared backend's store budgets, as does the local-setup controller case that checks stick
  hysteresis across animation frames.
  The touch suite and touch score-attribution case retain real time too: Playwright's installed clock replaces
  `Event.timeStamp`, defeating CDP's controlled flick timing when event delivery slows. Do not install a clock in
  their setup. `Touch.open` rejects controlled timestamps with the fast-countdown fixture; native menu/results
  scrolling uses `{ browserTiming: true }`. Preserve native pointer timing and the existing gesture assertions.
  Keep the incompatible-clock rejection in the fast-start case in [e2e/countdown.spec.ts](e2e/countdown.spec.ts),
  alongside its startup, resume, restart and gameplay checks.
  Use `stickSequence` in [e2e/gamepadHarness.ts](e2e/gamepadHarness.ts) for that short analog sequence, including
  its final neutral sample before focus assertions. Separate browser calls and assertion waits can keep a menu
  direction held past the 350ms repeat delay. Await the submenu's focused control before the next confirm press;
  retain native frame sampling and the repeat/hysteresis cases in [packages/web/src/input/gamepad/GamepadInput.test.ts](packages/web/src/input/gamepad/GamepadInput.test.ts).
  Short `press` calls also batch button-down and button-up in one browser evaluation, sampling both states through
  the existing frame loop. Keep `button` for deliberate holds; do not disable repeats or change production timing.
  Within `press` and `stickSequence`, every non-final sample lasts one animation frame and only the final one two:
  the app's already-registered poll runs before the harness callback in that frame, so a tap reaches exactly one
  poll. Two frames per tap let one contended frame of 350ms or more register as a menu repeat (traces showed a
  400-760ms evaluation where 60ms is normal, stepping focus or a filter twice). Do not restore two-frame taps.
  The player-card regression in [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts) advances its installed browser clock by
  400ms after each input evaluation to model delayed protocol replies. A short press must still select exactly
  one next card and reset its scroll; keep this controlled-delay check separate from native-timing acceptance.
  Other tests must not weaken assertions or add artificial sleeps to accommodate fast setup.
  Additional contexts opened through `openApp`/`openOnlineRoomSetup` inherit the same policy; for raw contexts use
  `prepareFastCountdown(context)` before navigation. The older explicit `startSolo` fast option does not double-advance
  fixture-managed clocks. Keep the fast-start/resume/restart and real-time cases in [e2e/countdown.spec.ts](e2e/countdown.spec.ts).
  The low-cadence cases in [e2e/countdown.spec.ts](e2e/countdown.spec.ts) use real timers to deliver four animation
  callbacks per second while audio stays pending; check both startup and resume with a real canvas at 320px and desktop.
  Native document scrolling uses `Touch.open(page, { browserTiming: true })` so the browser assigns touch timestamps;
  retain the helper's controlled timestamps for gameplay velocity tests. Native scroll/return checks must confirm
  touch release and scroll completion before tapping Back: `touchEnd` alone does not mean inertial scrolling has
  finished, and a tap during coasting can stop the scroll without activating the button. The Chill records case uses
  `observeNativeScroll` in [e2e/harness.ts](e2e/harness.ts): require real scroll displacement, a native touch release,
  no cancellation, and an unchanged scroll position for 200ms across at least three animation frames. Scroll events,
  release, hidden pages and frame gaps above 100ms reset stability. Hold the drag until its movement is applied and
  settled, then release and confirm stability again before the single Back tap. Native `scrollend` is observed but
  never sufficient alone; Chromium has omitted it even after a real release and completed scroll. Keep the paired
  missing-event regression that suppresses `scrollend` under six-times CPU throttling only during the gesture/wait,
  rejects completion while the touch is held, and retains the >50px scroll, one Back tap, saved level and gameplay
  assertions. Dispose the observer's frame loop/listeners and the regression's suppression/throttling in `finally`.
  These Practice cases store Background animation off: at six-times throttling the drifting menu backdrop alone
  paints a frame every 100-117ms, past the observer's 100ms frame-gap reset, so the scroll could never settle.
  The notices case in [e2e/touch.spec.ts](e2e/touch.spec.ts) also waits for the actual scroller's movement to apply
  and settle before releasing the drag. Use bounded `observeNativeScroll` reads, then require both its native
  `scrollend` event and release-and-stability readiness before the single Back tap. An event alone is not proof
  that release and scrolling completed; settled movement alone does not satisfy this event-specific check.
  Dispose the observer and handle in `finally`; do not keep a page evaluation pending on a scroll-end Promise.
  Keep the single-tap assertion; do not substitute fixed sleeps. Test native menu taps before controlled
  gameplay drags: Chromium CDP can swallow the first following click even on a plain canvas with no application
  handlers. Do not compensate with a second tap or production input changes.
- Engine/game edits need nearby determinism, mode, co-op, outcome, and replay tests. Bot integration belongs with
  [packages/core/src/host/botMatch.test.ts](packages/core/src/host/botMatch.test.ts).
  Rotation assertions compare `absoluteCells` and ghost/locked cells, not raw origins: equivalent stable states can have
  different `x`/`y` origins. Cover clockwise, counter-clockwise, flips, collision kicks/refusals, and spawn-drop credit in
  [packages/core/src/engine/srs.test.ts](packages/core/src/engine/srs.test.ts) and
  [packages/core/src/engine/spawn.test.ts](packages/core/src/engine/spawn.test.ts), alongside reducer/bot/replay tests.
- Chill checks cover levels 1/5/20, real line clears crossing level boundaries, unchanged Marathon progression,
  normal outcomes, all factories, parameterized replay determinism and CPU inputs. Reuse mode/reducer/Match/replay,
  room/public-discovery/score tests and [packages/web/src/app/chill/chillStats.test.ts](packages/web/src/app/chill/chillStats.test.ts).
  Verify zero score recording, uploads, hosted writes or leaderboard reads for Chill, including signed-in starts.
  Reuse the Chill cases in gameplay/localStats/online/gamepad/touch E2E for pooled records, P1-as-CPU fallback,
  Team B ownership, spectators/bot-only exclusion, readiness and reconnect/rematch idempotence. Inspect real canvas
  pixels and 320px/390px/desktop screenshots, and preserve ordinary records and Reset local stats confirmation.
- Daily changes need fixed-EST boundary tests, canonical mode/terminal replay checks, ordinary ranking isolation,
  completed-solo verification, deadline and lost-ack tests, immutable multi-service descriptors, conditional-write
  conflicts, TTL/index query shapes, and own rank beyond 200. Use the daily core/store/service tests plus existing
  reducer/mode/Match/replay/router/leaderboard tests. Reuse [e2e/dailyChallenge.spec.ts](e2e/dailyChallenge.spec.ts)
  for real account/guest gameplay, shared deals, restart/rollover, Today/Yesterday, errors, record isolation and gamepad
  focus; it belongs in the serialized backend project. Server tests inject cutoff clocks and deferred writes; browser
  rollover fixtures replace only daily HTTP responses. Daily suite setup awaits the real backend catalog with a
  bounded readiness check: a cold catalog needs three descriptor writes (one per Daily mode) from the ordinary/Daily shared store budget, which earlier
  score cases can exhaust. Keep production limits, UI assertion timeouts and unavailable/error cases unchanged.
  The check waits up to 40 seconds: writes refill one per 5 seconds, and in a resumed run the fresh backend's
  tournament cases spend the bucket on profile awards right before Daily (15 seconds failed, all 503).
  Inspect real canvas screenshots at 320px/390px/desktop and
  the daily case in [e2e/touch.spec.ts](e2e/touch.spec.ts). Keep actual gameplay timing/inputs and authentication intact.
- Daily replay checks extend existing daily core/store/router/network tests for canonical round trips, payload privacy,
  compression/stream bounds, conditional score/recording pairing, lost-ack ID stability, leader changes and expiry during reads.
  Use fake-clock ReplayHost tests for all speeds, same-tick inputs, exact terminal boards/events, pause and stale callbacks;
  retain MatchHost/MatchClient/MatchSession/MatchPlayback regressions, especially normal countdowns and permanent viewer
  input blocking. Daily browser cases submit real account runs, replay their exact terminal cells/totals, and check zero extra
  uploads/history writes. Reuse `mockDailyWinnerReplay` for deterministic Today/Yesterday fixtures covering errors,
  touch, timeline seeking and controller input; it uses the real simulation. These fixtures must not replace the real
  signed-in submission-to-replay coverage for every daily mode.
  Inspect 320px/390px/desktop canvas pixels, long names and toolbar bounds, controller return focus,
  hidden/Offline playback, and native touch controls followed by running-canvas gesture/state equivalence. Gameplay-key
  tests must focus the canvas: Space on the focused Resume button correctly activates that button.
- Lifecycle/input edits need session/gamepad unit tests plus affected startup, countdown, rematch, and online E2E flows.
  Account edits also need [e2e/auth.spec.ts](e2e/auth.spec.ts) and compiled account-enabled local acceptance on isolated
  non-reserved ports (or the user's already-running `npm run fast` session with permission, without restarting it);
  use the isolated test-only Google responses in [e2e/server.ts](e2e/server.ts), never real keys
  or an auth-verification bypass in production code. Inspect real popup and Offline behavior.
  Automatic-session failure cases in [e2e/auth.spec.ts](e2e/auth.spec.ts) mock the exact backend session and
  sign-in URLs. Function route matchers intercept unrelated SPA modules and styles too; keep those loads
  outside these two mocks while retaining deferred-response, silent-restore and explicit sign-in assertions.
  The hosted account/guest co-op replay case must accept playback that finishes before inspection: require
  a positive tick and an enabled timeline, then use End without first requiring an advancing tick or enabled
  Pause button. Like the ordinary stored-leader case, it captures a browser-side clone of the public replay
  response and restores the wrapper in `finally`; a DevTools body read can be unavailable once the viewer
  consumes that stream. Repeat terminal inspection after completion, preserving exact cells, stats and pilots,
  credential-free download, zero client score uploads and unchanged guest storage. A later context-close
  error can be secondary to an earlier blocked replay action; inspect the pending call before changing cleanup.
  Score/network edits need connectivity, leaderboard, verification, and store tests, not only screen assertions.
  Settings controls change the gamepad focus order; update navigation assertions to follow the actual rows without
  bypassing controller input. The Settings list's return control is **Done**; an open section's is **Back**.
  Online controller setup must await the server-confirmed match-type selection and its enabled team controls before
  focusing the mode row. A completed Team War click is not its room acknowledgement; the late update can replace
  the focused control during the next D-pad press. Retain the Chill lobby controller case and its level/team/CPU checks.
- Audio changes need nearby audio/persistence unit tests and [e2e/audio.spec.ts](e2e/audio.spec.ts), plus affected
  online-overlay and gamepad cases. Cover fresh defaults separately from stored mute, volume, and genre choices.
  Countdown audio cases use the real audio clock and canvas at 320px and desktop with slow render callbacks;
  compare all three beeps and Go against the visible digits, and verify future cues stop when the count is cancelled.
  They use the isolated `desktop-audio` stage so their native deadlines do not compete with rendering shards.
  Cosmic warning/impact audio cases also use that stage with native worker/audio time and a real canvas:
  verify both laser and splash events, distinct rising/falling sweeps, one cue per delivered event, live
  sound-effects muting independent of music, and no new downloads. Retain AudioEngine and MatchPresentation
  coverage for volume, empty impacts, cleanup, owned/shared boards, snapshot-only catch-up and silent seeks.
  For a focused rerun after checking desktop prerequisites, use
  `npm run e2e -- e2e/audio.spec.ts --project=desktop-audio --no-deps`. Other audio cases stay in `desktop`.
  Attach bounded native context/state/clock, oscillator and visibility/focus observations for startup, resume and
  cancellation; do not replace the real AudioContext, the frequency/timing assertions, or the bounded production
  warmup with a fake clock or permissive fallback. Isolation does not guarantee OS audio availability.
  Wait for the worker-confirmed Paused UI before recording the cancellation baseline tick, so a queued final
  snapshot is not mistaken for resumed simulation. Keep the exact unchanged-tick assertion after cancellation.
  Credits/notices changes need [e2e/help.spec.ts](e2e/help.spec.ts), controller return focus, native touch scrolling,
  and the compiled offline reader case in [e2e/security.spec.ts](e2e/security.spec.ts). Check the cached `text/plain`
  payload against the source and the full rendered text, not just selected license headings. Reuse `expectMenuBack`
  for shared return placement and width, with its top-position option only for the notices reader.
- Public room changes need room/router/discovery/session tests and the public-room cases in
  [e2e/online.spec.ts](e2e/online.spec.ts) and [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts): cover name immutability,
  type filters, private exclusion, Join/Watch races, partial shards, terminal kick/rejoin denial, and small screens.
  The full-room admission race joins a separate human observer before starting a host-plus-CPUs round; retain
  its rejected playing-seat Join and running-room Watch/canvas checks. Start helpers must not add hidden observers.
  Use `hostRoom`'s optional creation visibility rather than introducing another host helper. Keep native kick-dialog
  focus restoration and explicit controller traversal through the Public/Private row.
- Lobby preset changes reuse Room/Connection/RemoteSession tests for fixed IDs, forged fields, sender/room isolation,
  exact cooldown/expiry boundaries, unchanged readiness, seat/socket replacement, stale revisions and cleanup.
  The **lobby feedback** cases in [e2e/online.spec.ts](e2e/online.spec.ts), [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts)
  and [e2e/touch.spec.ts](e2e/touch.spec.ts) cover mouse, keyboard, native taps, D-pad and analog-stick input separately.
  Retain every preset's navigation/44px checks, held Enter/Confirm rejection, single-send/cancel/focus assertions,
  spectators, real socket delivery, expiry/reconnect/rematch cleanup, a full Team War roster, real gameplay canvas,
  and 320px/390px/desktop/short-landscape screenshots. These cases use native time; a fast browser clock is not the
  server cooldown. In full-roster checks, measure and capture the chooser before sending the timed feedback burst;
  send the socket presets immediately before asserting all nine messages, without extending their expiry.
  Gamepad API simulation does not establish physical joystick compatibility.
- Layout/render edits should reuse [packages/web/src/render/**tests**/rendererContract.ts](packages/web/src/render/__tests__/rendererContract.ts)
  and inspect real canvas pixels/screenshots on desktop and narrow mobile viewports. `NullRenderer` and state hooks
  cannot prove visual correctness. Inspect existing Playwright artifacts before another run clears their output directory.
  Sample the current pose's visible cells: a vertical I can extend above `visibleTop` immediately after spawn rotation,
  and gravity can invalidate previously captured pixel coordinates.
  [e2e/spawn.spec.ts](e2e/spawn.spec.ts) inspects initial spawn at tick 1 and Hold at tick 2, after an exact post-draw
  acknowledgement. Real keyboard Hold commands must reach the worker before advancing. Keep all four block pixels,
  row 0/1 positions, pilot colors, hold/next identity, score/piece totals, DPR bounds and pose equality assertions;
  screenshot encoding must not advance the held simulation. Do not replace this with a timed pause/resume window.
  Close the explicitly owned spawn pages before their traced browser context, awaiting both in named cleanup
  steps and retaining diagnostic capture before disposal. Always attempt context cleanup even if page close fails.
  The configured test budget (`timeout` in [playwright.config.ts](playwright.config.ts)) includes this explicit
  teardown: a timeout after the final tick assertion is not a
  spawn or pixel failure. Inspect the close steps before changing checkpoints or timeouts; the trace alone does
  not identify which internal browser or trace-finalization operation stalled.
  `NEONFALL_E2E_SPAWN_STRESS=1` adds six-times browser CPU throttling through initial inspection and an intentional
  four-second main-thread stall after spawn; it also requires a deliberately erased sample pixel to fail before
  accepting a real repaint at initial and Hold checkpoints. The ordinary configured test budget is unchanged.
  Use it for focused checkpoint validation, not as an arbitrary wait or a default delay in every release run.
  Reuse `expectGameplayHeader` in [e2e/harness.ts](e2e/harness.ts) for per-well totals, name uniqueness, bounds,
  and the shared clock/Menu positions. Cover solo, co-op, Versus, War, Team War, focused opponents, long online
  names, ping/disconnect indicators, and rematches in the existing pilots/online cases at desktop, 320px/390px,
  and short landscape sizes. Touch coverage must tap the actual hold panels of both second-team pilots, with
  focus on and off, while preserving rotation/drop and native menu checks.
  Header checks batch clock/Menu/stat geometry into one DOM read and each name's count/visibility/bounds into
  one read, keeping exact values, duplicate detection, viewport fit and independent canvas pixels. Wait for
  resize/DOM acknowledgement within the existing assertion bound, not separate protocol round trips per field.
  Retain the deliberately shifted-clock/duplicated-name rejection and restored real-header case in pilots E2E;
  the online Chill record/rejoin/rematch case must keep its normal timeout and real input acknowledgements.
  Identify tests should locate the visible player names and verify their rendered glow on key press/release,
  not depend on obsolete footer classes. Shared-well movement checks must first move toward the well's center:
  a wide opening piece can already touch the outer wall, so an outward move need not change its position.
- Team War changes need factory/rules, garbage cancellation/lifting/overflow, deterministic replay, bot/host,
  room authority and human-only team-score ownership tests. Reuse the Team War cases in [e2e/bot.spec.ts](e2e/bot.spec.ts),
  [e2e/online.spec.ts](e2e/online.spec.ts), [e2e/gamepad.spec.ts](e2e/gamepad.spec.ts),
  [e2e/pilots.spec.ts](e2e/pilots.spec.ts), and [e2e/touch.spec.ts](e2e/touch.spec.ts).
  Cover reassignment without moving controls, the opposite team's remote seat, reconnect/rematch retention,
  public watching, four-CPU rooms, team results/review, and lone-human touch on the second well.
  Inspect desktop and 320px screenshots and actual pixels in both wells; account for the existing vignette
  when sampling shaded piece colors. Run the touch-only case with `--no-deps` only after its desktop checks.
- For documentation-only edits, validate links, commands, and claims; game builds/tests are unnecessary unless behavior changes.
- The repository agent [review opus](.github/agents/review-opus.agent.md) defaults to reviewing all local changes:
  staged, unstaged, and non-ignored untracked files. Explicit staged-only/path-restricted reviews remain supported.
  It checks regressions, performance, race conditions, and security, grounded in this guide and the selected
  implementation/tests. It also checks this guide for outdated content, even when unchanged or the code diff is
  empty. Flag confirmed stale claims with guide/source references and a recommended correction; distinguish
  documentation drift from a code regression against an intended invariant. Track verified, scanned-only, and
  unreviewed guide sections within the same time budget; a scan alone does not establish accuracy.
  Local reviews assess the combined working-tree result without duplicating superseded
  staged hunks; untracked additions must be read separately from `git diff HEAD`. Exclude the root review report.
  It runs on Claude Opus 5.5 by default or GPT-6 Astra when the caller requests it, permits no other
  substitute model or delegated review, and writes only the root
  review report without changing source or the index. If its report editor is unavailable, it returns the
  complete Markdown report instead, without shell writes or a false saved-file claim. Prefer 1-2 minute reviews with a 300-second (5-minute)
  instruction maximum including report writing; incomplete coverage must be explicit. VS Code agent instructions
  cannot enforce a hard wall-clock cutoff. Validate frontmatter/model routing, staged-only versus combined local
  behavior on partially staged files, unstaged-only/untracked-only inputs, and empty-scope/partial reporting.
  Also validate unchanged-guide findings, guide-only fixes, and evidence-based handling of ambiguous guide/code conflicts.
  Keep report scope and source-version labels accurate. Agent configuration edits do not require game test suites.
- [sb_review_and_fix](.github/skills/sb_review_and_fix/SKILL.md) coordinates that reviewer with the currently selected
  agent as the fixer. It asks the user once which reviewer model to use (GPT-6 Astra or Claude Opus 5.5) and uses
  that choice for every round, with no other routine user decisions or model switching. Initial review includes all selected local
  changes by default, even when nothing is staged; an explicit staged-only request restricts it to the index.
  The mandatory guide-freshness check also runs with an empty code diff; confirmed outdated guidance enters the
  same fix/challenge loop, with the guide included in snapshot guards and follow-up validation.
  Follow-ups cover remaining selected changes and identified repair hunks with necessary tests/guide updates;
  distinguish baseline local changes from workflow repairs and leave unrelated new work outside scope.
  Preserve HEAD and the index, guard selected content/path-set snapshots, use stable finding IDs, challenge unsupported claims
  with evidence, run focused local validation, and obtain reviewer verdicts before declaring fixes complete.
  A missing reviewer report-editing tool alone is not a blocker: the reviewer returns its complete report and
  the coordinator persists it verbatim with `apply_patch` after checking HEAD/index/content guards, then reads
  it back and rechecks guards. Preserve authorship, findings, verdicts and coverage; record persistence separately.
  Summaries/truncated output, stale snapshots, denied permissions and missing reviewer/model/evidence access
  remain blockers. This fallback neither consumes another review round nor authorizes shell writes or self-approval.
  Stop after at most three review invocations with honest partial/blocked coverage when needed. The review report
  retains repair/challenge evidence and remaining issues; fixes stay unstaged. Neither role may commit, push,
  deploy, publish, change cloud resources, or edit outside this repository. Validate both roles' matching follow-up
  contracts, exact chosen-model routing, unchanged-index guards, round limits, and skill links for customization edits.
  Check written and returned report delivery, retained follow-up ledgers, and rejection of incomplete or stale
  returned reports. Editing these instructions alone does not resume a stopped review or erase its historical blockers.
- **Main-thread stall attribution:** [packages/server/src/blocking.ts](packages/server/src/blocking.ts) times named
  synchronous sections with `measureBlocking(name, fn)` (only `performance.now()` pairs, no allocation beyond the
  section stack): room ticks (`roomTick`, with `simulate` and `botPlan` inside the core `HostedMatch` through its
  `MeasureSection` hook), snapshot broadcasts, round finish, socket messages, HTTP bodies and routes, replay
  encode/decode/hash, hosted pace checks, room deadlines, handover freeze, tournament ticks and the registry sweep.
  A section of `STALL_MS` (50ms) or more logs `mainThreadStall` with the outermost section and the slowest inner one
  (`inside`/`insideMs`); a lag probe logs `unattributedStall` for a late timer no section explains. At most 20 stall
  lines a minute are written; the rest count as `suppressedLogs`, and the minute's per-section totals/maxima go into
  `trafficSummary.blocking`. Wrap any new synchronous hot path in a named section, and treat a recurring stall as a
  bug to move off the event loop (as score verification and CPU planning were). Keep `blocking.test.ts`.
  `npm run bench:capacity -- --scenario mixed` runs a mixed shard (two Hard Versus rooms, Ace wide Co-op, Ace Team
  War, six-player War and CPU Tactics, with rematches and heartbeating simulated peers, optionally `--worker` score
  verification) and reports the same sections; since bot runners, its rooms include a simulated runner per room.
- Server performance reports are opt-in with `NEONFALL_PERF=1`, aggregate-only, and off by default. The collector in
  [packages/server/src/performance.ts](packages/server/src/performance.ts) retains 1,024 duration samples per metric,
  tracks cumulative counts/maxima, GC/CPU and a 20ms event-loop histogram, and disposes timers/observers on server close. Observer
  hooks must not change tick/clamp policy, serial verification, or store admission. No public identity or replay data
  belongs in reports. [docs/performance.md](docs/performance.md) documents the local workload matrix and limitations.
  Its benchmark uses real room/connection/sender code with simulated clients and unsent-byte buffers, not real network
  or browser capacity; retain SocketServer and browser acceptance tests. Never use local results to silently raise
  limits, add shard replicas, adopt workers, or enable cloud logging. Run performance/host tests after observer edits.
  Ordinary and Daily score services share one observed `ScoreStoreBudget` and one observed `VerificationQueue`;
  instrument the shared budget rather than adding independent wrappers or token allowances. Both canonical replay
  paths use `Match.step()` while retaining their own completion and daily-duration rules.
  Local CPU profiling must isolate the backend from client-side planners, use loopback-only inspector/test
  listeners and sanitized memory-store environments, and keep raw profiles outside Git. Capture steady-state
  V8 samples separately from process CPU/counter deltas, include an unprofiled control, and retain idle/native
  attribution limits. Do not subtract timer-interval totals to invent serialization time or count inclusive
  timer/broadcast stacks as exclusive work. The 2026-10-03 local 6/12/16-game profiles in the performance notes
  found snapshot construction at 4-6% of non-idle sampled main-thread time, with larger named transport/broadcast
  work and material unattributed/native and profiler overhead. They did not reproduce Azure's 16-game slowdown
  and establish neither a cloud capacity guarantee nor a snapshot-optimization speedup.
  The subsequent compact-transport A/B benchmark in the same notes used temporary old/new bundles and
  separate generators for four 16-game trials. Base64 cells plus shared UTF-8 buffers reduced observed
  backend CPU by 30.8% without V8 sampling and 24.3% with it, and application traffic by 53.8%.
  Both versions sustained 60Hz without clamping; latency did not consistently improve. These combined,
  single-pair local measurements neither isolate Buffer savings nor resolve the live Azure slowdown.
  Preserve raw artifacts outside Git and do not treat this benchmark as release/E2E verification.
  A subsequent shared-room-scheduler experiment retained compact transport on both sides but showed
  no repeatable CPU benefit: two unprofiled 16-game pairs used 16.1% and 4.7% more CPU, while the
  profiled pair used 3.5% less. Both schedulers held 60Hz without clamping and had similar snapshot gaps.
  The candidate was archived outside Git and removed; normal server matches still use per-room clocks.
  Do not reintroduce shared scheduling based only on timer counts or inclusive profiler stacks.
  These small local samples neither establish its exact regression cost nor prove it cannot help
  another workload; see the rejected experiment in the performance notes before proposing it again.
  A demand-driven snapshot experiment was also archived and removed: it built human-only snapshots
  for 20Hz broadcasts or fresh room reads, keeping 60Hz ticks/events, eager bots and immediate finish.
  Two unprofiled 16-game pairs used 1.4% and 3.7% more total CPU; the profiled pair used 4.3% less.
  Tick-callback work fell 5.1-8.7% and snapshot gaps were modestly lower, but no repeatable total-CPU
  benefit justified the extra lifetime/caching complexity. Normal hosts still construct snapshots
  eagerly at 60Hz. Preserve that distinction and the small-sample limitations in the performance notes;
  fewer snapshots or lower callback time alone are not a proven whole-server improvement.
  The compact-wire handover unit helper normalizes runtime byte arrays to base64 before comparing
  them with actual wire snapshots; retain every cell and all non-presence fields in that comparison.
- **Network benchmark:** [packages/server/src/benchmark/network.ts](packages/server/src/benchmark/network.ts),
  `npm run bench:network`, is an operator CLI separate from the in-process `bench:capacity` and production startup.
  Dry run performs no network/Azure IO. Execution needs `--run`; remote execution additionally needs an exact
  `--confirm-target` matching the selected shard A/B HTTPS origin. Keep 1-6 private two-guest-player Marathon
  Versus/War rooms, no powers/accounts/server CPU seats/score uploads, 10-900 seconds including setup, paced
  creation and at most 100 rounds per room. Client-side Hard planners use only decoded public snapshots at
  network delivery cadence. Refuse existing rooms, incompatible/unready ownership and tournaments within the
  whole run plus 20 minutes; monitor health, inventory and tournament changes. Stop, never retry/fail over,
  on rejection, disconnect, backpressure or stalled delivery/simulation. Leave/close all owned peers on exit;
  report unconfirmed cleanup after uncertain creation or failed health instead of deleting other rooms.
  Its CLI may print JSON and test-room codes for a spectator, but never tokens, account/device IDs, seeds or
  raw payloads. Application bytes and snapshot timing are not TLS bytes or input acknowledgements. Generator
  CPU is separate from optional `--azure-plan` read-only Azure Monitor CPU/memory percentages of the target's own
  container app (the flag keeps its name; it must be the `neonfall-s<shard>-<slot>` app behind `--target`),
  minute buckets, possible ingestion delay, absent values unknown (also while scaled to zero). Never enable telemetry/restart apps or
  raise limits/quotas for this tool. Keep real local router/socket/gameplay/rematch/failure tests and offline
  metric/parser tests beside it; SDK/local checks do not certify cloud capacity. See [docs/performance.md](docs/performance.md)
  for usage, stop thresholds, cleanup limits and metric recovery without rerunning load. Remote tests, extra
  generators and any infrastructure changes require separate approval; the standby app is not isolated hardware.
  **Retained Azure worker pool:** [infra/loadtest.bicep](infra/loadtest.bicep) reads `loadTest` in
  [infra/deploy.json](infra/deploy.json); [scripts/loadtest.mjs](scripts/loadtest.mjs) is plan-only by default.
  `--provision-and-run` creates an isolated tagged group; `--resume-and-run <private-state.json>` reuses that
  exact group after checking its tags and archiving the earlier manifest. Never touch the production stack
  or grant workers production permissions. Four non-burstable Linux workers use distinct explicit outbound
  IPs, private authenticated coordination, checksum-verified artifacts and no public inbound ports.
  `Coordination` serializes creation and tracks owned inventory; measurement begins only after every worker
  is ready. Keep leases, global stop, stage-indexed result isolation, local twelve-game socket integration
  and resource/retention tests. The approved 12/16/20/24 ramp stops unhealthy, never searches unboundedly.
  Its first live run passed 12 and stopped with sustained slowdown at 16; see the performance notes for the
  reporting correction and limits. A new pool is a fresh tagged group: deallocate all VMs after each run and **never
  delete** its VMs/disks/IPs/storage without new permission. Disk/IP/storage
  charges continue while compute is deallocated. Private bootstrap configs, scoped storage credentials and
  results stay outside Git. New pools or further live runs need explicit resource/cost approval; an allowance
  is not a hard billing cap. The template/config additions alter a future release's infrastructure fingerprint.
- **Server logging:** every server line goes through `log` in [packages/server/src/log.ts](packages/server/src/log.ts):
  one JSON object per line (`ts`, `level`, `event`, then `shard`, `version`, `instance`, `generation`), info/debug to
  stdout and warn/error to stderr, at `NEONFALL_LOG_LEVEL` (default `info`). It is silent until `main.ts` calls
  `configureLog`, so unit tests stay quiet; assert lines with `captureLogs()` rather than spying on `console`.
  **Never log** private owner IDs, device `playerId`s, resume tokens, run tickets, cookies, session markers, IPs, request
  bodies, raw paths or query strings. `log.tag(ownerId)` is the only account reference: a 12-hex HMAC under
  `derivedKey('neonfall-log-tag-v1')` that links one account's attempts; public leaderboard names may accompany it.
  `errorFields` keeps name, code/status/substatus, `retryAfterMs`, a 300-character message and eight stack frames,
  redacts account owner IDs (Cosmos errors can quote document IDs, which embed them), and
  drops `SyntaxError` messages because JSON parse errors quote their input; Google token errors log only their status.
  Opt-in `NEONFALL_PERF` snapshots are `performanceSnapshot` lines and a missing country database is
  `countryDatabaseUnavailable`; only the benchmark CLIs write to the console directly.
  What is logged: `serverListening`, `processStopping` (SIGTERM/SIGINT; registered shutdown hooks such as the lease release run for at most 10 seconds, then the signal is re-raised and, since a container's PID 1 ignores it, the process exits 143/130) and
  `processCrashed` (an `uncaughtExceptionMonitor`, so crashes still exit); `httpRequest` from
  [http/accessLog.ts](packages/server/src/http/accessLog.ts) for every POST, 4xx/5xx, abort or request over one second,
  with a fixed route label (`unmatched` otherwise) and never for `/health` or OPTIONS; an `unmatched`/`invalid` line also
  carries fixed `host` (`customDomain`, `azureDefault` for `*.azurecontainerapps.io`, `ip`, `missing`, `invalid`) and
  `probe` (`root`, `dotfile`, `script`, `other`, `invalid`) labels, never the raw host or path, so scanner traffic that
  wakes a sleeping shard can be attributed (`hostLabel`/`probeLabel`); `httpHandlerFailed` for every
  former silent 503; room create/close with reason, socket rejections and floods; Cosmos write conflicts (debug) and
  contention/store failures; handover state transitions, management calls/rejections, peer-call failures, checkpoint
  writes, lease acquisition/expiry/loss, retries (`processLeaseRetry`) and the exit after loss; Cosmos retries
  (`cosmosRetry`); hosted retries; `scoreAccepted`; `scoreSubmissionFailure`; `scoreVerificationJobFailed` (a background
  verification that threw after its 202); and
  `scoreIntegrityRejection` from [scores/integrity.ts](packages/server/src/scores/integrity.ts) for tickets (missing,
  unreadable, mismatch, reclaimed, expired, timing), pace (`humanPaceViolation` window/limit/observed/player), piece rate,
  unverifiable replays and another owner's replay. Busy paths only count: [traffic.ts](packages/server/src/traffic.ts)
  drains per-route statuses, socket and room counters and store-busy counts into one `trafficSummary` a minute with
  `registry.load()` (rooms, playing rooms, in-game humans/spectators, CPUs by tier and `online`: connected people in
  any room or phase), handover state, memory, uptime and the always-on [shardMetrics.ts](packages/server/src/shardMetrics.ts)
  window: process `cpuPercent`, native event-loop delay p50/p99/max and room-clock counters (`ticks`, `roomSeconds`,
  `tickRate` = ticks per running room-second, target 60, intervals, slow intervals of 50ms or more, clamped intervals,
  discarded ms). Every room clock goes through `ShardMetrics.createClock`, which only increments counters (wrapping the
  `NEONFALL_PERF` clock when that is on) and never changes tick or clamp behavior.
  Dashboard events from [telemetry.ts](packages/server/src/telemetry.ts): `gameFinished` once per finished real-time
  round (`Room.finishRound`) or Tactics round (`onTacticsFinished`) with kind, match type, mode, room code, human/CPU/
  watching-spectator counts, `length` (ticks, or turns for Tactics), substitute help, ranked, tournament and `players`
  as sorted `log.tag` pseudonyms of the human participants' client ids (accounts and guest devices alike, never names)
  and `wire` (`RoundWire`, counts only): `fullSnapshots`, `deltas`, `snapshotBytes`, `maxSnapshotBytes`,
  `maxDeltaBytes`, `bytesOut` (every room broadcast during the round), `maxRecipients` and `restored`. `Room.broadcastBy`
  counts each frame once per recipient, compressed, and the counter restarts at every round start; a handover-restored
  round counts only from the restore (`restored: true`). The round's final full snapshot is broadcast after
  `finishRound` logs, so it is not included, and neither are per-member catch-up sends. Keep the per-recipient tally
  case in `startMatch.test.ts` and the Tactics whole-game case. Sockets cut off for falling 256 KiB behind
  (`createSocketSender`) count as `socket backpressure` in `trafficSummary`;
  `scoreSubmitted` for every well-formed account upload to `Leaderboard.submit` or Daily's `submit`, including the ones
  rejected without verification, with source, mode, scope, control type, player count, tag and outcome
  (`accepted`, the `SubmitRejection` reasons or `unavailable` when the store threw); it observes the returned promise
  without wrapping it, so coalesced retries keep their identity. `runTicketIssued` marks each ranked local or Daily start.
  `accountsSummary` logs the registered-account count (owner records in the `accounts` partition, one single-partition
  `COUNT`, through the shared store budget's read admission) hourly, only on shard 0's ready owner. Client-visible codes
  and behavior are unchanged by logging.
  Each shard's Container Apps environment sends its apps' stdout/stderr through Azure Monitor (`appLogsConfiguration`
  destination `azure-monitor`) and a `logs-to-workspace` diagnostic setting on the environment: the categories in
  `logAnalytics` (only `ContainerAppConsoleLogs` now; `ContainerAppSystemLogs` is allowed but off) go to one workspace
  `${name}-logs` in `location`, configured by `logAnalytics` in
  [infra/deploy.json](infra/deploy.json) and validated by `assertLogAnalytics`: retention 30-31 days (the included
  period) and `dailyQuotaGb` at most 5/31 (0.1 now), so a capped month stays inside the 5 GB free ingestion. That free
  allowance is per billing account, shared with any other workspace; past the cap, ingestion stops until the next
  UTC day. There is no HTTP access log category, and system logs stay off: probes and scaling events would spend the cap.
  The table is the resource-specific `ContainerAppConsoleLogs`: the line is in `Log`, the app in `ContainerAppName`,
  the stream in `Stream`, and `_ResourceId` names the environment, not the app. A shard logs nothing while scaled to
  zero. Query `ContainerAppConsoleLogs | extend j = parse_json(Log) | where j.event == 'scoreIntegrityRejection'`;
  follow a live app with `az containerapp logs show --follow` (the `containerapp` CLI extension) or the portal's Log stream.
  There is no Application Insights or SDK in the server. Adding categories or raising the cap can cost money.
  Reuse `log.test.ts`, `accessLog.test.ts` and the logging assertions in the router, Leaderboard and online tests,
  plus `telemetry.test.ts`, `shardMetrics.test.ts`, the Tactics whole-game case and the Cosmos account count case.
- **Operations dashboard as code:** an Azure Monitor Workbook (Backend, Players, Games and Logs tabs) defined entirely in
  [infra/dashboard/](infra/dashboard/): `dashboard.bicep` (one `Microsoft.Insights/workbooks` resource with a fixed
  `guid(resourceGroup().id, ...)` name over the existing `${name}-logs` workspace), `dashboard.workbook.json` (the KQL
  and metric items; `__RESOURCE_GROUP__` is substituted by Bicep for the `Apps` parameter's container-app resource query) and
  `dashboard.json` (display name, validated by `assertDashboard`). It lives in its own deployment stack `dashboard`
  (`--action-on-unmanage deleteResources`), so `main` never deletes it and removing it from the code does.
  `infrastructureFiles()` in `scripts/deploy.mjs` skips `infra/dashboard/`, so dashboard edits never change the main
  infrastructure fingerprint or force a full deploy; its settings stay out of `infra/deploy.json` for that reason.
  [scripts/dashboard.mjs](scripts/dashboard.mjs) rebuilds it: standalone as `npm run dashboard:deploy`, and as the last
  `dashboard` task of every `npm run deploy` mode, depending on every stop and check task so a failure reports without
  holding back a shard or the site. Repository JSON is the source of truth: portal edits are overwritten, so change the
  JSON. Every log query starts `ContainerAppConsoleLogs | extend ResultDescription = Log`, so the queries keep reading
  `ResultDescription`; they filter it with `has '<event>'`, then `parse_json(ResultDescription)` and
  `tostring(j.event) == '<event>'`; [scripts/dashboard.test.mjs](scripts/dashboard.test.mjs) requires every such event to
  be a string the server writes, so renaming an event fails the test, and every table reference to carry that alias. The
  Backend tab charts each container app's `CpuPercentage` and `MemoryPercentage` (of its own allocation), `Replicas`
  (0 while asleep) and `Requests`. Unique players count pseudonymous tags (a guest is
  one per device) from the three new events and tournament registrations; purely local unranked games never reach the
  server and are not counted. The Games tab's payload table divides each real-time game's `wire.snapshotBytes` by
  `maxRecipients` and its length, per match type, beside the delta share and largest frames; restored rounds are
  left out. The Logs tab lists raw lines newest first (200/1,000/5,000 rows) with multi-select Shard, Level and
  Event filters and a free-text search (`{LogSearch:escapejson}` inside a KQL double-quoted string). Shard and slot
  come from `ContainerAppName`, so non-JSON lines (crash output, platform messages) are kept, shown as
  level `stdout`/`stderr` from `Stream` and event `(plain)`; each filter's All maps to `'*'` (`selectAllValue`), so events first
  seen after the dropdown loaded still match. Never name KQL columns with reserved words such as `count`, `last`
  or `first`: the query then fails to parse. History is the workspace's 30 days; logging pauses for the rest of a UTC day past the cap.
  Lines from before the move to Container Apps stay in the old `AppServiceConsoleLogs` table until retention drops
  them; the dashboard does not read them.
  The first rebuild in Azure is a cloud change needing authorization like any deploy; local checks are
  `npx vitest run scripts/dashboard.test.mjs` and `az bicep build --file infra/dashboard/dashboard.bicep`.
- **Production canary:** `npm run e2e:canary` ([scripts/canary.mjs](scripts/canary.mjs)) checks the live stack end to
  end on shard 0 only, focused on network payload and the shard's own logs. Preflight reads the published
  `shards.json`, `/health` five times (median latency, ready owner, build, protocol range), `version.json` (against
  `NEONFALL_CANARY_EXPECT_VERSION` when set) and refuses within 20 minutes of a shard 0 tournament
  (`tournamentDeployBlock`). [e2e/canary.spec.ts](e2e/canary.spec.ts) under
  [playwright.canary.config.ts](playwright.canary.config.ts) (base URL `NEONFALL_CANARY_URL`, which the runner defaults to the configured `siteHost`; no
  web servers; output in the gitignored `.canary/latest/`, emptied each run) opens two guest contexts on
  `/?e2e=1&shard=0`, hosts a private Versus War room, joins by code and plays two rounds (the guest drops a few pieces,
  the host tops out), then both leave. It imports `@playwright/test` directly, never [e2e/fixtures.ts](e2e/fixtures.ts),
  so no fake clock is installed, and uses no host/join helper that installs one. Every room socket frame is decoded
  (`readServerFrame`/`readClientFrame`, deltas rebuilt with `SnapshotFollower`) to record per-type counts and
  compressed/inflated bytes, full versus delta sizes and share, snapshot gaps, server-measured pings, connect time,
  and the time from a sent `hardDrop` to the first snapshot showing that piece, on the same page and on the other.
  Console/page errors, failed requests, HTTP 400+, server `error` messages, undecodable or text frames, closes before
  leaving, a Disconnected icon or differing results are errors. Unless `--no-logs`, the runner then queries the
  `${name}-logs` workspace read-only through the signed-in `az` ([scripts/canaryLogs.mjs](scripts/canaryLogs.mjs)):
  it polls for up to 10 minutes until both `gameFinished` lines and a minute summary after the game arrive, then
  measures the active shard 0 process in the run window and in the previous hour (restarts, crashes, bad frames,
  backpressure, clamped/slow intervals, lowest tick rate, event-loop p99/max, CPU, memory, stalls, store busy, 5xx,
  warn/error lines) and compares each round's `wire.snapshotBytes` with the bytes both pages received. Missing `az`,
  a reached log cap or a shard without `wire` stats only makes those metrics unavailable.
  [scripts/canaryMetrics.mjs](scripts/canaryMetrics.mjs) owns `METRICS` and `CANARY_BUDGETS`: fail limits (any error,
  gap/ping/latency/payload ceilings, full-snapshot share 2-20%, no restart/bad frame/backpressure/clamping, tick rate
  at least 58, event-loop p99 at most 50ms, delta share at least 80%, server/browser bytes within 10%) and warn-only
  ones (stalls, CPU, store busy, 5xx, error lines). `NEONFALL_CANARY_BUDGETS` (JSON) overrides limits. Drift from the
  median of the last 10 passing runs (needing three) or from the previous hour only warns, and needs both a 1.5x
  ratio and the metric's absolute floor. Each run appends to the local `.canary/history.jsonl` (200 lines kept), so
  history is per machine and network. Every `npm run deploy` mode runs it last with the released commit expected; a
  failure only prints a warning, because the release is already live. Each run creates two real guest games on
  production, which the dashboard counts; nothing is ranked or written to Cosmos. Keep `canaryMetrics.test.mjs` and
  `canaryLogs.test.mjs` (recorded rows, no Azure); the spec itself only runs against a live site.
  `testIgnore` keeps it out of the ordinary Playwright projects.
- Automatic dependency-update PRs are intentionally disabled; upgrades require explicit review and testing.
  **CI:** the only GitHub Actions workflow, [.github/workflows/build.yml](.github/workflows/build.yml), compiles, unit-tests and
  packages on pushes to `main`, pull requests and `v*` tags: web bundle, server bundle, `neonfall-engine` library, API contract and
  server image artifacts, starting the packaged server and image once each and reading `/health`, and installing the packed engine
  in an empty project. It never deploys or provisions and must never hold cloud credentials or call `npm run deploy`; deployments
  stay a local, authorized step. Only a `v*` tag publishes, and it must equal `v` plus the root `package.json` version, checked
  before anything is published. It pushes the tested image to `ghcr.io/<owner>/<repo>-server` from the one job with
  `packages: write`, then creates the GitHub release from the one job with `contents: write`: web, server and contract zips, the
  engine tarball, `SHA256SUMS.txt` and notes (a prerelease when the version has a `-` suffix). Recordings ship only inside the web
  package, never as separate downloads, because some may not be redistributed on their own. The image omits the DB-IP country database. Actions are
  pinned to commit SHAs and jobs default to `contents: read`. It runs no browser suite and creates no verification receipt.
  Every deploy mode (ordinary, `--app-only`, `--cold`, risky-fast and
  fast-fast-risky, even when a receipt is reused) runs `npm run audit:runtime` right after the clean-tree check,
  before any Azure call. It uses `npm audit --omit=dev --audit-level=moderate`: moderate or worse production
  dependency advisories block release; development-only advisories do not. Registry/audit failures still block.
  This uses npm dependency classification, not analysis of code included in browser/service-worker bundles.
  Keep `npm run audit:security` as the full production/development audit for manual review; the restored Spectral
  CLI's development-only `braces` chain may still be reported there. Never suppress production findings or change
  the severity threshold to accommodate a tool advisory. `npm run verify` and `npm run check` do not audit.
  The pinned SWA CLI's unused `selfsigned` dependency is narrowly overridden to 5.5.0 to remove vulnerable
  `node-forge` (GHSA-86w9-cpqp-85rv). Version 5 changes that API, so do not generalize this override to consumers:
  the CLI uses `pem` for certificates and has no selfsigned imports. Keep the installed dependency/import checks
  in [scripts/release.test.mjs](scripts/release.test.mjs), the locked publisher checks and compiled-security E2E
  when changing this pin. Never bypass the audit or downgrade the CLI through `npm audit fix --force`.
- Reset-workflow changes need `npm test -- scripts/reset-scoreboard.test.mjs` on Windows. It parses the PowerShell
  constants without running the script, checks all mode/scope partitions and capacity, and tests guards with synthetic
  data. Keep all 39 active partitions in the explicit allowlist, retired Co-op/online/onlineVersus partitions excluded, and row limits bounded.
  These tests do not authorize a reset, shard interruption, or cloud permission changes.

## Operational Boundaries

- **Immediate-clear rules cutover:** ordinary and Daily uploads require their current rules version before
  receipt lookup, verification or writes; missing/old versions cannot be resimulated as current games.
  Replay fingerprints are rules-version scoped, while current-version retries, input independence and
  missing/explicit SRS equivalence remain. Ordinary public replay version 2 (plus per-board rules revisions), Daily rules/replay version 2
  and room admission within `MIN_NETWORK_PROTOCOL_VERSION`..`NETWORK_PROTOCOL_VERSION` reject incompatible clients/recordings without legacy playback.
  Upgrade every writer/verifier before publishing the browser. Daily descriptors and seeds remain immutable:
  activate the new rules on a fresh fixed-EST date (05:00 UTC), stopping old writers before they can create
  that day's descriptor. An existing old-rule descriptor blocks that cutover, not permission to overwrite
  it or generate a replacement seed. Incompatible retained dates/recordings are explicitly unavailable.
  Changing code does not delete Cosmos data. Any selected ordinary/Daily score-and-recording reset needs
  separate target/count preview, stopped writers, a private recoverable backup and fresh exact confirmation.
  Preserve `daily:challenges`, accounts, local records and infrastructure; the ordinary bounded reset script
  does not target Daily score partitions.

- Room state is memory-authoritative in the active process. The first character of the six-character room code
  selects its logical shard; see [packages/core/src/net/roomCode.ts](packages/core/src/net/roomCode.ts). Keep one
  active owner for each configured room-code partition; do not run concurrent active replicas that can accept
  the same rooms. Scale normal room capacity by adding logical shards, not replicas.
  **Planned handover** is an explicit, same-logical-shard transfer between a finite set of physical instance
  candidates (at most eight per shard), with one active owner per partition. The stable physical instance ID and
  disjoint room-code namespace survive deployments; every transfer is bound to the source/target deployment generations
  and one handoff ID. It moves a complete registry checkpoint, including room membership/resume state and both
  real-time and Tactics rounds; it is not automatic failover, concurrent replication, or OS-crash recovery.
  Gameplay input arriving during the pause (a frozen source, or a restored target before its return barrier ends)
  is dropped silently, not answered with an error, and the online client clears its error banner whenever it is
  re-admitted; the first live handover left "not a participant" on screen after play resumed (`Room.test.ts` freeze case).
  Retry a bound target's idempotent completion handshake with bounded jittered backoff before retiring the source,
  so one transient peer timeout cannot strand a restored target and frozen source; retain the controlled
  first-timeout coordinator regression. The deploy orchestrator also replays the exact bound release while that
  restored-target/frozen-source evidence remains, so the fix itself can roll through an older source build.
  Completed transfers are terminal: late aborts and failed callbacks for that same job must not freeze the
  active successor or change the retired source's drained status. Duplicate completion must not depend on
  contacting a source that deployment may already have deleted; check both roles after completion.
  The source drains every tracked HTTP work item (`PendingHandoverWork`) before reaching `drained`, so admitted
  handlers must always settle: `readJsonBody` returns `aborted` for a request destroyed before or during its body
  read (a body read after an awaited auth check never sees `end`/`error` otherwise). One run-ticket request the
  browser aborted at its 5-second limit once held shard 2's source in `handoff` indefinitely; keep `body.test.ts`.
  Backstops: body reads give up after `BODY_READ_TIMEOUT_MS` (60 seconds, destroying the request), the shard's
  `server.requestTimeout` is 60 seconds, and `PendingHandoverWork.drain` stops waiting after `HANDOVER_DRAIN_LIMIT_MS`
  (6 minutes: above the worst score verification, below the deploy's 10-minute handover wait) and logs
  `handoverDrainAbandoned`; abandoned work keeps running in the retired process.
  **Owner restart recovery:** [packages/server/src/handover/ProcessLease.ts](packages/server/src/handover/ProcessLease.ts)
  assigns each process a random internal ID and conditionally renews a separate, non-expiring metadata record for
  its physical instance. A lease lasts 45 seconds on the process's monotonic clock, measured from request start,
  and renews at most once per 10 seconds normally. The coordinator checks maintenance every 5 seconds and
  disposes that timer on shutdown. A renewal makes up to six attempts (`PROCESS_LEASE_ATTEMPTS`), each capped at
  5 seconds by the Cosmos store, with a 250ms pause, and never starts one that could not finish before the lease
  ends; each retry logs `processLeaseRetry`. A write whose reply was lost may still have landed, so a following
  conflict first reads the record back: if it still names this process, the lease adopts that ETag
  (`processLeaseWriteLanded`) with the deadline measured from the earliest unanswered attempt; otherwise the lease is
  lost. The same read-back covers a timed-out acquisition. This came from a live incident: the SDK's default
  60-second request timeout outlasted the then 30-second lease, and the fenced process stayed up forever reporting
  `warming`. A restarted process of the same instance/partition (any build: every boot draws
  a fresh `<version>.<random>` generation, since a transfer requires distinct source and target generations)
  may recover only an `active` owner after observing the same lease ETag for at least 46 monotonic seconds and
  winning its conditional replacement, which records its new generation. Any renewal changes the ETag and restarts that wait; competing restarts
  cannot both win. This avoids comparing clocks across machines, assumes progressing monotonic clocks and leaves
  one second of timing margin. Startup conditionally replaces the owner record too, invalidating pending old writes.
  Per-tick clock gates, socket input, room commands, presence/deadline callbacks and readiness check the local lease,
  so a stalled event loop cannot run expired work before the maintenance timer. Expiry or a conflicting renewal
  retires rooms and sockets without serializing a checkpoint; a late response cannot revive that process. Lease
  loss requires a fresh process restart, not resurrection of disposed rooms, so outside a completed handover
  (`drained`) or disposal the coordinator logs `processExitAfterLeaseLoss` and calls its `exit` option once;
  `main.ts` exits with code 1 a second later and Container Apps restarts the container, which then reclaims through
  the 46-second wait (or stays standby when the record names the sibling). `/health` stays up while fenced, so
  nothing else would restart it. **Release on shutdown:** SIGTERM (Container Apps scaling an idle app to zero,
  replacing a revision or stopping the app) runs `HandoverCoordinator.shutdown()` through `main.ts`'s shutdown hooks:
  it stops maintenance without the lease-loss exit, and `ProcessLease.release()` waits for any in-flight renewal,
  fences the process (`stop()`, so every runtime gate closes and rooms retire) and only then conditionally replaces its
  own record with `released: true`. The next process of that instance claims a released record at once instead of
  after 46 seconds, so a shard waking from zero answers in its cold-start time alone; the ETag still lets only one
  competing restart win, a malformed marker is refused, and an expired, lost or conflicting lease releases nothing (the
  next process then waits as before). A standby releases its lease too, so the next handover target need not wait. The
  marker keeps lease version 1, so an older build reading it only waits. Keep the `lease release on shutdown` cases in
  `HandoverCoordinator.test.ts`. Recovery starts with an empty registry:
  it restores new-work availability, not games lost in an unplanned restart. Never revive handover manifests as a
  crash snapshot. A record naming the other instance, missing or malformed leases and intermediate handover phases stay
  closed; older ownership records without a lease require explicit reconciliation, not implicit adoption.
  **Startup role comes from the ownership record**, never a per-deploy setting: no record lets only a
  `NEONFALL_HANDOVER_BOOTSTRAP_ACTIVE` instance create it; a record naming this instance reclaims as above; a record
  naming the sibling (or none, without bootstrap) starts in `standby`, ready to be a handover target.
  `NEONFALL_HANDOVER_RESET=<nonce>` is the cold-recovery override: it claims the partition whatever the record says,
  once per distinct nonce (stored in the record), and must only be set while the sibling is proven stopped.
  `NEONFALL_GENERATION` is optional and only for fixtures. Keep the sibling-standby, new-build reclaim and
  once-per-nonce cases in `HandoverCoordinator.test.ts` and the per-boot generation case in `protocol.test.ts`.
  Lease renewals add small periodic metadata writes in the existing Cosmos container, separate from score budgets;
  game checkpoint writes remain handover-only. No lease record expires through Cosmos TTL. Keep the exact expiry,
  renewal/competing-restart, late-write/disposal, clock-jump, promoted-target and missing-record cases, the
  `lease renewal retries` cases (stalled then successful attempt, landed write within and across renewals, another
  process's record, the six-attempt cap and the lease deadline) and the single exit on lease loss in
  `HandoverCoordinator.test.ts`, and real tick/input/Tactics-deadline fencing in `handover/integration.test.ts`.
  These controlled-clock and memory-store checks are not live Cosmos or OS-crash certification.
  The local `npm run e2e:handover` fixture binds four HTTP servers in one Node process and shares a
  `MemoryHandoverStore`; it checks live protocol/state transitions, not process or machine failure isolation.
  **Permanent A/B apps:** [infra/main.bicep](infra/main.bicep) declares two Azure Container Apps per shard in that
  shard's Container Apps environment `${name}-env-s<id>` (Consumption profile only, so the environment itself costs
  nothing), from `shardApps` in [infra/deploy.json](infra/deploy.json) (each app's `bootstrap` flag and `pairsWith`
  partner; exactly two mutually paired apps, one bootstrap, validated by `shardPairs`):
  A `${name}-s<id>-a` (`s<id>-a.neonfall…`, instance `a`, the only bootstrap instance) and B `${name}-s<id>-b`
  (`s<id>-b.neonfall…`, instance `b`), each with partition `s<id>`, the full room-code alphabet as namespace (so
  existing codes stay valid) and the sibling as its only peer. DNS is a CNAME to the app's environment FQDN plus an
  `asuid.<record>` TXT holding the environment's custom-domain verification id; each hostname gets a free managed
  certificate (`cert-s<id>-<slot>`, CNAME-validated) that the app's `Auto` custom domain binds in the same deployment
  (`Microsoft.App/containerApps@2025-07-01`), so there is no two-pass TLS dance. Both apps use one user-assigned
  identity `${name}-shard-identity` ([infra/registryAccess.bicep](infra/registryAccess.bicep) grants it AcrPull on the
  registry; Cosmos grants it Data Contributor; `AZURE_CLIENT_ID` points `DefaultAzureCredential` at it). At most one
  app runs; the other is stopped (`runningStatus` `Stopped`: no replica, and a request never wakes it). A running app
  has 0 or 1 replica (`maxReplicas` 1 is required, see the first bullet above), scales to zero after
  `shardContainer.cooldownSeconds` (120) without requests and is billed only while a replica exists. Single revision
  mode, external ingress to port 8080 (WebSockets work over it), 0.25 vCPU / 0.5 GiB (`shardContainer`, validated by
  `assertShardContainer`), a 30-second termination grace and `/health` startup/readiness/liveness probes. The
  `shardInstances` output must equal the pairs `shardPairs` in [scripts/handover.mjs](scripts/handover.mjs) derives
  from `infra/deploy.json`. Write boolean env values as literal `'true'`/`'false'`: ARM's `string(bool)` yields
  `True`, which `handoverEnvironmentFrom` rejects, crash-looping the app at startup. Bicep owns every environment
  variable and secret: the account settings arrive as the `@secure()` `accountSettings` object from the private auth
  file (`AUTH_SESSION_SECRET` and `GOOGLE_CLIENT_SECRET` as Container Apps secrets read through `secretRef`, never plain
  values or outputs; the Google client only on the sign-in shard, `authShard`; `AUTH_SERVER_URL` is each app's own
  origin), and each image comes from `shardImages`, where the deploy passes every existing app's running image so a
  template change never replaces it. Only `NEONFALL_HANDOVER_RESET` is set outside Bicep, by the cold path, which
  removes it again. Every Bicep-owned setting must remain parseable, with unchanged meaning, by the current server and
  the oldest image that may still run on either app. Never expand or otherwise change a setting grammar incompatibly
  in place. Add a suffixed key such as `_V2` for an incompatible shape;
  new code reads the new key with an intentional legacy fallback, while old code keeps reading the unchanged key.
  Retain that legacy key until no app can run an image that reads it, and pin both values and parsers in
  tests before applying Bicep. The six-slot `NEONFALL_TOURNAMENT_SLOTS` setting stays unchanged. The move from App
  Service was one authorized cold switch that skipped this rule: the stack deleted the old plan, apps and
  certificates, and the first container apps started cold.
  **Deploy:** `npm run deploy` (or `deploy:risky-fast`) reads every app's `runningStatus` and health before
  verification and plans each shard: exactly one ready owner means handover to the sibling; no settled owner
  (the first switch, or both stopped) means a cold in-place deploy of A; two owners, or a running app whose health
  is unreadable, stops the deploy. Reading health wakes a running app scaled to zero, and the probe waits (up to two
  minutes) while a waking owner still reports `warming`, so a live owner is never mistaken for an idle one. It bakes
  `VITE_AUTH_SERVER_URL` as the sign-in shard's target app, re-reads the plan after verification (any change aborts),
  runs Bicep only when the infrastructure fingerprint changed (the fingerprint includes a hash of the account settings,
  so a rotated secret redeploys Bicep), and rolls out every shard at once. After verification, `deployGraph` in
  [scripts/deployGraph.mjs](scripts/deployGraph.mjs) declares the steps and `runGraph` in
  [scripts/taskGraph.mjs](scripts/taskGraph.mjs) starts each as soon as its dependencies succeed: the server image
  builds first (`npm run build -w @neonfall/server`, the country database, then `az acr build` of
  [packages/server/Dockerfile](packages/server/Dockerfile) in the registry from `registry` in `infra/deploy.json`,
  validated by `assertRegistry`, tagged `<commit>-<UTC timestamp>` so every deploy is a new revision), because Bicep
  creates a missing app with it; the web build runs beside them; each shard needs only Bicep; the site publishes after
  every shard and the web build; old sources stop, and targets are checked, only after the live map and version
  checks. No shard depends on another: a failure starts nothing new, lets running handovers finish (aborting one
  mid-transfer is unsafe) and reports every failure. `-- --serial-shards` chains the rollouts to restore
  one-at-a-time. `az` calls run asynchronously, at most four at once, after one token refresh; log lines carry the
  app or step name. App lifecycle goes through ARM with `az rest` (no CLI extension): read the app, POST `start`/`stop`
  and wait for `runningStatus`, and PATCH the template. Every step first waits until no ARM operation is provisioning on
  the app (`waitForState`): a start reports `Running` while Azure is still provisioning it, and a PATCH then fails with
  `ContainerAppOperationInProgress` (409), which stopped the first retuning deploy. Both paths prepare an app through `deployFresh`: stop it (every
  replica gets SIGTERM and releases its lease), start it, then put the new image (and the cold nonce, or its absence)
  into one template update, a new revision; `updateContainer` waits until that revision is provisioned, ready and the
  only active one, so every later health answer comes from it. An unchanged template makes no revision, and the stop
  already ensured a fresh process. For an infrastructure-unchanged handover, the active source receives no template
  change, stop or handover request while the target is prepared. A target that is a healthy, non-accepting standby on
  the expected build comes first; only then re-confirm the source as ready owner and begin handover. Any earlier
  target failure blocks publication and source-stop tasks, leaving that source serving. A full infrastructure
  deployment keeps both apps' running images and settings, so it changes a running source only when its template
  itself changes (then a new revision restarts it and its games are lost). Handover: `deployFresh` the target
  (removing any old reset nonce), wait for a standby on this build and the ready source, then
  `beginAndWaitForHandover`, which resends the same signed begin after a transport failure until its 10-minute
  deadline (the target accepts a repeated begin for its bound job); a single unretried `fetch failed` once aborted
  shard 0's rollout before any transfer. The deploy's own health polling keeps both apps awake during the transfer.
  Cold: stop the sibling and confirm `Stopped`, `deployFresh` the target with a fresh reset nonce, wait for the ready
  owner, then remove the nonce (one more revision) and wait for a new generation. The site's map lists both apps per
  shard with the active one as `url` and `sleeps: true`, and its CSP every origin; it is published and checked before
  the old apps are stopped, so old tabs keep signing in through the drained app until then. Both s0 apps carry Google
  credentials and share one redirect URI, the site's static
  `https://<siteHost>/auth/google/callback.html`, so moving slots never needs a Google console change.
  The private auth file's `AUTH_SERVER_URL` may name `s0`, `s0-a` or `s0-b`; only its shard number is used, and
  each app gets its own origin. `npm run deploy -- --cold` forces the cold path for
  every shard, accepting downtime, to recover a stuck pair. A failed shard rollout starts nothing new and blocks the
  web publish; a target failure before handover leaves that source serving, while completed handovers are never rolled
  back. By then a
  rollout may already have stopped or restarted its target (and, for a cold shard, stopped the sibling), and the map/live
  checks and final target checks run after the site is published (the target checks also after old sources stop), so
  those can fail with the new site live. The next deploy re-plans from live state. Nothing is ever deleted by a switch;
  old images stay in the registry (each a few tens of MB of the shared registry's storage).
  Reuse `scripts/handover.test.mjs` (pairs versus Bicep, server-accepted settings, container size, registry, log
  categories, role/plan matrix, account settings in Bicep, map/CSP and `sleeps`), `scripts/taskGraph.test.mjs`
  (dependency start, stop-after-failure, cycles) and `scripts/release.test.mjs` (the deploy graph's order with the
  image first, `deployFresh`'s stop/start/update order, the container app configuration check, arguments). Compile
  `infra/main.bicep` locally.
  These checks are not a live deployment receipt. Health/readiness checks gate admission and rollout;
  they do not create a second gameplay authority. Never infer that implementation or local tests mean Azure is
  enabled or deployed; whether a Bicep update starts a stopped app is unverified, which the plan tolerates
  (`deployFresh` stops and starts explicitly, and a started standby with no request has no replica).
  The non-expiring ownership control record and bounded per-instance process leases contain no room state or
  private player credentials; checkpoint
  manifests/chunks expire no later than one hour from freeze. Do not describe this as a container-wide or 24-hour
  TTL. Checkpoint and resume credentials remain private: a `ready` resume-status result verifies the saved member
  and token; account-owned seats require the original session, and round recovery requires the exact match ID and
  resume generation. `restoring` is routing only. The subsequent socket admission checks the
  saved player/spectator role, so caller-supplied role never grants a seat. Do not put tokens in URLs, logs,
  public payloads, or diagnostics. Reuse the handover coordinator, protocol, store, router, RoomRegistry, and
  [e2e/handover.spec.ts](e2e/handover.spec.ts) tests when changing this lifecycle.
  The application picks the nearest mapped shard for new rooms. [infra/main.bicep](infra/main.bicep) takes a
  `shardLocations` object (shard id string to region) whose keys are the deployed shards. The configured map is
  the single shard 0 `canadacentral` (the `westeurope` shard 1 and `southeastasia` shard 2 were removed to cut
  cost; the multi-shard code paths, placement probing and the `e2e:shards` suite remain for adding shards back);
  repository configuration does not prove live Azure state. Room codes whose first character names a removed
  shard are no longer routable; their rooms ended with the shard.
  Every shard has its own Container Apps environment `${name}-env-s<id>` in its region, holding its two apps and their
  managed certificates. App size and idle cooldown come from `shardContainer` in [infra/deploy.json](infra/deploy.json)
  (`cpu`, `memory` and `cooldownSeconds`, the same for every shard, validated by `assertShardContainer`: 0.25-2 vCPU in
  quarter steps with twice that in GiB, as Consumption requires, and a 60-3600-second cooldown). The shard runs
  0.25 vCPU / 0.5 GiB with a 120-second cooldown. Its process measured 62-76 MB resident on App Service and 118-132 MB on
  Container Apps, about 1-2% of 0.5 vCPU idle or in a two-player canary; the smaller size relies on the canary's tick
  rate and event-loop budgets, not a load test, so watch them before hosting busy rooms. **Cost model:** a running app
  with a replica with `minReplicas` 0 is always billed at the active rate (the cheaper idle rate needs `minReplicas` 1 or
  more): US$0.000034 per vCPU-second and US$0.000004 per GiB-second in Canada Central, about US$0.038 per
  hour at this size, nothing at zero; the stopped standby and the environment cost nothing. Do not count on the
  subscription's monthly free grant: every container app in the subscription shares it.
  **Scanners wake it:** internet scanners that read certificate-transparency logs (every `sN-a`/`sN-b` hostname is
  listed on crt.sh) send a few junk requests an hour (the App Service saw about 290 404s a day). Each request starts a
  replica, about 16 seconds before it listens, which then stays for the cooldown. With 0.5 vCPU / 1 GiB and a
  300-second cooldown the shard was awake about a third of the time overnight with no players, which cost
  more than the always-on B1 plan it replaced; hence the smaller size and shorter cooldown. Nothing inside the server can
  stop a wake (Container Apps starts the replica before the request reaches it), and ingress IP deny lists cannot target
  rotating scanners. The `host`/`probe` labels on `unmatched` request lines show whether scanners use the custom
  domain (hiding hostnames behind a wildcard certificate would then help) or the `*.azurecontainerapps.io` default.
  Lease renewals (Cosmos writes every 10 seconds) now happen only
  while a replica runs, and a sleeping shard writes no logs. Changing the size or cooldown changes the app template
  (a new revision; a running owner's games are lost) and cost. Each shard is one Node process, so a bigger app adds
  CPU but never parallelism; add a shard for capacity rather than raising `maxReplicas`, which must stay 1. Nearby shards tie within 20ms/15%, so shards that
  measure equally near split new rooms at random; placement is not load-aware beyond a full shard refusing creation.
  Cosmos, the Static Web App and the sign-in host (shard 0) stay put; regional
  shards reach the one Cosmos account across regions. [infra/deploy.json](infra/deploy.json) is the single committed source for
  the deployment target (name, resource groups, `siteHost`, `location`, `shardLocations`, `shardApps`, `shardContainer`,
  `registry`): the Bicep defaults for `name`, `location`, `siteHost`, `dnsResourceGroup`, `shardLocations`, `shardContainer`,
  `registry` and `shardAppRoles` load it (the target `resourceGroup` is chosen by the caller).
  **Private overrides:** this repository is public, so anything identifying one operator's Azure estate (site host, subscription,
  operator object ID, shared registry and DNS groups) lives only in the gitignored `infra/deploy.local.json`
  (shape in [infra/deploy.local.example.json](infra/deploy.local.example.json)), and committed values are placeholders. `readDeployTarget` in
  [scripts/deployTarget.mjs](scripts/deployTarget.mjs) layers it over `deploy.json` one top-level key at a time, refuses unknown keys and
  private keys (`subscription`, `operatorPrincipal`) in the committed file, and is the only reader for the deploy, dashboard,
  canary, load-test and score-reset scripts; `NEONFALL_DEPLOY_LOCAL_FILE` names another file. `requireSiteHost` refuses
  the `example.com` placeholder before any Azure call. `siteHost` is `<label>.<zone>`: Bicep derives the site record and existing DNS
  zone from it, and `productionAccountSettings`, the canary and the load test derive their origins from it. Because Bicep's own
  `loadJsonContent` defaults cannot see the local file, the deploy passes every target setting as an explicit parameter; a new
  setting must be passed too, or an override silently has no effect. A configured `subscription` scopes every `az` call; the load
  test and score reset require it. Never commit real hostnames, subscription, tenant or principal IDs, resource names
  shared with other projects or personal emails, in code, tests, docs or commit messages; use `neonfall.example.com`. The one
  exception, at the owner's request, is the public demo link at the top of [README.md](README.md). Skills
  check the active Azure account by comparing it with the local file and printing only whether it matches, and mask GUIDs in
  deploy log excerpts; only the score reset's deletion confirmation shows the subscription. Keep `deployTarget.test.mjs`.
  [scripts/deploy.mjs](scripts/deploy.mjs) reads the merged target (`NEONFALL_*` env vars override it; `NEONFALL_SHARD_LOCATIONS`
  takes `id=region` pairs, and there is no separate shard list), passes the map, images and account settings through a
  temporary private ARM parameters file, and checks each app's region and single-replica configuration
  (`requireShardConfiguration`). The registry is an existing one, possibly shared with other
  projects, and not owned by this stack; only the AcrPull role assignment on it is, so removing it deletes the
  assignment, never the registry. **Expose infrastructure configuration there:** any new
  deployment setting, topology choice or relationship (regions, per-shard apps and their pairing, names, counts,
  flags) goes into `deploy.json` and is loaded by both Bicep and the deploy script, never hardcoded separately in
  `main.bicep` or `scripts/*.mjs`. Validate it in the script (as `shardPairs` does for `shardApps`) and cover the
  file's committed values in `scripts/handover.test.mjs` or `scripts/release.test.mjs`. Secrets stay in the private
  auth environment file, never in `deploy.json`. Infrastructure deploys as the resource-group deployment stack
  `main` (`az stack group create --action-on-unmanage deleteResources --deny-settings-mode none`): every resource is
  Bicep-owned, and anything the template stops declaring is **deleted**, including a removed shard's DNS records in
  the shared DNS group (never the zone itself, which is `existing`). Removing Cosmos or the Static Web App from the
  template would delete them and their data. The deploy refuses, before any Azure change, a shard map that omits the
  sign-in shard named by the production `AUTH_SERVER_URL`. Adding, moving or removing a regional shard is a billable
  infrastructure change needing explicit authorization and a full deployment (app-only deploys refuse the changed
  fingerprint); the complete map and exact-origin CSP are still published before the browser.
- Deployment, infrastructure/billing/access changes, and data resets require explicit user authorization.
  Follow [.github/skills/sb_deploy/SKILL.md](.github/skills/sb_deploy/SKILL.md) for deployment and clean build stamps.
  An authorized release includes the skill's scoped fix/validate/commit/push/retry loop until the full unit,
  ordinary E2E (including native audio and touch), compiled-security E2E and live deployment checks pass.
  Inspect failures and validate focused repairs before each clean candidate; never weaken tests, bypass receipts,
  force-push or commit unrelated work to satisfy a dirty-tree check. Stop for user pauses or genuine blockers.
  Editing the skill alone authorizes no Git or cloud operations. Keep per-attempt deploy logs outside the repository.
  Deployment requires the private production auth environment file and applies its allowlisted settings only
  after verification. Verify every shard before publishing the browser; keep release SPA output separate from
  local preview assets. Shard publishing is the image build (`az acr build`) and one template update per prepared app
  (see `deployFresh` above); there is no package upload, no lazy container swap and no separate restart.
  The shard health/version check is the
  readiness gate; it makes up to 300 attempts 2s apart, each health request allowed 30s (a request to an app at
  zero replicas waits for one to start), treating request errors during a revision switch as
  failed attempts, before failing with the observed state. The final live check likewise makes up to 60 attempts
  2s apart at the web entry page (30s each) and bundle (60s each), about 2 minutes when responses are prompt,
  because Static Web Apps can keep serving the previous build briefly after reporting success; a `-dirty` bundle
  still fails at once. Neither loop has an overall deadline, so slow or hanging requests extend these durations.
  Never print credentials or substitute the local Google client for the production client.
- **Risky-fast deploys** (`npm run deploy:risky-fast`, optionally `-- --app-only`) are a user-chosen escape hatch.
  They run typecheck, lint, all unit tests, the `e2e:smoke` subset (including four native-touch cases) and then
  `e2e:security` as separate stages, skipping the full ordinary browser suite (desktop, online, native audio,
  touch) and the handover browser suite, and print a warning
  before and after. The server and web bundles are still built as in any deploy. Agents must never select this path themselves,
  including to escape a slow or failing gate, a focused-retry blocker or a missing receipt; use it only when the user
  explicitly requests a risky-fast deploy for that release, and report the skipped suites. It creates, revokes and
  replaces no receipt; a matching full receipt is reused and its guards apply. Without one,
  `requireUnchanged` in [scripts/release.mjs](scripts/release.mjs) replaces the receipt check before every publish
  step and around the web build, pinning the clean commit, dependency install, runtime and environment and naming
  whichever changed. Anchor it to the state `verify()` returns, never to deploy's earlier `initial` snapshot:
  deploy sets `VITE_AUTH_SERVER_URL` in between, so that snapshot's environment fingerprint always differs and
  every risky-fast deploy fails. The returned state is taken where a receipt would be. `assertRelease` still
  compares the commit with `initial`.
  The clean-tree, Azure login, auth, infrastructure, shard-configuration and live `-dirty`/version checks are unchanged.
  Ordinary deploys keep `requireVerification` unconditionally, and `buildVerifiedWeb` still defaults to it.
  `npm run deploy --risky-fast` (no `--`) never reaches the script: npm consumes it as its own config and only sets
  `npm_config_risky_fast`, so `parseDeployArgs` refuses that form before any Azure call instead of guessing.
  Keep the argument, smoke-plan, receipt-preservation, guard and source-level cases in
  [scripts/release.test.mjs](scripts/release.test.mjs).
  **Fast-fast-risky** (`npm run deploy:fast-fast-risky`, which is `--risky-fast --no-e2e`) is the same user-only
  path with no browser suite at all: only typecheck, lint and unit tests run before publishing, so smoke
  (startup, gameplay, online rematch, native touch) and compiled-security/CSP regressions can reach players. Everything
  else, including the receipt-free guard and receipt reuse, matches risky-fast. `--no-e2e` without `--risky-fast`
  is refused. `npm run deploy -- --cold --skip-e2e` is the cold form of the same path (`parseDeployArgs` sets
  `riskyFast`, `noE2E` and `cold`); `--skip-e2e` without `--cold` is refused. The same agent rule applies: never select it without the user's explicit request for that release.
- Daily rollout requires the reviewed item-TTL setting and daily ranking composite index in
  [infra/main.bicep](infra/main.bicep) before enabling daily writes. This is a separately authorized infrastructure
  change, not an app-only deployment or a leaderboard reset. No ordinary partition wipe or cleanup script is needed.
  Upgrade all daily score verifiers before publishing the browser; preserve the active day's versioned rules.
- Preserve the existing Cosmos `enableAutomaticFailover: true` setting in [infra/main.bicep](infra/main.bicep).
  Check the infrastructure preview and live setting during full releases. The account remains single-region
  serverless; this flag alone does not add a secondary region or provide cross-region recovery.
- [scripts/publisher.mjs](scripts/publisher.mjs) pins the official SWA uploader build and platform hashes and rechecks its
  bytes immediately before execution. Keep the exact locked CLI check and allowlisted child environment; supply the
  deployment token only there, never in arguments. Cache recovery may download only the pinned, checksum-verified binary;
  failed pre-execution verification must not run or download a fallback. Run the uploader from a separate temporary working
  directory outside the release artifact, and await completion before cleanup on success or failure. Never replace this
  with unpinned `npx`, a moving uploader tag, or verbose secret logging.
- A release introducing a new replay preference must update every score verifier before publishing a browser that
  sends it. Online protocol checks prevent incompatible room joins, but do not protect HTTP score uploads to an old verifier.
- The committed [packages/web/public/shards.json](packages/web/public/shards.json) is for local development.
  Deployment replaces the built artifact's shard map, not the tracked source. Preserve this separation.
- Destructive leaderboard maintenance must follow
  [.github/skills/sb_reset_score_board/SKILL.md](.github/skills/sb_reset_score_board/SKILL.md), including its fresh target
  confirmation and recovery safeguards. Never treat a coding task as permission to erase scores or grant cloud access.
