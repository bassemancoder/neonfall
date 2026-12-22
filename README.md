# Neonfall

**A complete online multiplayer game, 100% coded by AI and steered by a human.**

### [▶ Play the demo](https://neonfall.srouji.org/)

Neonfall is an experiment in how far AI can take a real software project. AI wrote all of the code: the game engine, the
CPU players, the online servers, the tests and the deployment scripts. A human decided what to build and steered the
work, without writing the code.

This project is for educational purposes only. Use it to see what AI-written code looks like at this size, and how it is
kept on track: [AGENTS.md](AGENTS.md) is the guide the AI works from, with the design decisions, rules and lessons so far.

## The game

A neon falling-block game for the browser, playable with keyboard, touch or gamepad:

- Solo, local and online play for up to six players: co-op, versus, war and 2v2
- Seven game modes, a turn-based Tactics mode, daily challenges and tournaments
- CPU players at four difficulty levels
- Leaderboards and replays

It is built with React 19, TypeScript, Vite and Canvas2D, on top of a deterministic simulation shared with a Node server.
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
