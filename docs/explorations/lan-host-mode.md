# Exploration: LAN host mode (one player's device is the server)

Status: exploration only. Nothing here is implemented. A future spike would live on a throwaway
`spike/p2p-lan` branch behind `?debug=p2p` and is not meant to be merged.

## Goals

- Play multiplayer at a LAN party with **no internet**: the shards are unreachable or the app is Offline.
- **Reduce server load/cost:** a game hosted on a player's device uses no shard at all.

## Constraint: browsers cannot listen

A web page cannot open a listening TCP/WebSocket socket, so a player's browser cannot act as a server in
the usual sense. Device-to-device traffic must use **WebRTC data channels**. Before a channel opens the two
devices must swap a handshake (SDP): ICE credentials, the DTLS certificate fingerprint, and candidate
addresses. With no internet, no server can carry that swap, so the players carry it themselves. It is
two-way, because each side must verify the other's certificate: host -> guest (offer), then guest -> host
(answer).

### Handshake options considered

| Option                         | Offline | Notes |
| ------------------------------ | ------- | ----- |
| QR both ways                   | Yes     | Chosen. Needs a camera and a QR library; `BarcodeDetector` is missing on Firefox, Safari and Windows Chrome. |
| Copy/paste text                | Partly  | Trivial; ~100-200 characters even when trimmed, too long to type. Kept as a fallback for webcam-less desktops. |
| Shard-relayed room code        | No      | Best UX and still saves server load (gameplay is P2P). A later option, not for no-internet use. |
| Native wrapper with LAN server | Yes     | Out of scope: needs an app wrapper; an `https` page cannot reach `ws://192.168.x.x`. |

### LAN risks to measure

- Chrome and Firefox hide LAN IPs behind random `.local` names resolved by multicast DNS; some routers block it.
- Guest/public Wi-Fi often isolates clients completely. A phone hotspot usually works.
- Every device must already have the app cached (visited online once); it cannot load cold without internet.
- If the host backgrounds the tab or locks the screen, the browser can suspend it and the match stops for everyone.

## Encryption

WebRTC data channels are always encrypted (SCTP over DTLS); the API cannot disable it.

- Each side generates a per-connection certificate; its fingerprint travels in the handshake (the QR code).
- DTLS runs directly between the devices; each verifies the other's certificate against the received
  fingerprint and negotiates ephemeral (ECDHE, forward-secret) keys, typically AES-GCM.
- Game traffic goes straight over the LAN, encrypted. No server sees it.

Trust rests on the handshake channel. Swapping QR codes in person is an out-of-band, physically
authenticated channel, which is strong. A shard-relayed handshake would mean trusting the shard (over
HTTPS) not to substitute fingerprints. A compact handshake therefore **must carry the full fingerprint**,
and its unit tests should check that.

Not protected:

- **The host itself:** it decrypts everything and runs the simulation, so it can cheat. Host-mode games stay unranked.
- **Identity:** the connection proves you reached whoever's QR you scanned, not a verified account.
- **Addresses:** LAN addresses (usually `.local` names) are visible to the peer. Harmless on a LAN.
- A future TURN relay would only see ciphertext.

## Codebase findings

- `MatchSource` ([packages/web/src/worker/MatchSource.ts](../../packages/web/src/worker/MatchSource.ts)) already
  hides local worker play (`MatchClient`, 60Hz) versus server play (`RemoteMatchClient`, 20Hz). `PlayField` takes
  a `source` factory, so new sources need no renderer/HUD/input changes.
- `MatchSession.beginRemote(config, localPlayerId)` marks only this device's seat local (`claimSeat`).
- `canPause: false` skips the startup hold and pause-on-hide in `MatchPlayback`.
- The server's `BroadcastPort` ([packages/server/src/net/startMatch.ts](../../packages/server/src/net/startMatch.ts))
  sends every `SNAPSHOT_EVERY_TICKS` ticks with merged events and base64 cells; the browser decodes with
  `toRuntimeSnapshot`/`decodeSnapshotCells` after `validateServerMessage` in `RemoteSession.ts`.
- `Connection.ts` limits input to 240 actions a second from the `INPUT_ACTIONS` allowlist.
- Production `Permissions-Policy` sets `camera=()` in `staticwebapp.config.json`, so QR scanning would work only on
  the dev server until that policy is deliberately changed to `camera=(self)`.
- No WebRTC code exists. Server `Room`/`Connection` are mostly portable (Node ties: `node:crypto`
  `randomUUID`, `Buffer` in transport, logging/telemetry), relevant if a real feature reuses them.
- Candidate QR libraries: `qrcode-generator` (MIT, bundled types) and `jsqr` (Apache-2.0, bundled types).

## Spike decisions

- Two players (host + one guest), Versus or War, Marathon, unranked, LAN only (no STUN/TURN).
- Purpose-built lightweight host, not a port of the server room.
- Fresh handshake per session; no lobby, CPUs, spectators, reconnection, accounts or scores.
- The guest uses the host's rotation/soft-drop settings.
- No server, contract, protocol or production header changes; no deploy.

## Spike design

1. **Compact handshake** (`packages/web/src/net/peer/compactSdp.ts`): keeps ICE ufrag/pwd, the SHA-256
   fingerprint, the DTLS role and UDP host candidates; rebuilds a valid SDP from a template. Falls back to the
   full gzip-compressed SDP when it cannot be compacted.
2. **`PeerLink`** (`packages/web/src/net/peer/PeerLink.ts`): `RTCPeerConnection` with no ICE servers,
   non-trickle (waits for gathering, 5s cap), `control` channel (ordered, reliable) and `snapshots` channel
   (reliable or unreliable, selectable), JSON messages capped at 64 KB, 1s ping for RTT.
3. **QR** (`packages/web/src/net/peer/qr.ts`): encode with `qrcode-generator`; decode with `BarcodeDetector`
   when present, otherwise `jsQR` on camera frames; paste fallback.
4. **`PeerHostSource`** wraps the host's local `MatchClient`; renders 60Hz locally, forwards a server-format
   snapshot every `SNAPSHOT_EVERY_TICKS`, and accepts guest input only for the guest seat, allowlisted and rate-limited.
5. **`PeerGuestSource`** mirrors `RemoteMatchClient` over the data channel, validating with the contract validators.
   The guest rebuilds its config with `versusMatchConfig` from a small start message rather than trusting an
   arbitrary config.
6. **`MatchSession.startHosted(config, localPlayerId)`** starts a host-built config with only the host seat local.
7. **`PeerSpikeScreen`** behind `?debug=p2p`: Host/Join, QR exchange, connected view with RTT, Versus/War start,
   `PlayField`, Play again, metrics and a Copy report button. `?debug=perf` runs alongside.

## Verification

- Unit tests: handshake round trip on captured fixtures (fingerprint preserved), rejection of malformed/oversized
  QR payloads, host input validation (wrong seat, unknown action, rate cap), guest decode of a host-encoded snapshot.
- One loopback two-page Playwright check using the paste fallback: connect, matching ticks, real canvas pixels.
- `npm run typecheck` and `npm run lint` on the spike branch.

## Field test

- Vite dev server over HTTPS (self-signed) bound to the LAN on non-reserved ports (for example 5190), with the
  router's WAN unplugged. Needs a Windows Firewall rule and a certificate exception on each device.
- Matrix: every host x guest pair of Windows Chrome/Edge, Android Chrome and Firefox.
- Record connect success/time, QR scan time, payload size, RTT p50/p95/max, snapshot-gap p95, bytes/s, host frame time.
- Failure cases: host tab hidden, host screen locked, guest Wi-Fi dropped. Networks: home router, phone hotspot,
  and a client-isolating network if available.

### Go/no-go thresholds

- At least 90% of connection attempts succeed.
- RTT p95 under 30ms; snapshot-gap p95 under 80ms.
- No host frame-time regression versus local play.
- One QR scan under 10 seconds.

## Open questions for a real feature

- Reuse the server room code (lobby, readiness, CPUs, substitution, Tactics) in the browser, or keep a lightweight host?
- Allow the camera in production (`camera=(self)`)?
- Add a shard-relayed room code when internet is available, which also cuts shard load for internet play?
- Desktop hosts without a webcam cannot scan the answer QR: paste fallback, or recommend a phone as host?
