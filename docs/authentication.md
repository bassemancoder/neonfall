# Direct Google Sign-In

Accounts are optional. The Online menu offers a compact **Sign in** link; it opens Google
directly. Guests keep local play, local records, rooms, spectating and public leaderboard
browsing. Only Google-authenticated accounts can submit new leaderboard scores.
Nothing loads a Google SDK or contacts an account endpoint for a never-opted-in guest.

## Local Preview

Run either command from the repository root:

```powershell
npm run dev
npm run fast
```

Both use [scripts/local.mjs](../scripts/local.mjs) and load the ignored server configuration
from `packages/server/.env.local`. `dev` uses Vite at `http://localhost:5173`; `fast` typechecks
and builds the production bundles, then previews at `http://localhost:4173`. Both start their
own memory-only backend at `http://localhost:8787`. Local scores disappear when it stops.

Select **Online**, keep or enter your game nickname, then choose **Sign in**. Google must
identify **Neonfall**. The first sign-in of an account then asks you to choose a gamer tag (see
[Gamer Tags](#gamer-tags)). Once signed in, the menu shows your read-only gamer tag
and **Sign out**, not the local nickname or its pencil. Signing out restores the saved
guest nickname; account login never overwrites device settings or room nicknames.
An older running preview must be restarted after a build/configuration change; refresh the
page after its new service worker takes over. Do not clear player storage to update a build.

The supported local account host is `localhost`, not an interchangeable raw LAN IP or
`127.0.0.1`. Cookies are host-specific. Guest LAN play remains available, but Google login
requires a registered localhost callback or an HTTPS origin. Port conflicts produce a clear
error rather than silently reusing another backend. `LOCAL_WEB_PORT` and `LOCAL_SERVER_PORT`
can select alternative ports, but the web port's exact callback page must be registered with Google.

Server-only configuration keys:

| Key                    | Local value or purpose                                     |
| ---------------------- | ---------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`     | The dedicated direct-local Web application client ID       |
| `GOOGLE_CLIENT_SECRET` | Its secret, never a browser build variable                 |
| `GOOGLE_REDIRECT_URI`  | Optional; derived as `<web origin>/auth/google/callback.html` |
| `AUTH_SESSION_SECRET`  | Independent cryptographically random 32-byte base64url key |
| `AUTH_SERVER_URL`      | `http://localhost:8787`                                    |
| `AUTH_ALLOWED_ORIGINS` | Launcher selects the exact running frontend origin         |
| `AUTH_COOKIE_DOMAIN`   | Empty for localhost                                        |

The launcher injects only `VITE_AUTH_SERVER_URL` into the browser. It never passes Google
secrets or session keys into Vite defines. No Google configuration produces a guest-only
preview; incomplete configuration fails explicitly. Normal low-level workspace `dev`,
`build`, `start`, and `preview` commands do not automatically load the root launcher's setup.

## Session and Ownership

- **One callback, whatever the shards:** Google always returns to the site's own static page,
  `<site origin>/auth/google/callback.html` (bundled from `packages/web/public/auth/google/`), so the
  registered redirect URI never changes when shards or A/B slots move. That page holds no credentials:
  it strips its query and posts `{ state, code }` only to its opener on the same origin, then shows a
  close message. The tab that started the attempt accepts the message only from its own popup and
  origin, then sends it with the attempt ID to `POST /auth/google/exchange` on the same sign-in app
  that ran `/auth/google/start` (its host-only flow cookie is same-site, so it is sent). The server
  binds the exchange to that attempt, Origin, state and flow cookie before exchanging the code with
  PKCE; `/auth/google/complete` then issues the session as before. The legacy per-app
  `GET /auth/google/callback` remains unused for one release. The browser picks the sign-in app at
  runtime: `VITE_AUTH_SERVER_URL` names any app of the sign-in shard, and each sign-in uses that
  shard's current `url` from the shard map (a fresh read), pinned for the whole attempt; session
  restore and sign-out use the cached map. A tab open across a deployment keeps signing in.
- The existing Node server runs authorization-code login using Google's maintained OAuth
  library, state, nonce and S256 PKCE. Only `openid` is requested: no name, email or picture.
  There is no offline Google access, retained Google access/refresh token, or Gmail/Drive access.
- Google verifies the login once. Neonfall then issues its own signed, HttpOnly session cookie
  with a fixed 30-day expiry. Google ID-token expiry does not interrupt an otherwise valid
  Neonfall session. Every score upload verifies that session, not a new Google token. Google
  account status is not continuously polled. Tokens are never stored in browser localStorage
  or game replay data. Session version 3 binds the gamer tag and account incarnation; older sessions must sign in again
  (and choose a tag) rather than substituting a device nickname.
- Browser storage contains only the last accepted non-credential session marker and expiry.
  Restoration is attempted only for that opted-in identity and only while Online. It does not
  contact Google or block guest play. A run started while restoration is pending stays local-only.
- Each run freezes its guest/account identity at start. Each room membership freezes it at join.
  Signing in later never claims a guest run, old scores, or a guest room. Local settings,
  bindings, nicknames, history and personal bests are not synchronized.
- `POST /scores` rejects guest writes with `401 SCORE_AUTH_REQUIRED`, including requests with
  ambient account cookies. `POST /account/scores` validates the signed cookie, exact Origin
  and expected session marker before reading a replay. Clients supply neither account owner
  nor gamer tag; both come from the verified session. Replay verification, limits and
  duplicate protection still apply. Public `/leaderboard` reads remain available to guests.
  The reserved `acct:` namespace is rejected at guest entry points, including room joins.
- Account cookies never silently promote a request on the ordinary guest endpoints. Account
  failures never fall back to guest uploads. The existing four-total-attempt score limit and
  retry fingerprint/shard rules remain unchanged.
- Account room join, reconnect and account-hosted new-round start verify the cookie-backed
  session. Already-authorized rounds can finish normally; no authentication timer drives the
  simulation. A ranked hosted result requires only the original host's account; guest human teammates and opponents
  remain eligible. Guest-hosted rooms stay playable but unranked, even with signed-in teammates.
  Hosted results remain server-owned with the original round's frozen account and gamer tag;
  later host changes or disconnects cannot redirect credit. Competitive modes rank the original host's
  player or Team War well, not a winner or spectator. Bots, temporary CPU assistance, Practice/Chill
  and explicit seeded games remain ineligible. Shared-screen play uses the one signed-in browser
  account, scoring P1 individually or P1's team in Team War; Co-op scores the shared well.
- Guest and Offline starts do not record score-upload replays or create later upload jobs.
  Local personal bests and history remain independent of leaderboard eligibility. Logging
  in during a run only enables ranking for future runs.
- Offline cancels pending client requests, closes the owned Google window, and revokes the
  active account lease. It does not make a logout request. Going Online may restore the last
  accepted account, but cannot revive cancelled work or upload an Offline-started run.
- Sign out clears this browser's session and revokes its active account work across local tabs.
  It does not sign out of Google. No global revocation database is maintained: copied cookies
  or sessions on other devices remain valid until expiry or signing-key retirement.

## Gamer Tags

An account's only public name is a gamer tag chosen once, at its first sign-in, and never
changed afterwards. After Google verifies the login, the server looks the account up; with no
tag yet it answers `409 GAMER_TAG_REQUIRED` instead of a session, keeps the attempt open for ten
minutes, and the browser closes the popup and asks for a tag. `POST /auth/google/gamer-tag`
claims it and only then issues the session, so no session ever exists without a tag. Cancel,
Back, Offline or the ten-minute limit leave the player a guest; the next sign-in asks again.

A tag has 5 to 10 ASCII letters, digits, `_` or `-`. It is unique regardless of case (**Ada_L**
blocks **ada_l**) but displays as chosen. It must pass the shared name check (see
[Nickname Checks](#nickname-checks)) and may not be a reserved word such as player, guest,
admin or anything containing neonfall. A taken or rejected tag shows an inline message and the
player can try again. Guests do not choose a name: going Online as a guest deals a read-only
`Anon-#####` tag (five digits), which is not unique. From room protocol 41 the server admits a
guest, player or spectator, only under such a tag (`isAnonGuestTag`); older admitted pages keep
the gamer tag format until the minimum protocol reaches 41.

The server keeps one `owner:<account>`, one `tag:<lowercase tag>` and one `incarnation:<account>`
record in the `accounts` partition of the scores container, created together in one transactional
batch; the tag record's ID enforces uniqueness across shards. Deleting the account removes the
owner and tag records in one batch and leaves only an incarnation tombstone that expires after an
hour, which stops a delayed deletion from removing an account made again meanwhile. Nothing from
the Google profile is read or stored. The tag is personal information chosen by the player.

**Deleting the account** (Settings > Data > **Delete my account**) removes every leaderboard and
Daily score the account owns, its stored replays and tournament rating, and last the gamer tag,
which anyone can then claim. It signs the browser out; signing in again with the same Google
account starts over with a new tag. It is refused while the account is registered in an open or
running tournament. Every session carries the account's random incarnation, drawn anew each time
the account is created. Account routes, session restore and room joins compare the session's tag
and incarnation with the registry (cached 30 seconds per shard), so other devices' sessions stop
working within that time and never return, even if the same Google account later reclaims the same
tag; if the registry cannot be read, the signed session is accepted rather than signing
everyone out. Local records on the device are untouched.

## Nickname Checks

Saved guest tags, dealt Anon tags, room admission and gamer tags use the same check,
`containsProfanity` in [packages/core/src/net/nameModeration.ts](../packages/core/src/net/nameModeration.ts)
behind `isValidNickname`. Rejected input shows
**Please choose another name.** and cannot be saved, enable Online, or create/join a room.
A saved guest name that is not a dealt Anon tag loads as empty, and the next Online tap deals a
new tag; controls, local records and private device identity are preserved.

The check normalizes compatibility characters and ignores invisible format characters, then
combines an English whole-word dictionary (also checked with digits read as spaces and with
spelled-out letters such as `f_u_c_k` joined), the `obscenity` English matcher (leetspeak,
stretched letters, glued words and Unicode look-alikes), a curated French whole-word list and
curated Russian and Japanese stems. It does not rewrite accepted display names. Allow-lists keep
legitimate names such as Cassidy, Scunthorpe, Dickinson, Sexton and Shiitake. This is a
heuristic, not full multilingual moderation or a guarantee against every disguised spelling.
Changes to its policy need both blocked-name and false-positive tests.

New authenticated room memberships use the server-verified gamer tag, never a caller's
replacement nickname. Gamer tags remain read-only and do not replace saved guest nicknames.
A tag is checked once, when claimed: a later change to the check never invalidates it. Active
room memberships and already-authorized rounds retain their frozen identities.

## Security and Testing

OAuth transactions expire after five minutes, are one-use and browser-bound, and are capped
in memory. Login attempts and token exchanges have rate/concurrency limits and timeouts.
The Google callback does not issue a session by itself: the still-active originating browser
must explicitly complete the matching attempt. Callback pages carry no external assets or
credentials in messages and disable caching/referrers.

Production cookies are `Secure`, `HttpOnly`, and scoped only to the site host (`AUTH_COOKIE_DOMAIN`) so the
trusted Neonfall shards can verify them. Login-flow cookies are host-only. Local cookies have
different names and omit the production Domain/Secure attributes. Account requests require
an exact allowed Origin and session marker; CORS allows credentials only for known origins.
Private results use `Cache-Control: private, no-store` and identity-aware `Vary` headers.

Use the existing test harnesses:

```powershell
npm test -- packages/server/src/auth packages/server/src/http/router.test.ts packages/server/src/net/Connection.test.ts
npm test -- packages/server/src/scores packages/server/src/rooms
npm test -- packages/web/src/net/account.test.ts packages/web/src/net/leaderboard.test.ts packages/web/src/net/RemoteSession.test.ts
npm test -- scripts/local.test.mjs scripts/e2e-runtime.test.mjs
npm run e2e -- e2e/auth.spec.ts e2e/leaderboard.spec.ts e2e/connectivity.spec.ts --project=desktop-online
npm run verify
npm run build
npm run build -w @neonfall/server
```

[e2e/server.ts](../e2e/server.ts) replaces only Google's external token/certificate responses
with locally signed fixtures, then runs the real production auth/session code. It is a test
entry point, not an authentication bypass in the production server. Automated checks use no
real Google secrets or accounts. Personal Google login/consent is a separate manual acceptance
step, alongside desktop/mobile screenshots, popup cancellation and a real canvas/input smoke.

## Prepared Google Clients

Use a Google Cloud project dedicated to Neonfall, not one shared with another application, with two
OAuth clients. `neonfall.example.com` stands for your `siteHost` here and below:

| Client         | JavaScript origin                                | Exact callback                                       |
| -------------- | ------------------------------------------------ | ---------------------------------------------------- |
| Neonfall local | `http://localhost:4173`, `http://localhost:5173` | `http://localhost:4173/auth/google/callback.html` and `http://localhost:5173/auth/google/callback.html` |
| Neonfall web   | `https://neonfall.example.com`                    | `https://neonfall.example.com/auth/google/callback.html` |

Development and production use independent client secrets and session
keys, stored only in separate ignored local configuration. A new project starts as
External / Testing, limited to its listed test users. A client ID is public; it is not an API key or a secret.

## Production Deployment

Direct Google login uses the existing Neonfall website and shard domains and needs no new
authentication-provider CNAMEs, account database, or hosting service.

The [deployment procedure](../.github/skills/sb_deploy/SKILL.md) requires a clean verified
commit and explicit release approval. Google OAuth publishing and brand verification are
separate from Azure deployment and are never performed automatically.

1. Before changing Google publishing status, provide truthful public privacy-policy information
  and any required branding/terms links, complete Google's actual review requirements, and approve it.
   No Google verification or public readiness is implied by local tests.
2. Put the production `GOOGLE_*` settings and session key in the ignored
  `packages/server/.env.production.local`, or a private file selected by `NEONFALL_AUTH_ENV_FILE`.
  Use `AUTH_SERVER_URL=https://s0-a.neonfall.example.com` (only its shard number matters; the deploy gives each
  s0 app its own origin), `GOOGLE_REDIRECT_URI=https://neonfall.example.com/auth/google/callback.html`,
   `AUTH_ALLOWED_ORIGINS=https://neonfall.example.com`, and
   `AUTH_COOKIE_DOMAIN=neonfall.example.com`. Never scope cookies to the parent DNS zone.
   All four must match `siteHost` in the private `infra/deploy.local.json`; the deploy checks them.
3. The deployment script validates the private config, sets `VITE_AUTH_SERVER_URL` for the
  browser, and applies only the required auth settings after verification. It shares the session
  key across configured shards; only the canonical auth host receives Google code-exchange
  credentials. Secret values never enter the browser, command arguments, or deployment logs.
4. Both deployment modes reapply auth settings after any infrastructure update. Every shard
  is published and version-checked before the browser. The SPA is built in a temporary directory
  so deployment does not overwrite a running local preview. Online protocol version 4 protects
  room joins, not the HTTP leaderboard policy; all score-writing servers must be updated.
5. Verify real Google login, account results, sign-out/reconnect and unchanged guest play on
   the final domains. Do not migrate/delete old guest scores or insert synthetic production
   leaderboard records for testing.
