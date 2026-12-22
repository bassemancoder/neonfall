# Neonfall

A neon falling-block game for the browser: solo, local and online multiplayer, with keyboard, touch and gamepad
controls. React 19, TypeScript, Vite and Canvas2D on top of a deterministic simulation shared with a Node server.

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

[AGENTS.md](AGENTS.md) is the detailed design and contribution guide.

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
