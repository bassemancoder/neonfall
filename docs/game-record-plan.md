# Downloadable game record (open falling-block record format)

## Problem
Players want to download a finished game as a JSON file. The format should be an open standard that other
falling-block games could read/write, not just a dump of Neonfall internals. Neonfall should also be able to
open such a file and play it back in the existing replay viewer.

Today Neonfall only has engine-private recordings (`MatchReplay` = canonical `MatchConfig` + sparse per-tick
inputs; Tactics = config + turn log). They reproduce a game exactly but only inside our engine.

## Decisions (confirmed)
- **Download:** every finished game's results screen (solo, Practice/match code, Daily, local multiplayer,
  online rooms incl. tournaments, Tactics local/online). Not from replay viewers.
- **Snapshots:** pit snapshots only on special events and at an interval; no per-placement hash.
- **Inputs:** included, compactly encoded (every gameplay action with its tick; no menu/pause input).
- **Size:** keep the full sample shape, including redundant placement fields (x/y/rotation AND cells) for easy
  third-party reading. Only header + setup + inputs (+ results as a check) are needed for Neonfall playback
  (~150 KB / 60 min); full file ~0.7-0.9 MB / 60 min, few KB for Sprint. Plain minified JSON, no gzip.
- **Rotation rules:** every file carries the full kick table (JLSTZ, I, O none, plus Neonfall's 180° entries and
  stable-alignment flag) with `kickYUp: true`, so each file is self-describing; ~1.5 KB.
- **Identity:** no names at all. Seats only (human/CPU + CPU tier). No account/device IDs, room codes, tokens, match IDs.
- **Import:** "Play recording" in two places: the bottom of the Leaderboard screen (Online) and the Single Player
  submenu after Marathon by match code (works Offline and for guests). Opens the file in the existing
  `ReplayViewer` (Tactics files in `TacticsPlayback`); Back returns to whichever screen opened it.

## Format draft: "Falling Block Record" (`fbr`), file `neonfall-<mode>-<utc-date>.fbr.json`
Trademark-free, engine-neutral names; ids are stable English tokens, never localized text. Ticks are the time base.
All sections except `extensions` are generic; Neonfall-only data lives under `extensions.neonfall`.

```jsonc
{
  "$schema": "https://neonfall.example.com/schemas/fbr-1.json",
  "format": "fbr", "formatVersion": 1,
  "generator": { "name": "Neonfall", "build": "<stamp>", "rulesVersion": 1, "replayVersion": 1 },
  "exportedAt": "2026-10-07T10:32:00Z",
  "time": { "unit": "tick", "ticksPerSecond": 60 },        // turn-based games: "unit": "turn"
  "coordinates": { "origin": "top-left", "x": "right", "y": "down" },

  // 1. Pieces: every shape that can appear, in its own section
  "pieces": [
    { "id": "T", "cell": "T", "box": 3,
      "rotations": [[[1,0],[0,1],[1,1],[2,1]], [[1,0],[1,1],[2,1],[1,2]], ...4 states],
      "spawn": { "rotation": 0 } }
    // projected3d games add "cubes": 24 orientations of [x,y,z] cubes
  ],
  "cells": { ".": "empty", "I": "piece", ..., "G": "garbage", "D": "debris" },  // snapshot legend

  // 2. Pits
  "pits": [ { "id": "A", "width": 10, "height": 40, "visibleHeight": 20, "hiddenRowsAbove": 20,
              "seats": [0], "team": null } ],
  "seats": [ { "seat": 0, "pit": "A", "kind": "human", "settings": { "rotation": "srs", "softDropSpeed": 20 } },
             { "seat": 1, "pit": "B", "kind": "cpu", "cpuLevel": "hard" } ],

  // 3. Rules
  "rules": {
    "game": { "family": "realtime", "mode": "marathon", "matchType": "versusWar", "geometry": "planar",
              "goal": { "type": "none" | "lines" | "time" | "turns", "value": 40 }, "options": { "level": 5 } },
    "randomizer": { "type": "7-bag", "seed": 123456, "sharedSequence": true },
    "rotation": { "system": "srs", "kicks": { "JLSTZ": {...}, "I": {...} }, "stableAlignment": false },
    "hold": true, "preview": 5,
    "gravity": { "ticksPerRowByLevel": [...] }, "lockDelay": { "ticks": 30, "resetOnMove": false },
    "lineClear": { "delayTicks": 0, "collapse": "naive" }, "levels": { "linesPerLevel": 10, "start": 1 },
    "scoring": { "lines": [100,300,500,800], "tSpin": {...}, "backToBack": 1.5, "combo": 50, "softDrop": 1, "hardDrop": 2, "perfectClear": {...} },
    "garbage": { "table": {...}, "routing": "split-circular", "cancel": true } | null,
    "powers": [...] | null, "cosmic": {...} | null, "blueprints": [...] | null, "tactics": {...} | null,
    "topOut": ["blockOut", "lockOut"]
  },

  // 4. Placements + 5. special events: one chronological list
  "events": [
    { "t": 42, "type": "place", "seat": 0, "pit": "A", "piece": "T", "rotation": 2, "x": 3, "y": 37,
      "cells": [[3,37],[4,37],[5,37],[4,38]], "drop": "hard", "fromHold": false,
      "clear": { "rows": [38], "spin": "full", "b2b": true, "combo": 1, "perfect": false }, "points": 1200 },
    { "t": 50, "type": "hold", "seat": 0, "piece": "I" },
    { "t": 61, "type": "garbageSent", "seat": 0, "lines": 2, "to": ["B"] },
    { "t": 61, "type": "garbageLanded", "pit": "B", "lines": 2 },          // followed by a snapshot
    { "t": 900, "type": "cosmicWarning", "pit": "A", "kind": "laser", "cells": [[...]], "impactAt": 945 },
    { "t": 945, "type": "cosmicImpact", "pit": "A", "cells": [[...]] },
    { "t": ..., "type": "power", "seat": 1, "power": "quake", "targets": ["A"] },
    { "t": ..., "type": "blueprint", "pit": "A", "id": "tower", "result": "completed", "reward": 812 },
    { "t": ..., "type": "levelUp", "pit": "A", "level": 6 },
    { "t": ..., "type": "end", "pit": "A", "reason": "blockOut" }
    // Tactics: { "turn": 7, "type": "place" | "burn", "seat": 2, ..., "awards": [...], "pot": 4 }
  ],
  "snapshots": [
    { "t": 61, "pit": "B", "reason": "garbage", "top": 36,       // rows from y=top down to the floor
      "rows": ["..........", "GGGG.GGGGG", "GGGG.GGGGG", "TTTZZ.OOII"] }
    // reasons: "interval" (every 1800 ticks / 10 turns), "garbage", "cosmic", "power", "burn", "end"
  ],

  "results": { "winner": { "seat": 0 } | { "team": "A" } | null, "durationTicks": 18230,
               "pits": [ { "pit": "A", "rank": 1, "endReason": null, "score": 54000, "lines": 61, "level": 7, ... } ],
               "seats": [ { "seat": 0, "score": 54000, "lines": 61, "pieces": 160, "attack": 44 } ] },

  // Exact Neonfall input log (optional for other readers)
  "inputs": { "encoding": "fbr-actions-1",
              "codes": { "L": "moveLeft", "R": "moveRight", "D": "moveDown", "c": "rotateCw", "a": "rotateCcw",
                         "f": "rotateFlip", "t": "tilt", "s": "softDropStart", "S": "softDropStop", "H": "hardDrop", "h": "hold" },
              "seats": { "0": [[12, "LL"], [3, "cH"], ...] } },        // [ticks since previous frame, actions]
  "extensions": { "neonfall": { "matchMode": "versusWar", "powers": false, "chillLevel": null, ... } }
}
```

### Snapshot policy
- Snapshot a pit after every board change that is not an ordinary placement + line clear: garbage landing
  (standard and on-top), cosmic impact, power effects that alter cells (Purge, Dump, Drift, Quake, Cargo), Tactics
  burns and danger-line wipes.
- Plus an interval keyframe per pit (every 1,800 ticks = 30 s; Tactics every 10 turns) and a final snapshot.
- Rows trimmed to the highest occupied row (`top`), one string per row, so ordinary snapshots stay small.
- Result: a third-party reader can rebuild every pit from `place` events (+ naive line collapse) and these snapshots
  without our RNG, kicks or garbage holes. Estimated 60-min Marathon file: a few hundred KB minified.

### Things you didn't list that the standard needs (included above)
Format name/version + JSON Schema; generator build and rules/replay versions (playback refuses mismatches);
time base and coordinate system; hidden rows above the visible pit; cell legend; randomizer + seed; rotation
system/kick tables and stable alignment; hold/preview; gravity/lock/clear timing; scoring table; garbage routing;
seat-to-pit/team mapping (shared wells, Team War); per-seat replay-relevant settings; results/outcome per pit
and seat; projected-3D cube orientations; Tactics turn-based variant; `extensions` namespace so other games can
add data without breaking readers; no pauses (only active ticks).

## Implementation approach
1. **Spec + schema:** `docs/game-record.md` (human spec, versioning rules, examples) and JSON Schema 2020-12 in
   the contract package (`spec/schemas/record/`), generated validator, published as `public/schemas/fbr-1.json`.
2. **Core builder** (`packages/core/src/game/record/`): `buildGameRecord(replay, options)` re-simulates a
   `MatchReplay` headlessly (yielding), collects `GameEvent`s per tick into placements/special events, derives
   piece/rotation/x/y for each lock, emits snapshots per policy, results from the terminal snapshot, encodes inputs,
   strips identities. `buildTacticsRecord(config, turns)` via `tacticsHistory`. `readGameRecord(json)` validates,
   rebuilds a canonical `MatchConfig` through `MatchFactory` (never trusting arbitrary config), decodes inputs.
   May add internal-only lock metadata if deriving orientation from cells proves ambiguous (no wire change).
3. **Recordings for every finished game (web):** ensure a bounded `MatchReplayRecorder` runs for every local game
   (local multiplayer, CPUs, Chill, Daily) independently of score eligibility, kept in memory until leaving results.
   Over-limit runs (216k ticks / 120k frames) disable Download with a reason, like local Replay.
4. **Online rounds (server, protocol 33, N-1):** `RoomRound` records every real-time round (bounded; seed revealed
   only after the round, like Tactics). New client message `recordingRequest { matchId }` answered to that member only
   during results with `recording { matchId, replay }` (size-bounded, rate-limited, never broadcast). Tactics already
   sends `tacticsState.replay` at results. Verify CPU/substitute inputs are captured so playback is exact.
   Tournament games included (fresh seed per game, so revealing a finished game's seed is harmless).
5. **Download UI:** a **Download** action in `MatchOverOverlay` and the Tactics results card; builds the file in the
   worker, triggers a Blob download; disabled with a reason when no recording exists. EN/FR/JA/RU strings, 44px,
   controller/touch/keyboard reachable without changing initial focus (results still open on statistics).
6. **Play recording (import):** button at the bottom of the Leaderboard screen above Back; hidden `<input type=file>`
   (size cap ~8 MB), validate schema + generator/rules version, then open `ReplayViewer` (new `fileReplay` screen,
   local-worker purpose, read-only, zero uploads/writes) or `TacticsPlayback`. Clear errors for foreign files without
   Neonfall inputs, newer format, or rule-version mismatch. Back returns to Leaderboard with focus on the button.
7. **Guide + privacy:** update AGENTS.md (format, invariants, tests) and Privacy & data text (downloads contain no
   names/ids; leave the device only if the player shares them).
8. **Tests:** core round trip (export → import → `playMatchReplay` fingerprint equal) for every mode/match type and
   both geometries; snapshot policy; privacy (no names/ids/room codes); schema validation incl. strict mode;
   server recording request authority/bounds/phase; web overlay/import unit tests; E2E Playwright download events
   for solo, local multiplayer, online, Tactics, and Play recording to exact final scores, plus controller/touch and
   320px/desktop layout.

## Engine changes (additive, descriptive only)
No rule, RNG, timing or replay change. Rules/replay versions and determinism are untouched. The only engine edits
add facts to events that the exporter cannot reliably reconstruct:
- `lock` event: add `piece`, `rotation`, `x`, `y` (+ `projectedOrientation`). Cells alone are ambiguous
  (e.g. I rotation 0 vs 2 give the same cells at different anchors) and rotation can change in the lock tick.
- `garbage` event: add `holeColumn` and `kind` (`standard`/`onTop`).
- `Match` routing: emit who sent garbage to which pits (sender, per-target lines), currently only stats deltas.
These events go to online clients, so update `spec/schemas/engine/match.yaml` (optional/additive outbound fields;
old clients strip them) and regenerate the contract. Everything else (points per placement, drop type, hold,
cosmic, blueprints, level-ups, end) is derived from existing events, stat deltas and per-tick snapshots in the exporter.

## Offline guarantee
- Local games (solo, Practice/match code, local multiplayer, local Tactics) record and download fully Offline,
  for guests and signed-in players alike; recording never depends on account, Online permission or eligibility.
- Export runs in the browser/worker, downloads via Blob + `<a download>`; `$schema` is an identifier, never fetched;
  generator build comes from `__APP_VERSION__`.
- The export (and import) code ships in the service-worker precache, so an installed app works with no network.
- Only online rounds need the server (their inputs never reach the browser); Download is disabled with a reason
  if that recording cannot be fetched.
- Test: compiled offline PWA case in `e2e/security.spec.ts` plays a local game with the network cut, downloads,
  validates the file and asserts zero network requests.

## Backend impact and mitigations
- No server re-simulation or file building; browser does all export work in its worker.
- Rounds that can rank, and tournament finals, already record; the new cost is the other rounds.
- Retain the recording only during results (cleared on return to lobby / next round / dispose).
- Store frames packed (typed arrays: tick, seat, action bitmask ~8 B/frame) instead of objects (~100-150 B):
  worst case ~1 MB/room at MAX_REPLAY_FRAMES (120k) instead of ~15 MB; typical round ~150 KB.
- `recordingRequest` only on demand, once per member per round, encoded once and cached per round, never broadcast,
  rate-limited; over-cap rounds report unavailable.
- Handover checkpoints grow by the packed recording (deploy-time Cosmos chunk writes only, 1h expiry).
- Add a benchmark/perf case for recording memory and request encoding in bench:capacity.

## Open notes / risks
- Re-simulating a 60-minute game with `advance()` (events + snapshots) in the worker may take seconds on phones;
  show progress, yield, and cancel on leave.
- Rules-version bumps make older files non-playable (still readable as data); spec states this.
- Online recording for every round adds bounded server memory per room and one larger message per request.
- Other games adopting the format is aspirational; the spec + schema are what make it possible.
