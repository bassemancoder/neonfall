# neonfall-engine

The rules, simulation and CPU players of [Neonfall](https://github.com/bassemancoder/neonfall), a falling-block game, as a
standalone library. It has no dependencies and never touches the DOM, so it runs in Node, browsers and workers.

- **Deterministic:** a seed plus the inputs of each tick always gives the same game, so replays are just inputs.
- **Complete rules:** SRS rotation, T-spins, combos, garbage, powers, seven game modes, and solo, co-op, versus, war and
  2v2 matches for up to six players.
- **CPU players:** four difficulty levels, and an interface for writing your own.

## Install

Each [release](https://github.com/bassemancoder/neonfall/releases) has a `neonfall-engine-<version>.tgz`. It is not on npm;
install it from its URL, with the version you want:

```sh
npm install https://github.com/bassemancoder/neonfall/releases/download/v<version>/neonfall-engine-<version>.tgz
```

The package contains ES modules only, with type definitions. It is tested on Node 24.

## Let two CPU players fight

Nothing waits for real time: call `advance` as fast as you like. One tick is 1/60 of a second of game time.

```ts
import { BotDirector, createMatch, versusMatchConfig } from 'neonfall-engine';

const config = versusMatchConfig({
  gameMode: 'marathon',
  seed: 42,
  playerCount: 2,
  war: true,
  bots: [{ difficulty: 'normal' }, { difficulty: 'hard' }],
});
const match = createMatch(config);
const bots = new BotDirector(config);

let snapshot = match.snapshot();
while (!snapshot.finished && snapshot.tick < 60 * 60) {
  for (const { playerId, actions } of bots.observe(snapshot)) match.enqueue(playerId, actions);
  snapshot = match.advance().snapshot;
}

for (const board of snapshot.boards) {
  console.log(`${board.boardId}: ${board.stats.lines} lines, ${board.stats.score} points`);
}
```

## Play, record and replay

`enqueue` takes the same actions for people and CPU players. A snapshot holds everything needed to draw a frame: `cells`
is the well row by row, and each pilot has its falling piece, `ghostY`, hold and next pieces.

```ts
import { createMatch, matchFingerprint, MatchReplayRecorder, playMatchReplay, soloMatchConfig } from 'neonfall-engine';

const config = soloMatchConfig({ gameMode: 'sprint', seed: 7 });
const match = createMatch(config);
const recorder = new MatchReplayRecorder(config);
match.setRecorder(recorder);

for (let tick = 0; tick < 600; tick++) {
  if (tick % 60 === 0) match.enqueue('p1', ['rotateCw', 'moveLeft', 'hardDrop']);
  match.advance();
}

const replayed = playMatchReplay(recorder.finish());
console.log('replay matches:', matchFingerprint(replayed) === matchFingerprint(match));
```

## Write your own CPU player

A bot sees what a player would see, never the seed or the pieces beyond the preview, and returns the keys it presses on
that tick. This one always takes the lowest landing spot:

```ts
import {
  BotDirector, createMatch, reachablePlacements, registerBot, soloMatchConfig, spinToward,
  type Bot, type BotView, type Placement,
} from 'neonfall-engine';
import type { InputAction } from 'neonfall-engine/engine/actions';

const SPINS = { cw: 'rotateCw', ccw: 'rotateCcw', flip: 'rotateFlip' } as const;

class LowestSpotBot implements Bot {
  readonly kind = 'lowest-spot';
  private piece = -1;
  private target: Placement | undefined;

  observe({ board, pilot }: BotView): InputAction[] {
    const active = pilot.active;
    if (!active) return [];
    if (this.piece !== pilot.stats.piecesPlaced) {
      this.piece = pilot.stats.piecesPlaced;
      this.target = reachablePlacements(board, active.type, active).sort((a, b) => b.y - a.y)[0];
    }
    if (!this.target) return ['hardDrop'];
    const spin = spinToward(active.rotation, this.target.rotation);
    if (spin) return [SPINS[spin]];
    if (active.x !== this.target.x) return [active.x < this.target.x ? 'moveRight' : 'moveLeft'];
    return ['hardDrop'];
  }
}

registerBot('lowest-spot', () => new LowestSpotBot());

const config = soloMatchConfig({ gameMode: 'marathon', seed: 1 });
config.boards[0]!.players[0]!.bot = { kind: 'lowest-spot', difficulty: 'normal' };
const match = createMatch(config);
const bots = new BotDirector(config);

while (!match.finished && match.snapshot().tick < 60 * 60) {
  for (const { playerId, actions } of bots.observe(match.snapshot())) match.enqueue(playerId, actions);
  match.advance();
}
console.log('pieces placed:', match.snapshot().boards[0]!.stats.piecesPlaced);
```

## What to import

| Import | Contents |
| --- | --- |
| `neonfall-engine` | Everything in `game`, `bot` and `host` |
| `neonfall-engine/game` | Matches, multiplayer rules, match setup, replays |
| `neonfall-engine/bot` | CPU players, placement search, board evaluation |
| `neonfall-engine/host` | `MatchHost` and `createIntervalClock`, for running a match in real time at 60 ticks a second |
| `neonfall-engine/engine/modes` | Game modes |
| `neonfall-engine/engine/<module>` | One rules module: `reducer`, `pieces`, `srs`, `scoring`, `garbage`, `powers`, `rng`, ... |
| `neonfall-engine/engine/tactics` | Rules of Tactics, the turn-based mode |
| `neonfall-engine/bot/tactics` | `chooseTacticsTurn`, the Tactics CPU |

## Versions

This is the code the game itself runs, so before 1.0 any release may change the API. A release may also change the rules,
so replay a recording with the version that made it.

The repository's `packages/core` also has a `net` folder with Neonfall's own online protocol. It is not in this package.

## License

[MIT](https://github.com/bassemancoder/neonfall/blob/main/LICENSE)
