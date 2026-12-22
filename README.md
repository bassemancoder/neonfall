# Neonfall

**A complete online multiplayer game, 100% coded by AI and steered by a human.**

### [▶ Play the demo](https://neonfall.srouji.org/)

Neonfall is an experiment in how far AI can take a real software project. AI wrote all of the code: the game engine, the
CPU players, the online servers, the tests and the deployment scripts. A human decided what to build and steered the
work, without writing the code.

This project is for educational purposes only. Use it to see what AI-written code looks like at this size, and how it is
kept on track: [AGENTS.md](AGENTS.md) is the guide the AI works from, with the design decisions, rules and lessons so far.

## The game

A neon falling-block game for the browser. Move and turn the falling pieces, fill a row to clear it, and don't let the
stack reach the top. Play alone, with friends on one screen, or online, with keyboard, touch or gamepad.

[Modes](#game-modes) · [Match types](#ways-to-play-together) · [Powers](#powers) · [Tactics](#tactics) ·
[CPU players](#cpu-players) · [Online](#online-play) · [Daily and tournaments](#daily-challenge-and-tournaments) ·
[Scoring](#scoring) · [Leaderboards](#leaderboards-and-replays) · [Achievements](#profile-and-achievements) ·
[Controls](#controls) · [Look and sound](#look-sound-and-comfort)

### Game modes

| Mode | Goal |
| --- | --- |
| **Marathon** | Play until you top out. The level, and the speed, go up every 10 lines. |
| **Sprint** | Clear 40 lines as fast as you can. |
| **Ultra** | Score as much as you can in two minutes. |
| **Blitz** | The same, in one minute. |
| **Cosmic** | Survive while lasers burn holes in your stack and debris splashes in above it. Each strike is marked before it lands, and they come faster as you level up. |
| **Architect** | Complete blueprints for bonus points before their time runs out: leave the stack almost flat, clear four lines at once, empty the well, and seven more. |
| **Chill** | Pick a level from 1 to 20 and stay there. Called Practice when you play alone. |

Any of these can use **2D** or **Projected 3D** blocks. Projected 3D pieces can also tilt through depth, which changes the
flat shape they fill.

### Ways to play together

Up to six players, people and CPUs in any mix, on one device or online.

| Match type | How it works |
| --- | --- |
| **Versus** | Everyone has their own well and gets the same pieces. |
| **War** | Versus, but strong clears send garbage rows to your opponents: two or more lines at once, T-spins and combos. They cancel garbage on its way to you first. |
| **War with Powers** | War, plus charged pieces with special attacks. |
| **Co-op** | Everyone drops pieces into one shared well at the same time, in a standard or a double-width well. |
| **Team War** | Two against two. Partners share a well, and garbage flies between the teams. |
| **Tactics** | Turn-based, in one shared well. See [Tactics](#tactics). |

### Powers

In War with Powers, about one piece in seven arrives charged. Clear a line with it before the charge fades to set it off:

| Power | Effect |
| --- | --- |
| **Purge** | Clears four more of your own rows. |
| **Dump** | Drops the cleared lines on top of your opponents' stacks. |
| **Reverse** | Swaps left and right for your opponents. |
| **Blackout** | Hides their next pieces. |
| **Haste** | Speeds them up by five levels. |
| **Drift** | Shifts their stack one column sideways with every piece they place. |
| **Quake** | Shakes the top of their stack out of line. |
| **Cargo** | Puts four square pieces at the front of their queue. |

Reverse, Blackout, Haste, Drift and Quake last for four of the opponent's pieces.

### Tactics

A turn-based board game made from the same pieces, for 2 to 6 players in one shared well. Nothing falls until you decide.

- **Choose a piece:** take one of the two on offer, or the one you hold, and steer it with no gravity.
- **Then pick an action:** **Build** places it. **Burn** destroys it and every block it touches. **Blow** places it and
  pushes the blocks beside it one column away.
- **Own your blocks:** when a row clears, each block pays the player who placed it, and whoever finishes the row earns a
  bonus.
- **Heat:** clears on consecutive turns multiply that bonus, up to four times.
- **Pot:** every turn without a clear adds to a prize that the next clear takes.
- **Watch out:** covering holes, thinking for more than 20 seconds and building into the danger zone all cost points.

You see what each move would earn before you drop it. **Advanced** hides those previews, so you do the maths yourself.

### CPU players

Easy, Normal, Hard and Ace. They see only what a player sees, never the hidden pieces, and use the same controls. They
play in every match type, and you can also just watch them fight each other.

### Online play

- **Public rooms** appear in a list you can filter and sort, and that you can join or watch.
- **Private rooms** are not listed. Share the six-character code or an invite link.
- **In the lobby**, the host sets the match type, mode and number of players, adds CPUs and can remove players. Everyone
  readies up, and quick messages such as "Good luck!" replace open chat.
- **Watching:** up to five spectators per room.
- **Lost connection:** you can rejoin your seat within five minutes. In Co-op and Team War a CPU covers for you until you
  return.
- **Rematches** keep the same room and players.
- **Party Mode** *(prototype)*: a private party of up to 50 people that plays its own events, such as brackets, round
  robins or games you set up by hand. Play everyone for themselves, in pairs or in co-op teams.

### Daily Challenge and tournaments

**Daily Challenge:** a new Blitz, Ultra and Marathon every day, with the same pieces for everyone. Try as often as you like;
your best score counts. It resets at 05:00 UTC, and yesterday's results stay visible for one more day. In a ranked Daily
Marathon you see your live position as you pass other players.

**Tournaments** *(prototype)*: six a day, for up to 64 signed-in players. Matches are War, best of three, with five-minute
games. Results change your rating, and anyone can watch the semifinals and the final.

### Scoring

| Clear | Points | T-spin | Mini T-spin |
| --- | --- | --- | --- |
| No lines | – | 400 | 100 |
| 1 line | 100 | 800 | 200 |
| 2 lines | 300 | 1,200 | 400 |
| 3 lines | 500 | 1,600 | – |
| 4 lines | 800 | – | – |

These are multiplied by your level. On top of them:

- **Back-to-back:** a four-line clear or a T-spin clear pays 1.5 times as much when your previous clear was one too.
- **Combo:** each clear in a row adds 50 more than the one before, times your level.
- **Perfect clear:** emptying the well adds 800 to 2,000, times your level.
- **Dropping:** 1 point per row for a soft drop, 2 for a hard drop.

A **T-spin** is a T piece turned into a tight slot as its last move.

### Leaderboards and replays

- **39 leaderboards**, one for each ranked mode and match type, with the top 200 results each. Filter them by keyboard,
  touch or controller, and by 2D or 3D blocks.
- **Ranked games** need a Google sign-in. Games with CPU players, Chill and Tactics are not ranked.
- **Checked by the server:** it replays a run's inputs before ranking it, and online games run on the server itself.
- **Watch the best:** the first place on each board can have a replay for everyone to watch.
- **Your own games:** replay any game from its results screen, from quarter speed to 4x. Tactics replays turn by turn.

### Profile and achievements

You can play as a guest without an account. Guests get an anonymous name online. Signing in lets you choose a unique gamer
tag and gives you a profile with your total games, lines, pieces and play time, and **28 achievements**:

| Achievements | How to earn them |
| --- | --- |
| Daily Debut, Daily All-Rounder | Finish a Daily challenge; finish all three Daily modes |
| Daily streaks | Play Daily 5, 10, 30 or 90 days in a row |
| Daily Runs | Finish 10, 100, 1,000 or 10,000 Daily runs |
| Daily Lines | Clear 100, 1,000, 10,000 or 20,000 lines in one day |
| Daily Pace | Average 1, 1.5 or 2 pieces a second in a Daily run |
| Daily Clears | Average 0.25, 0.5 or 0.75 lines a second in a Daily run |
| T-spins | Clear lines with a T-spin in a Daily run, then with 2 or 5 in a row |
| Clear streaks | Clear 10 or 20 lines in a Daily run without a piece that clears nothing |
| Tournaments | Finish a match, win a match, win a tournament |

You can delete your account, with its scores and achievements, in Settings.

### Controls

| Action | Keyboard (player 1) | Gamepad | Touch |
| --- | --- | --- | --- |
| Move | ← → | D-pad or stick | Drag sideways |
| Turn | ↑ or X, Z the other way | A or Y, B or X the other way | Tap |
| Soft drop | ↓ | Down | Drag down |
| Hard drop | Space | D-pad up | Flick up |
| Hold | Right Shift | LB | Tap with two fingers, or tap the Hold panel |
| Tilt (3D blocks) | C | RB | Swipe up with two fingers |
| Pause | Esc or P | Menu | Menu button |

Every key and button can be changed. Players 2 to 4 have their own keys on the same keyboard, and all six can use gamepads.
Touch is for one player per device.

### Look, sound and comfort

- Wells glow and fireworks go off when you are on a streak, and a heartbeat warns you when your stack gets too high.
- Three sound themes and three music tracks, with a switch for each kind of sound.
- Settings for reduced motion, effects, rotation style and how quickly pieces slide.
- English, French, Japanese and Russian.
- Installs like an app on phones and computers. Solo and local games work with no connection.

The full rules, with pictures, are under **How to play** in the game.

## How it is built

React 19, TypeScript, Vite and Canvas2D, on top of a deterministic simulation shared with a Node server.
The rules and CPU players are also available as [a library for your own projects](packages/core/README.md).

## Run it

Needs Node 24 or newer.

```sh
npm ci
npm run dev
```

This starts the browser app and a local server with in-memory storage. Guest play needs no configuration; optional
Google sign-in is described in [docs/authentication.md](docs/authentication.md).

## Layout

| Path | Contents |
| --- | --- |
| [packages/core](packages/core) | Deterministic engine, game modes, bots and shared network rules |
| [packages/web](packages/web) | Browser app (installable PWA) |
| [packages/server](packages/server) | Online rooms, leaderboards and accounts |
| [packages/contract](packages/contract) | OpenAPI and AsyncAPI specs with generated types and validators |
| [infra](infra), [scripts](scripts) | Azure Bicep templates and build, verification and deployment tooling |
| [e2e](e2e) | Playwright browser tests |

[AGENTS.md](AGENTS.md) is also the detailed design and contribution guide.

## Check and build

```sh
npm run check                      # typecheck, lint, unit tests and browser smoke tests
npm run build                      # web bundle in packages/web/dist
npm run build -w @neonfall/server  # server bundle in packages/server/dist
npm run build:engine               # engine library in packages/core/dist
```

The browser tests need Chromium once: `npx playwright install chromium`.

[The GitHub workflow](.github/workflows/build.yml) typechecks, lints, unit-tests and packages every component on each push
and pull request, and uploads the web bundle, server bundle, engine library, API contract and server image as artifacts.
It never deploys or provisions anything.

## Releases

A `v*` tag matching the version in [package.json](package.json) also pushes the server image to `ghcr.io` and publishes a
[GitHub release](https://github.com/bassemancoder/neonfall/releases) with the packages and their checksums:

```sh
npm version minor         # raises the version, commits and tags it
git push --follow-tags    # builds, tests and publishes the release
```

The game rules, simulation and CPU players are one of those packages, `neonfall-engine`, for use in other projects. See
[its guide](packages/core/README.md).

The packaged web bundle lists only a local server. To host it, put your server's URL in `shards.json` and add that
origin to `connect-src` in `staticwebapp.config.json`; `npm run deploy` does both for its own target.

## Deploy your own

Deployment targets Azure and runs only from your machine. Copy
[infra/deploy.local.example.json](infra/deploy.local.example.json) to `infra/deploy.local.json` (gitignored) and set your site
host, subscription, DNS group and container registry, then follow
[the deployment guide](.github/skills/sb_deploy/SKILL.md). It creates billable resources.

## License

The code is under the [MIT License](LICENSE). Bundled music, sound effects, data and third-party packages keep their own
terms, listed in [third-party-notices.txt](packages/web/public/third-party-notices.txt); some recordings may not be
redistributed on their own.
