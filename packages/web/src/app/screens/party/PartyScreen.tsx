import { translate, translateLabel } from '@/i18n';
import { useEffect, useMemo, useState } from 'react';
import { Crown, Eye, Link, MessageCircle, Play, Shuffle, Timer, UserX, X } from 'lucide-react';
import { BOT_DIFFICULTIES, type BotDifficulty } from '@neonfall/core/engine/bots';
import { GAME_MODE_IDS, MAX_CHILL_LEVEL, MIN_CHILL_LEVEL, type GameModeId } from '@neonfall/core/engine/modes';
import { isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import { TACTICS_LENGTHS, type TacticsLength } from '@neonfall/core/engine/tactics';
import { supportsMatchGameMode } from '@neonfall/core/game';
import type { LobbyFeedbackPreset } from '@neonfall/core/net';
import {
  autoDispatch, DEFAULT_PARTY_BREAK, PARTY_BEST_OF, PARTY_BREAKS, PARTY_MIN_MEMBERS, PARTY_TEAMS, partyGamesFor, partyMatchMode, roundRobinAllowed, winsRequired,
  type PartyBestOf, type PartyBreak, type PartyCommand, type PartyFormat, type PartyGame, type PartyMatch, type PartySchedule,
  type PartySettings, type PartyTeams, type PartyView,
} from '@neonfall/core/net/party';
import { BOT_LABELS, LOBBY_FEEDBACK_LABELS, MODE_LABELS, TACTICS_LENGTH_LABELS } from '../../format';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { inviteUrl } from '../../platform/inviteLink';
import { FeedbackChooser } from '../online/FeedbackChooser';
import { TaggedName } from '../../account/gamerTagIdentity';
import type { PartySession } from '../../party/usePartySession';
import { cpuFill, entrantName, livePartyGames, memberName, myPartyGame, partyBreak, stages, stageTitle } from '../../party/partyView';
import styles from './PartyScreen.module.css';

const GAME_LABELS: Record<PartyGame, string> = {
  versus: 'Versus', war: 'War', powers: 'War with Powers', tactics: 'Tactics', teamWar: 'Team War',
  coop: 'Co-op', coopWide: 'Co-op Wide',
};
const TEAMS_LABELS: Record<PartyTeams, string> = { solo: 'Everyone for themselves', pairs: 'Pairs (Team War)', coop: 'Co-op teams' };
const FORMAT_LABELS: Record<PartyFormat, string> = { manual: 'Manual games', bracket: 'Bracket', roundRobin: 'Round robin' };
const SCHEDULE_LABELS: Record<PartySchedule, string> = { sequential: 'One game at a time', parallel: 'All games at once' };

function gameModesFor(settings: PartySettings): GameModeId[] {
  const matchMode = partyMatchMode(settings);
  if (matchMode === 'tactics') return [];
  return GAME_MODE_IDS.filter((mode) => isRoomGameMode(mode) && supportsMatchGameMode(matchMode, mode));
}

/** Keeps every combination coherent: teams decide the games on offer, the game decides the modes and seats. */
function coherent(next: PartySettings): PartySettings {
  const games = partyGamesFor(next.teams);
  const game = games.includes(next.game) ? next.game : games[0]!;
  const playersPerGame = next.teams === 'pairs' ? 4 : Math.min(6, Math.max(2, next.playersPerGame));
  const base: PartySettings = { teams: next.teams, game, gameMode: next.gameMode, playersPerGame, cpu: next.cpu };
  if (game === 'tactics') return { ...base, gameMode: 'marathon', tacticsLength: next.tacticsLength ?? 'standard' };
  const modes = gameModesFor(base);
  const gameMode = (modes.includes(next.gameMode) ? next.gameMode : 'marathon') as PartySettings['gameMode'];
  return { ...base, gameMode, ...(gameMode === 'chill' ? { chillLevel: next.chillLevel ?? 1 } : {}) };
}

/** Re-renders every quarter second while a countdown is shown. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function summary(settings: PartySettings): string {
  const parts = [translateLabel(GAME_LABELS[settings.game])];
  if (settings.game === 'tactics') parts.push(translateLabel(TACTICS_LENGTH_LABELS[settings.tacticsLength ?? 'standard']));
  else parts.push(translateLabel(MODE_LABELS[settings.gameMode]) +
    (settings.gameMode === 'chill' ? ` ${translate('Level {{level}}', { level: settings.chillLevel ?? 1 })}` : ''));
  parts.push(settings.teams === 'coop'
    ? translate('{{players}} per team', { players: settings.playersPerGame })
    : translate('{{players}} per game', { players: settings.playersPerGame }));
  return parts.join(' · ');
}

export interface PartyScreenProps {
  session: PartySession;
  /** The game room this page is connected to, if any. */
  roomCode: string | null;
  /** Game rooms this member left on purpose, which are not joined again automatically. */
  onPlay: (code: string) => void;
  onWatch: (code: string) => void;
  onLeave: () => void;
}

export function PartyScreen({ session, roomCode, onPlay, onWatch, onLeave }: PartyScreenProps) {
  const view = session.view;
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [saying, setSaying] = useState(false);
  const menuRef = useMenuNavigation({ id: 'party', onBack: onLeave });
  const run = (command: PartyCommand) => {
    setError(null);
    void session.command(command).then((message) => { if (message) setError(message); });
  };

  if (!view) {
    return (
      <MenuScreen ref={menuRef} className={styles.screen} onBack={onLeave} backLabel={translate('Leave party')}>
        <div className={styles.inner}>
          <h1 className={styles.title}>{translate('Party')}</h1>
          <p className={styles.help} role="status">{session.error ? translateLabel(session.error) : translate('Joining...')}</p>
        </div>
      </MenuScreen>
    );
  }

  const isHost = view.host === view.you;
  const event = view.event;
  const running = event?.status === 'running';
  const mine = myPartyGame(view);
  const live = livePartyGames(view);
  const feedback = new Map(view.feedback.map((entry) => [entry.member, entry.preset as LobbyFeedbackPreset]));

  const copy = () => {
    void navigator.clipboard?.writeText(inviteUrl(view.code)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    }).catch(() => setError('Copy failed.'));
  };

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onLeave} backLabel={translate(isHost ? 'Close party' : 'Leave party')}>
      <div className={styles.inner}>
      <h1 className={styles.title}>{translate('Party')}</h1>

      {/* Between games this is what everyone came back for, so it leads the lobby. */}
      <PartyBreakCard view={view} offsetMs={session.offsetMs} />

      <section className={styles.card} data-party-code>
        <span className={styles.label}>{translate('Party code')}</span>
        <span className={styles.code} data-party-code-value>{view.code}</span>
        <div className={styles.row}>
          <button type="button" className={styles.button} onClick={copy} data-pad-initial>
            <Link size={16} aria-hidden="true" />{translate(copied ? 'Invite link copied' : 'Copy invite link')}
          </button>
          <button type="button" className={styles.button} onClick={() => setSaying(true)} data-party-say>
            <MessageCircle size={16} aria-hidden="true" />{translate('Say')}
          </button>
        </div>
        <span className={styles.help}>{translate('Private party: share the code or link. Everyone plays with the same setup.')}</span>
      </section>

      {mine && <section className={`${styles.card} ${styles.mine}`} data-party-my-game>
        <span className={styles.label}>{translate('Your game is ready')}</span>
        {roomCode === mine.roomCode
          ? <span className={styles.help}>{translate('Waiting for the other players...')}</span>
          : <button type="button" className={`${styles.button} ${styles.primary}`} onClick={() => onPlay(mine.roomCode)}>
            <Play size={16} aria-hidden="true" />{translate('Play your game')}
          </button>}
      </section>}

      {(error ?? session.error) && <p className={styles.error} role="alert">{translateLabel(error ?? session.error ?? '')}</p>}

      {event && <PartyEventView view={view} roomCode={roomCode} live={live} offsetMs={session.offsetMs} onWatch={onWatch} onPlay={onPlay}
        onCancel={isHost && running ? () => run({ type: 'cancel' }) : undefined}
        onAddGame={isHost && running && event.format === 'manual' && view.settings.teams !== 'coop' ? (group) => run({ type: 'addGame', group }) : undefined} />}

      <PartyStandings view={view} />

      <section className={styles.card} data-party-members>
        <span className={styles.label}>{translate('Members {{members}} / {{max}}', { members: view.members.length, max: 50 })}</span>
        <ul className={styles.members}>
          {view.members.map((member) => <li key={member.id} className={member.online ? '' : styles.away}>
            {member.host && <Crown size={14} aria-label={translate('Host')} />}
            <span className={styles.name}><TaggedName name={member.name} {...(member.verified ? {} : { identity: 'guest' as const })} /></span>
            {!member.online && <span className={styles.tag}>{translate('Away')}</span>}
            {feedback.has(member.id) && <span className={styles.bubble}>{translateLabel(LOBBY_FEEDBACK_LABELS[feedback.get(member.id)!] ?? '')}</span>}
            {isHost && !member.host && <button type="button" className={styles.icon} aria-label={translate('Remove {{name}}', { name: member.name })}
              title={translate('Remove {{name}}', { name: member.name })} onClick={() => run({ type: 'kick', member: member.id })}>
              <UserX size={16} aria-hidden="true" /></button>}
          </li>)}
        </ul>
      </section>

      {isHost && !running
        ? <PartySetup view={view} onCommand={run} />
        : <section className={styles.card}><span className={styles.label}>{translate('Setup')}</span><span>{summary(view.settings)}</span></section>}
      </div>

      {saying && <FeedbackChooser allowed canSend onClose={() => setSaying(false)}
        onSend={(preset) => { run({ type: 'say', preset }); return true; }} />}
    </MenuScreen>
  );
}

function PartySetup({ view, onCommand }: { view: PartyView; onCommand: (command: PartyCommand) => void }) {
  const settings = view.settings;
  const [format, setFormat] = useState<PartyFormat>('manual');
  const [schedule, setSchedule] = useState<PartySchedule>('parallel');
  const [bestOf, setBestOf] = useState<PartyBestOf>(1);
  const [breakSeconds, setBreakSeconds] = useState<PartyBreak>(DEFAULT_PARTY_BREAK);
  const [groups, setGroups] = useState<string[][]>([]);
  const update = (patch: Partial<PartySettings>) => onCommand({ type: 'settings', settings: coherent({ ...settings, ...patch }) });
  const modes = gameModesFor(settings);
  const roundRobinOk = roundRobinAllowed(settings);
  const enough = view.members.length >= PARTY_MIN_MEMBERS;
  const assigned = new Map(groups.flatMap((group, index) => group.map((member) => [member, index] as const)));
  const coop = settings.teams === 'coop';
  // A co-op team can be one member (CPUs fill its well); every other game needs two.
  const validGroups = groups.filter((group) => group.length >= (coop ? 1 : 2));
  const canStart = format === 'manual'
    ? validGroups.length >= (coop ? 2 : 1)
    : enough && (format !== 'roundRobin' || roundRobinOk);
  const dispatch = () => setGroups(autoDispatch(view.members.map((member) => member.id), settings, Math.random));
  const move = (member: string, target: number) => {
    const next = groups.map((group) => group.filter((id) => id !== member));
    if (target >= 0) {
      while (next.length <= target) next.push([]);
      if (next[target]!.length < settings.playersPerGame) next[target]!.push(member);
    }
    setGroups(next.filter((group, index) => group.length > 0 || index < next.length - 1));
  };
  const start = () => onCommand({
    type: 'start',
    event: { format, schedule, bestOf, breakSeconds, ...(format === 'manual' ? { groups: validGroups } : {}) },
  });

  return <>
    <section className={styles.card} data-party-settings>
      <span className={styles.label}>{translate('Setup')}</span>
      <label className={styles.field}>{translate('Teams')}
        <select value={settings.teams} onChange={(event) => update({ teams: event.target.value as PartyTeams })}>
          {PARTY_TEAMS.map((teams) => <option key={teams} value={teams}>{translateLabel(TEAMS_LABELS[teams])}</option>)}
        </select>
      </label>
      {partyGamesFor(settings.teams).length > 1 && <label className={styles.field}>{translate('Match type')}
        <select value={settings.game} onChange={(event) => update({ game: event.target.value as PartyGame })}>
          {partyGamesFor(settings.teams).map((game) => <option key={game} value={game}>{translateLabel(GAME_LABELS[game])}</option>)}
        </select>
      </label>}
      {settings.game === 'tactics'
        ? <label className={styles.field}>{translate('Game length')}
          <select value={settings.tacticsLength ?? 'standard'} onChange={(event) => update({ tacticsLength: event.target.value as TacticsLength })}>
            {TACTICS_LENGTHS.map((length) => <option key={length} value={length}>{translateLabel(TACTICS_LENGTH_LABELS[length])}</option>)}
          </select>
        </label>
        : <label className={styles.field}>{translate('Game mode')}
          <select value={settings.gameMode} onChange={(event) => update({ gameMode: event.target.value as PartySettings['gameMode'] })}>
            {modes.map((mode) => <option key={mode} value={mode}>{translateLabel(MODE_LABELS[mode])}</option>)}
          </select>
        </label>}
      {settings.gameMode === 'chill' && settings.game !== 'tactics' && <label className={styles.field}>{translate('Chill level')}
        <select value={settings.chillLevel ?? 1} onChange={(event) => update({ chillLevel: Number(event.target.value) })}>
          {Array.from({ length: MAX_CHILL_LEVEL - MIN_CHILL_LEVEL + 1 }, (_, index) => index + MIN_CHILL_LEVEL)
            .map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </label>}
      {settings.teams !== 'pairs' && <label className={styles.field}>{translate(coop ? 'Players per team' : 'Players per game')}
        <select value={settings.playersPerGame} onChange={(event) => update({ playersPerGame: Number(event.target.value) })}>
          {[2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>}
      <label className={styles.field}>{translate('CPU fill')}
        <select value={settings.cpu} onChange={(event) => update({ cpu: event.target.value as BotDifficulty })}>
          {BOT_DIFFICULTIES.map((tier) => <option key={tier} value={tier}>{translateLabel(BOT_LABELS[tier])}</option>)}
        </select>
      </label>
      <span className={styles.help}>{translate('CPUs fill any game that is short of players, and cover anyone who is away.')}</span>
      {coop && <span className={styles.help}>{translate('Each co-op team plays its own well with the same pieces. The best team result wins: highest score, or fastest time in Sprint.')}</span>}
    </section>

    <section className={styles.card} data-party-event-setup>
      <span className={styles.label}>{translate('New event')}</span>
      <label className={styles.field}>{translate('Format')}
        <select value={format} onChange={(event) => setFormat(event.target.value as PartyFormat)}>
          <option value="manual">{translate('Manual games')}</option>
          <option value="bracket" disabled={!enough}>{translate('Bracket')}</option>
          <option value="roundRobin" disabled={!enough || !roundRobinOk}>{translate('Round robin')}</option>
        </select>
      </label>
      <label className={styles.field}>{translate('Schedule')}
        <select value={schedule} onChange={(event) => setSchedule(event.target.value as PartySchedule)}>
          <option value="sequential">{translate('One game at a time')}</option>
          <option value="parallel">{translate('All games at once')}</option>
        </select>
      </label>
      <label className={styles.field}>{translate('Games per matchup')}
        <select value={bestOf} onChange={(event) => setBestOf(Number(event.target.value) as PartyBestOf)}>
          {PARTY_BEST_OF.map((count) => <option key={count} value={count}>{translate('Best of {{games}}', { games: count })}</option>)}
        </select>
      </label>
      <label className={styles.field}>{translate('Break between games')}
        <select value={breakSeconds} onChange={(event) => setBreakSeconds(Number(event.target.value) as PartyBreak)}>
          {PARTY_BREAKS.map((seconds) => <option key={seconds} value={seconds}>{translate('{{seconds}} s', { seconds })}</option>)}
        </select>
      </label>
      {!enough && <span className={styles.help} data-party-format-hint>{translate('Bracket and round robin unlock at {{minimum}} members (now {{members}}). Invite more people with the code or link.', { minimum: PARTY_MIN_MEMBERS, members: view.members.length })}</span>}
      {enough && !roundRobinOk && <span className={styles.help} data-party-round-robin-hint>{translate('Round robin needs two sides per game: choose 2 players per game or pairs.')}</span>}

      {format === 'manual' && <div className={styles.groups} data-party-groups>
        <button type="button" className={styles.button} onClick={dispatch}><Shuffle size={16} aria-hidden="true" />{translate('Auto dispatch')}</button>
        <span className={styles.help}>{coop
          ? translate('Choose a team for each member. Every team plays at once and the best result wins.')
          : settings.teams === 'pairs'
            ? translate('Choose a game for each member. In each game the first two are one team.')
            : translate('Choose a game for each member, or let Auto dispatch fill them at random.')}</span>
        <ul className={styles.assignments}>
          {view.members.map((member) => <li key={member.id}>
            <span className={styles.name}>{member.name}</span>
            <select aria-label={translate('Game for {{name}}', { name: member.name })} value={assigned.get(member.id) ?? -1}
              onChange={(event) => move(member.id, Number(event.target.value))}>
              <option value={-1}>{translate('Sits out')}</option>
              {Array.from({ length: Math.max(groups.length + 1, 1) }, (_, index) => <option key={index} value={index}
                disabled={assigned.get(member.id) !== index && (groups[index]?.length ?? 0) >= settings.playersPerGame}>
                {coop ? translate('Team {{number}}', { number: index + 1 }) : translate('Game {{number}}', { number: index + 1 })}
              </option>)}
            </select>
          </li>)}
        </ul>
        {!coop && groups.some((group) => group.length === 1) && <span className={styles.help}>{translate('A game needs at least two members.')}</span>}
        {coop && validGroups.length === 1 && <span className={styles.help}>{translate('A score attack needs at least two teams.')}</span>}
      </div>}

      <button type="button" className={`${styles.button} ${styles.primary}`} disabled={!canStart} onClick={start} data-party-start>
        <Play size={16} aria-hidden="true" />{translate('Start event')}
      </button>
    </section>
  </>;
}

function matchStatus(current: PartyMatch, eventRunning: boolean, nextGameAt: number | undefined, offsetMs: number): string {
  if (current.bye) return translate('Bye');
  if (current.status === 'done') return translate('Done');
  if (!eventRunning) return translate('Cancelled');
  if (nextGameAt !== undefined) {
    return translate('Next game in {{seconds}} s', { seconds: Math.max(0, Math.ceil((nextGameAt - (Date.now() + offsetMs)) / 1000)) });
  }
  if (current.status === 'pending') return translate('Waiting for earlier games');
  if (current.status === 'ready') return translate('Up next');
  return translate('Playing game {{number}}', { number: current.games.length + 1 });
}

function PartyEventView({ view, roomCode, live, offsetMs, onWatch, onPlay, onCancel, onAddGame }: {
  view: PartyView; roomCode: string | null; live: Array<{ matchId: string; roomCode: string; side: number | null }>; offsetMs: number;
  onWatch: (code: string) => void; onPlay: (code: string) => void;
  onCancel: (() => void) | undefined; onAddGame: ((group: string[]) => void) | undefined;
}) {
  const event = view.event!;
  const mine = myPartyGame(view);
  const [adding, setAdding] = useState<string[] | null>(null);
  // One room per match, or one per side in co-op (keyed "match:side").
  const rooms = useMemo(() => new Map(live.map((entry) => [entry.side === null ? entry.matchId : `${entry.matchId}:${entry.side}`, entry.roomCode])), [live]);
  const coop = view.settings.teams === 'coop';
  const roomButton = (code: string | undefined, isMine: boolean) => code && code !== roomCode && (isMine
    ? <button type="button" className={styles.button} onClick={() => onPlay(code)}><Play size={16} aria-hidden="true" />{translate('Play')}</button>
    : <button type="button" className={styles.button} onClick={() => onWatch(code)} data-party-watch><Eye size={16} aria-hidden="true" />{translate('Watch')}</button>);
  const statusLabel = event.status === 'running' ? translate('Running') : event.status === 'finished' ? translate('Finished') : translate('Cancelled');
  const champion = event.champion !== undefined ? entrantName(view, event, event.champion) : null;
  return (
    <section className={styles.card} data-party-event>
      <span className={styles.label}>{translateLabel(FORMAT_LABELS[event.format])} · {statusLabel}</span>
      <span className={styles.help}>{translateLabel(SCHEDULE_LABELS[event.schedule])} · {translate('Best of {{games}}', { games: event.bestOf })}
        {event.bestOf > 1 ? ` (${translate('first to {{wins}}', { wins: winsRequired(event.bestOf) })})` : ''}
        {' · '}{translate('Break of {{seconds}} s between games', { seconds: event.breakSeconds })}</span>
      {champion && <p className={styles.champion} data-party-champion><Crown size={16} aria-hidden="true" />{translate('Champion: {{name}}', { name: champion })}</p>}
      {stages(event).map(({ stage, matches }) => {
        const title = stageTitle(event, stage);
        return <div key={stage} className={styles.stage}>
          <h3>{title.key === 'final' ? translate('Final')
            : title.key === 'game' ? (coop ? translate('Score attack') : translate('Game {{number}}', { number: title.number }))
              : translate('Round {{number}}', { number: title.number })}</h3>
          {matches.map((current) => {
            const code = rooms.get(current.id);
            const isMine = mine?.matchId === current.id;
            const fill = cpuFill(view, event, current);
            // Co-op: each team's result in the latest finished game.
            const lastGame = current.games.at(-1);
            const teamScore = (side: number) => lastGame?.seats.find((seat) => seat.side === side)?.score;
            return <div key={current.id} className={`${styles.match} ${isMine ? styles.mineMatch : ''}`} data-party-match={current.id}>
              <ol className={styles.sides}>
                {current.sides.map((side, index) => {
                  const sideMine = coop && side !== null && (event.entrants[side]?.members.includes(view.you) ?? false);
                  return <li key={index} className={`${current.status === 'done' && current.winner === index ? styles.winner : ''} ${coop ? styles.team : ''}`}>
                    <span>{entrantName(view, event, side) ?? translate('To be decided')}</span>
                    {coop && teamScore(index) !== undefined && <span className={styles.wins}>{teamScore(index)!.toLocaleString()}</span>}
                    {event.bestOf > 1 && side !== null && <span className={styles.wins}>{current.wins[index] ?? 0}</span>}
                    {coop && roomButton(rooms.get(`${current.id}:${index}`), sideMine)}
                  </li>;
                })}
                {fill > 0 && current.status !== 'done' && <li className={styles.cpu}>{translate('+ {{cpus}} CPU', { cpus: fill })}</li>}
              </ol>
              <div className={styles.matchFooter}>
                <span className={styles.status}>{matchStatus(current, event.status === 'running', event.nextGameAt[current.id], offsetMs)}</span>
                {!coop && roomButton(code, isMine)}
              </div>
            </div>;
          })}
        </div>;
      })}
      {onAddGame && adding === null && <button type="button" className={styles.button} onClick={() => setAdding([])} data-party-add-game>
        {translate('Add a game')}
      </button>}
      {onAddGame && adding !== null && <div className={styles.groups}>
        <span className={styles.label}>{translate('Add a game')}</span>
        <ul className={styles.assignments}>
          {view.members.map((member) => <li key={member.id}>
            <label className={styles.check}>
              <input type="checkbox" checked={adding.includes(member.id)}
                disabled={!adding.includes(member.id) && adding.length >= view.settings.playersPerGame}
                onChange={(input) => setAdding(input.target.checked ? [...adding, member.id] : adding.filter((id) => id !== member.id))} />
              {memberName(view, member.id)}
            </label>
          </li>)}
        </ul>
        <div className={styles.row}>
          <button type="button" className={styles.button} onClick={() => setAdding(null)}>{translate('Cancel')}</button>
          <button type="button" className={styles.button} disabled={adding.length < 2} onClick={() => { onAddGame(adding); setAdding(null); }}>
            {translate('Add game')}
          </button>
        </div>
      </div>}
      {onCancel && <button type="button" className={`${styles.button} ${styles.danger}`} onClick={onCancel} data-party-cancel>
        <X size={16} aria-hidden="true" />{translate('Cancel event')}
      </button>}
    </section>
  );
}

/** Between games everyone is back here: the countdown, the series score and how the last game went. */
function PartyBreakCard({ view, offsetMs }: { view: PartyView; offsetMs: number }) {
  const info = partyBreak(view);
  const now = useClock(info !== null);
  if (!info || !view.event) return null;
  const event = view.event;
  const current = info.match;
  const seconds = Math.max(0, Math.ceil((info.nextGameAt - (now + offsetMs)) / 1000));
  const last = current.games.at(-1);
  const coop = view.settings.teams === 'coop';
  const series = event.bestOf > 1;
  const lastScore = (side: number) => last?.seats.find((seat) => seat.side === side)?.score;
  const winner = last && last.winner !== null ? entrantName(view, event, current.sides[last.winner] ?? null) : null;
  return (
    <section className={`${styles.card} ${styles.break}`} data-party-break={current.id} aria-labelledby="party-break-title">
      <span className={styles.label} id="party-break-title"><Timer size={14} aria-hidden="true" />{translate(info.mine ? 'Your break' : 'Break')}</span>
      <p className={styles.countdown} role="timer" data-party-break-countdown>
        {seconds > 0 ? translate('Next game in {{seconds}} s', { seconds }) : translate('Starting soon')}
      </p>
      {series && <span className={styles.help}>{translate('Series score')} · {translate('Best of {{games}}', { games: event.bestOf })}</span>}
      <ol className={styles.scoreboard} data-party-series-score>
        {current.sides.map((side, index) => <li key={index} className={last?.winner === index ? styles.winner : ''}>
          <span className={styles.name}>{entrantName(view, event, side) ?? translate('To be decided')}</span>
          {coop && lastScore(index) !== undefined && <span className={styles.lastScore}>{lastScore(index)!.toLocaleString()}</span>}
          {series && <span className={styles.seriesWins}>{current.wins[index] ?? 0}</span>}
        </li>)}
      </ol>
      {last && <p className={styles.help} data-party-last-game>
        {winner ? translate('Last game: {{name}} won', { name: winner }) : translate('Last game: a draw, played again')}
      </p>}
    </section>
  );
}

function PartyStandings({ view }: { view: PartyView }) {
  if (view.standings.length === 0) return null;
  return (
    <section className={styles.card} data-party-standings>
      <span className={styles.label}>{translate('Party leaderboard')}</span>
      <table className={styles.table}>
        <thead><tr>
          <th scope="col">#</th><th scope="col">{translate('Player')}</th>
          <th scope="col">{translate('W')}</th><th scope="col">{translate('L')}</th><th scope="col">{translate('Score')}</th>
        </tr></thead>
        <tbody>
          {view.standings.map((row, index) => <tr key={row.member} className={row.member === view.you ? styles.you : ''}>
            <td>{index + 1}</td>
            <td className={styles.name}>{memberName(view, row.member)}</td>
            <td>{row.wins}</td><td>{row.losses}</td><td>{row.score.toLocaleString()}</td>
          </tr>)}
        </tbody>
      </table>
    </section>
  );
}
