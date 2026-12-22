import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Eye, Play, RefreshCw, Swords, Trophy } from 'lucide-react';
import {
  TOURNAMENT_BEST_OF, TOURNAMENT_EMPTY,
  type RoomJoinRole, type TournamentCatalog, type TournamentMatchView, type TournamentMe, type TournamentRankingPage,
  type TournamentSummary, type TournamentView,
} from '@neonfall/core/net';
import { accountStore } from '@/net/account';
import { getConnectivity, subscribeConnectivity } from '@/net/connectivity';
import {
  fetchTournamentCatalog, fetchTournamentMe, fetchTournamentRanking, fetchTournamentView, writeTournamentRegistration,
} from '@/net/tournaments';
import { loadShards, type Shard } from '@/net/shards';
import { MenuScreen } from '../../menu/MenuScreen';
import { MenuHeader } from '../../menu/MenuHeader';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import type { RemoteRoom } from '../online/useRemoteRoom';
import {
  autoJoinCode, formatClock, formatCountdown, meText, pickTournament, roundLabel, statusLabel, tournamentLocation,
} from './tournamentText';
import type { TournamentReplaySelection } from './TournamentReplayScreen';
import { useStartTicks } from './useStartTicks';
import styles from './TournamentScreen.module.css';

const LIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 15_000;
const FAILURE_RETRY_MS = 3_000;

// Survives the unmount while a game fills the screen, so leaving a match never pulls the player back in.
const joinedRooms = new Set<string>();
// The screen unmounts while a match fills it; returning shows the same tournament, even once it is over.
let rememberedTournament: string | null = null;

function usePolling<Value>(load: (signal: AbortSignal) => Promise<Value | null>, intervalMs: number | null, key: string): {
  value: Value | null; failed: boolean; refresh: () => void;
} {
  const [value, setValue] = useState<Value | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshes, setRefreshes] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    setValue(null);
    setFailed(false);
  }, [key]);
  useEffect(() => {
    if (intervalMs === null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    const update = async () => {
      if (pending || controller.signal.aborted || document.hidden) return;
      pending = true;
      const next = await loader.current(controller.signal);
      pending = false;
      if (controller.signal.aborted) return;
      if (next !== null) setValue(next);
      setFailed(next === null);
      // A busy or briefly unreachable server is retried soon rather than after a whole idle interval.
      timer = setTimeout(() => { void update(); }, next === null ? Math.min(intervalMs, FAILURE_RETRY_MS) : intervalMs);
    };
    const onVisible = () => { if (!document.hidden) void update(); };
    document.addEventListener('visibilitychange', onVisible);
    void update();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [intervalMs, key, refreshes]);
  return { value, failed, refresh: () => setRefreshes((count) => count + 1) };
}

export function TournamentScreen({ remote, onBack, onJoin, onReplay }: {
  remote: RemoteRoom;
  onBack: () => void;
  onJoin: (code: string, role: RoomJoinRole) => void;
  onReplay: (selection: TournamentReplaySelection) => void;
}) {
  const { account } = useSyncExternalStore(accountStore.subscribe, accountStore.getSnapshot);
  const network = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(() => rememberedTournament);
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [meOverride, setMeOverride] = useState<TournamentMe | null>(null);
  const menuRef = useMenuNavigation({ id: 'tournament', onBack });

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const serverNow = now + offset;

  const catalog = usePolling<TournamentCatalog>(async (signal) => {
    const next = await fetchTournamentCatalog({ signal });
    if (next) setOffset(next.serverNow - Date.now());
    return next;
  }, network.mode === 'online' ? IDLE_POLL_MS : null, `catalog:${network.mode}`);
  const shardMap = usePolling<Shard[]>(async () => {
    try { return await loadShards(); } catch { return null; }
  }, network.mode === 'online' ? IDLE_POLL_MS : null, `shards:${network.mode}`);

  const listed: TournamentSummary | null = catalog.value?.tournaments.find((summary) => summary.id === selectedId) ??
    pickTournament(catalog.value, serverNow);
  const listedId = listed?.id ?? null;
  useEffect(() => { if (listedId) rememberedTournament = listedId; }, [listedId]);
  const selectedKey = listed ? `${listed.id}:${listed.hostShard}` : 'none';

  const view = usePolling<TournamentView>((signal) => listed
    ? fetchTournamentView(listed.id, listed.hostShard, { signal }) : Promise.resolve(null),
  listed && network.mode === 'online'
    ? (listed.status === 'registration' || listed.status === 'running' ? LIVE_POLL_MS : IDLE_POLL_MS) : null, selectedKey);
  // The view refreshes every few seconds while the catalog idles, so it has the current status.
  const selected = listed && view.value?.summary.id === listed.id ? view.value.summary : listed;
  useStartTicks(selected && (selected.status === 'registration' || selected.status === 'running')
    ? Math.ceil((selected.startsAt - serverNow) / 1000) : null);

  const meKey = `${selectedKey}:${account?.sessionId ?? 'guest'}`;
  const polledMe = usePolling<TournamentMe>((signal) => selected && account
    ? fetchTournamentMe(selected.id, selected.hostShard, account, { signal }) : Promise.resolve(null),
  selected && account && network.mode === 'online' && selected.status !== 'scheduled' ? LIVE_POLL_MS : null, meKey);
  useEffect(() => setMeOverride(null), [polledMe.value, meKey]);
  const me = meOverride ?? polledMe.value;

  const ranking = usePolling<TournamentRankingPage>((signal) =>
    fetchTournamentRanking({ signal, ...(account ? { account } : {}) }),
  network.mode === 'online' ? 60_000 : null, `ranking:${account?.sessionId ?? 'guest'}:${selected?.status}`);

  const roomCode = remote.room?.tournament ? remote.room.code : null;
  useEffect(() => {
    if (roomCode) joinedRooms.add(roomCode);
  }, [roomCode]);
  useEffect(() => {
    const code = autoJoinCode(me, roomCode, joinedRooms);
    if (!code || remote.joining || !account) return;
    joinedRooms.add(code);
    onJoin(code, 'player');
  }, [me, roomCode, remote.joining, account, onJoin]);

  const write = async (action: 'register' | 'unregister') => {
    if (!selected || !account || writing) return;
    setWriting(true);
    setWriteError(null);
    const result = await writeTournamentRegistration(action, selected.id, selected.hostShard, account);
    setWriting(false);
    if (result.state === 'ok') {
      setMeOverride(result.me);
      view.refresh();
      catalog.refresh();
    } else if (result.state === 'closed') setWriteError('Registration is closed.');
    else if (result.state !== 'cancelled') setWriteError('Tournaments are unavailable right now.');
  };

  const entrantName = (players: TournamentMatchView['players'], side: 0 | 1): string => {
    const index = players[side];
    if (index === TOURNAMENT_EMPTY) return translate('Bye');
    if (index === null || index === undefined) return translate('To be decided');
    return view.value?.entrants[index]?.name ?? '?';
  };

  const rounds = view.value?.summary.rounds ?? 0;
  const matchesByRound = Array.from({ length: rounds }, (_, index) =>
    (view.value?.matches ?? []).filter((match) => match.round === index + 1));
  const live = (selected?.live ?? []);
  const room = remote.room?.tournament ? remote.room : null;
  const final = view.value?.matches.find((match) => match.round === rounds && match.replays?.length);

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onBack(); } }}>
      <div className={styles.inner}>
        <MenuHeader title={<><Trophy size={24} aria-hidden="true" />{translate('Tournament')}</>}>
          {network.mode === 'online' && <p className={styles.identity}>{account?.leaderboardName ?? network.name}</p>}
        </MenuHeader>

        {!catalog.value && !catalog.failed && <p className={styles.note}>{translate('Loading tournaments…')}</p>}
        {catalog.failed && !catalog.value && <div className={styles.error} role="status">
          <span>{translate('Tournaments are unavailable right now.')}</span>
          <button type="button" aria-label={translate('Refresh tournaments')} title={translate('Refresh tournaments')} onClick={catalog.refresh}>
            <RefreshCw size={18} aria-hidden="true" />
          </button>
        </div>}

        {catalog.value && <div className={styles.slots} role="group" aria-label={translate('Tournament time')}>
          {catalog.value.tournaments.slice(0, 4).map((summary) => {
            const location = tournamentLocation(shardMap.value?.find((shard) => shard.id === summary.hostShard)?.region, summary.hostShard);
            return <button key={summary.id} type="button" data-tournament-id={summary.id} aria-pressed={summary.id === selected?.id}
              data-pad-initial={summary.id === selected?.id || undefined}
              aria-label={`${translate('Tournament at {{time}}', { time: formatClock(summary.startsAt) })} · ${location}`}
              onClick={() => setSelectedId(summary.id)}>
              <span>{formatClock(summary.startsAt)}</span>
              <small className={styles.location}>{location}</small>
              <small>{statusLabel(summary)}</small>
            </button>;
          })}
        </div>}

        {selected && <section className={styles.card} aria-label={translate('Tournament')} data-tournament-status={selected.status}>
          <p className={styles.headline}>
            {selected.status === 'scheduled' && translate('Registration opens in {{time}}', { time: formatCountdown(selected.registrationOpensAt - serverNow) })}
            {selected.status === 'registration' && translate('Starts in {{time}}', { time: formatCountdown(selected.startsAt - serverNow) })}
            {selected.status === 'running' && roundLabel(selected.currentRound || 1, selected.rounds || 1)}
            {selected.status === 'finished' && (selected.champion ? translate('Champion: {{name}}', { name: selected.champion }) : translate('The tournament is over.'))}
            {selected.status === 'cancelled' && translate('Not enough players checked in. The tournament was cancelled.')}
          </p>
          <p className={styles.note}>{translate('Players: {{count}}/{{max}}', { count: selected.entrants, max: selected.maxEntrants })}</p>
          {(selected.status === 'registration' || selected.status === 'running') && (view.failed || (account && polledMe.failed)) &&
            <p className={styles.errorText} role="status" data-tournament-restarting>
              {translate('The tournament server is restarting. Your match will resume here automatically.')}
            </p>}
          {account ? <>
            {me && <p className={styles.me} role="status" data-tournament-me={me.state}>{meText(me)}</p>}
            {me && <p className={styles.note}>{translate('Your rating: {{rating}}', { rating: me.rating })}</p>}
            {selected.status === 'registration' && <button type="button" className={styles.primary} data-tournament-register
              disabled={writing || !me} onClick={() => { void write(me?.state === 'registered' ? 'unregister' : 'register'); }}>
              {me?.state === 'registered' ? translate('Withdraw') : translate('Register')}
            </button>}
            {me?.roomCode && (me.state === 'ready' || me.state === 'playing') && me.roomCode !== roomCode &&
              <button type="button" className={styles.primary} data-tournament-join disabled={remote.joining}
                onClick={() => onJoin(me.roomCode!, 'player')}><Swords size={18} aria-hidden="true" />{translate('Join match')}</button>}
          </> : <p className={styles.note}>{translate('Sign in on the main screen to register.')}</p>}
          {writeError && <p className={styles.errorText} role="status">{translateLabel(writeError)}</p>}
        </section>}

        {room?.tournament && <section className={styles.card} aria-label={translate('Match')} data-tournament-room={room.code}>
          <p className={styles.headline}>{roundLabel(room.tournament.round, room.tournament.rounds)}</p>
          <p className={styles.note}>{translate('Games won: {{first}} to {{second}}', {
            first: room.tournament.wins[0] ?? 0, second: room.tournament.wins[1] ?? 0,
          })} · {translate('Best of {{count}}', { count: TOURNAMENT_BEST_OF })}</p>
          <p className={styles.me} role="status">
            {room.tournament.finished ? translate('Match over')
              : room.tournament.nextGameAt !== undefined && room.tournament.nextGameAt > serverNow
                ? translate('Next game in {{seconds}} s', { seconds: Math.ceil((room.tournament.nextGameAt - serverNow) / 1000) })
                : room.players.some((player) => player.id === remote.localPlayerId && !player.spectator)
                  ? translate('Waiting for your opponent to join…') : translate('Waiting for the players…')}
          </p>
          <button type="button" className={styles.secondary} onClick={() => remote.leave()}>{translate('Leave match')}</button>
        </section>}

        {live.length > 0 && <section className={styles.card} aria-label={translate('Live matches')}>
          <h2 className={styles.heading}>{translate('Live matches')}</h2>
          {live.map((match) => (
            <button key={match.matchId} type="button" className={styles.secondary} data-tournament-watch={match.matchId}
              disabled={remote.joining || roomCode === match.roomCode}
              aria-label={translate('Watch {{first}} against {{second}}', { first: match.names[0] ?? '?', second: match.names[1] ?? '?' })}
              onClick={() => onJoin(match.roomCode, 'spectator')}>
              <Eye size={18} aria-hidden="true" />{roundLabel(match.round, rounds || match.round)}: {match.names[0]} – {match.names[1]}
            </button>
          ))}
          <p className={styles.note}>{translate('Anyone can watch the semifinals and final.')}</p>
        </section>}

        {selected && final?.replays && <section className={styles.card} aria-label={translate('Final replays')}>
          <h2 className={styles.heading}>{translate('Final replays')}</h2>
          {final.replays.map((game) => (
            <button key={game} type="button" className={styles.secondary} data-tournament-replay={game}
              onClick={() => onReplay({ tournamentId: selected.id, hostShard: selected.hostShard, matchId: final.id, game })}>
              <Play size={18} aria-hidden="true" />{translate('Watch game {{number}}', { number: game + 1 })}
            </button>
          ))}
        </section>}

        {view.value && view.value.matches.length > 0 && <section className={styles.card} aria-label={translate('Bracket')}>
          <h2 className={styles.heading}>{translate('Bracket')}</h2>
          <div className={styles.bracket} data-pad-scroll tabIndex={0}>
            {matchesByRound.map((matches, index) => (
              <div key={index} className={styles.round}>
                <h3>{roundLabel(index + 1, rounds)}</h3>
                {matches.map((match) => (
                  <div key={match.id} className={styles.match} data-tournament-match={match.id} data-status={match.status}>
                    {([0, 1] as const).map((side) => (
                      <span key={side} className={match.winner === side ? styles.winner : undefined}>
                        {entrantName(match.players, side)}<b>{match.status === 'pending' || match.end === 'bye' ? '' : match.wins[side]}</b>
                      </span>
                    ))}
                    {match.end === 'walkover' && <small>{translate('Walkover')}</small>}
                    {match.end === 'noShow' && <small>{translate('No show')}</small>}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>}

        {view.value && view.value.matches.length === 0 && view.value.entrants.length > 0 && <section className={styles.card} aria-label={translate('Entrants')}>
          <h2 className={styles.heading}>{translate('Entrants')}</h2>
          <ol className={styles.list} data-pad-scroll tabIndex={0}>
            {view.value.entrants.map((entrant) => (
              <li key={`${entrant.seed}:${entrant.name}`}>
                <span>{entrant.seed}. {entrant.name}</span>
                <span>{entrant.rating}{' '}<small>{translate(entrant.checkedIn ? 'Checked in' : 'Not checked in')}</small></span>
              </li>
            ))}
          </ol>
        </section>}

        {ranking.value && <section className={styles.card} aria-label={translate('Ranking')}>
          <h2 className={styles.heading}>{translate('Ranking')}</h2>
          {ranking.value.entries.length === 0 ? <p className={styles.note}>{translate('No rated players yet.')}</p> :
            <ol className={styles.list} data-pad-scroll tabIndex={0} data-tournament-ranking>
              {[...ranking.value.entries.slice(0, 20), ...(ranking.value.own && ranking.value.own.rank > 20 ? [ranking.value.own] : [])]
                .map((entry) => (
                  <li key={`${entry.rank}:${entry.name}`} className={entry.isMine ? styles.mine : undefined}>
                    <span>{entry.rank}. {entry.name}</span>
                    <span>{entry.rating}{entry.titles > 0 && <>{' '}<Trophy size={12} aria-label={translate('Titles')} />{entry.titles}</>}</span>
                  </li>
                ))}
            </ol>}
        </section>}

        <p className={styles.rules}>{translate('Every day at 18:00 and 22:00 in JST, UTC and fixed EST. Register in the 15 minutes before each start and keep this screen open so you are checked in. Matches are best of three 5-minute War games; the last player standing wins a game, otherwise the higher score. Winners advance, and every played match changes your rating, which also seeds the next bracket.')}</p>
      </div>
    </MenuScreen>
  );
}
