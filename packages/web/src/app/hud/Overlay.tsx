import { translate, translateLabel, type MessageKey } from '@/i18n';
import { useEffect, useRef, useState } from 'react';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import type { ArchitectSnapshot } from '@neonfall/core/engine/architect';
import type { MatchMode, MatchOutcome } from '@neonfall/core/game';
import type { DailyRankedEntry, LeaderboardScope } from '@neonfall/core/net';
import type { InputSettings } from '@/input/settings';
import { chillCategoryLabel, chillOwnerLabel, formatScore, modeLabel, LEADERBOARD_SCOPE_LABELS, MODE_LABELS } from '../format';
import type { ChillResult } from '../chill/useChillRecord';
import type { BestRecord } from '../persistence';
import { useMatchStore, type BoardHud } from '../store';
import { useMenuNavigation } from '../menu/useMenuNavigation';
import { ResultsCards } from './ResultsCards';
import { ArchitectDetails, ArchitectPanel, ArchitectSummary } from './ArchitectPanel';
import { LeaderboardIndicator } from '../scores/LeaderboardIndicator';
import type { LeaderboardEligibility } from '../scores/leaderboardEligibility';
import { useShardWaking } from '../menu/ShardWakeNotice';
import styles from './Overlay.module.css';

export function GameStartupOverlay({ error, onRetry, onQuit, onPlayUnranked }: {
  error: string | null;
  onRetry: () => void;
  onQuit: () => void;
  /** Offered when the leaderboard server could not start a ranked run. */
  onPlayUnranked?: () => void;
}) {
  const ranked = onPlayUnranked !== undefined;
  const waking = useShardWaking();
  // Always offer Retry first, so a remembered choice cannot start an unranked game by accident.
  const menuRef = useMenuNavigation({ id: 'game-startup', priority: 20, onBack: onQuit, restoreFocus: !ranked });
  return (
    <div ref={menuRef} className={styles.backdrop}>
      <div className={styles.card}>
        <h2 className={styles.title}>{ranked ? translate('Leaderboard unavailable') : error ? translate('Game unavailable') : translate('Starting game')}</h2>
        <p className={styles.subtitle} role={ranked || error ? 'alert' : 'status'} {...(!ranked && !error && waking ? { 'data-shard-waking': '' } : {})}>
          {ranked ? translate("Couldn't reach the leaderboard server. Retry, or play this game unranked.")
            : error ? translate('{{error}} Try again, or return to the menu.', { error: translateLabel(error) })
              : waking ? translate('Waking the server…') : translate('Waiting for the game to load...')}
        </p>
        <div className={styles.actions}>
          {(ranked || error) && <button type="button" data-pad-initial className={styles.button} onClick={onRetry}>{translate(ranked ? 'Retry' : 'Try again')}</button>}
          {ranked && <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onPlayUnranked}>{translate('Play unranked')}</button>}
          <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onQuit}>{translate(ranked ? 'Back' : 'Quit to menu')}</button>
        </div>
      </div>
    </div>
  );
}

interface AudioSettingsProps {
  settings: InputSettings;
  onSettingsChange: (settings: InputSettings) => void;
}

export function AudioSettings({ settings, onSettingsChange, prefix }: AudioSettingsProps & { prefix: string }) {
  return (
    <div className={styles.audioSettings}>
      {([{ key: 'music', label: 'Music' }, { key: 'sound', label: 'Sound effects' }] as const).map(({ key, label }) => (
        <label key={key} className={styles.audioRow}>
          <span>{translateLabel(label)}</span>
          <span className={styles.audioToggle}>
            <input id={`${prefix}-${key}`} type="checkbox" role="switch" checked={settings[key]} onChange={(event) => onSettingsChange({ ...settings, [key]: event.currentTarget.checked })} />
            <span className={styles.audioTrack} aria-hidden="true" />
          </span>
        </label>
      ))}
    </div>
  );
}

function BlockGeometryDetails({ blockGeometry }: { blockGeometry: BlockGeometry }) {
  return <p className={styles.subtitle}>
    {translate('Blocks')}: {translate(blockGeometry === 'projected3d' ? 'Projected 3D' : '2D')}
  </p>;
}

export function OnlineMenuOverlay({ onClose, onLeave, onSay, settings, onSettingsChange, spectator, chillLevel, blockGeometry, eligibility = null, architectBoards }: AudioSettingsProps & {
  onClose: () => void;
  onLeave: () => void;
  /** Opens the room's Say presets; only offered where the room accepts them. */
  onSay?: () => void;
  spectator: boolean;
  chillLevel?: number;
  blockGeometry?: BlockGeometry;
  eligibility?: LeaderboardEligibility | null;
  architectBoards?: readonly BoardHud[];
}) {
  const menuRef = useMenuNavigation({ id: 'online-menu', priority: 20, onBack: onClose, onMenu: onClose });
  return (
    <div ref={menuRef} className={styles.backdrop}>
      <div className={styles.card}>
        <h2 className={styles.title} data-leaderboard-anchor aria-describedby={eligibility ? 'online-menu-eligibility' : undefined}>{translate('Match menu')}<LeaderboardIndicator eligibility={eligibility} id="online-menu-eligibility" />
        </h2>
        {chillLevel !== undefined && <p className={styles.subtitle}>{translate('Chill')} | {translate('Level {{level}}', { level: chillLevel })}</p>}
        {blockGeometry && <BlockGeometryDetails blockGeometry={blockGeometry} />}
        <p className={styles.subtitle}>{translate('The match continues while this menu is open.')}</p>
        {architectBoards && <ArchitectDetails boards={architectBoards} />}
        <AudioSettings settings={settings} onSettingsChange={onSettingsChange} prefix="online" />
        <div className={styles.actions}>
          <button type="button" data-pad-initial className={styles.button} onClick={onClose}>
            {spectator ? translate('Back to watching') : translate('Back to match')}
          </button>
          {onSay && (
            <button type="button" className={`${styles.button} ${styles.secondary}`} data-online-say
              aria-haspopup="dialog" onClick={onSay}>{translate('Say')}</button>
          )}
          <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onLeave}>
            {spectator ? translate('Stop watching') : translate('Leave match')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ReplayMenuOverlay({ onClose, onExit, settings, onSettingsChange, architectBoards }: AudioSettingsProps & {
  onClose: () => void;
  onExit: () => void;
  architectBoards: readonly BoardHud[];
}) {
  const menuRef = useMenuNavigation({ id: 'replay-menu', priority: 20, onBack: onClose, onMenu: onClose });
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuRef.current?.contains(document.activeElement)) closeButton.current?.focus();
  }, [menuRef]);
  return (
    <div ref={menuRef} className={`${styles.backdrop} ${styles.replayMenu}`} data-testid="replay-menu">
      <div className={styles.card}>
        <h2 className={styles.title}>{translate('Replay')}</h2>
        <p className={styles.subtitle}>{translate('The clock is stopped.')}</p>
        <ArchitectDetails boards={architectBoards} />
        <AudioSettings settings={settings} onSettingsChange={onSettingsChange} prefix="replay" />
        <div className={styles.actions}>
          <button ref={closeButton} type="button" data-pad-initial data-replay-menu-close className={styles.button} onClick={onClose}>{translate('Back to replay')}</button>
          <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onExit}>{translate('Exit replay')}</button>
        </div>
      </div>
    </div>
  );
}

export function PauseOverlay({ onResume, onQuit, onRestart, note, settings, onSettingsChange, dailyLabel, chillLevel, blockGeometry, solo = false, eligibility = null, architect, architectBoards }: AudioSettingsProps & {
  onResume: () => void;
  onQuit: () => void;
  onRestart?: () => void;
  note?: string;
  dailyLabel?: string;
  chillLevel?: number;
  blockGeometry?: BlockGeometry;
  solo?: boolean;
  eligibility?: LeaderboardEligibility | null;
  architect?: ArchitectSnapshot;
  architectBoards?: readonly BoardHud[];
}) {
  const menuRef = useMenuNavigation({ id: 'pause', priority: 20, onBack: onResume, onMenu: onResume });
  return (
    <div ref={menuRef} className={styles.backdrop}>
      <div className={styles.card}>
        <h2 className={styles.title} data-leaderboard-anchor aria-describedby={eligibility ? 'pause-eligibility' : undefined}>{translate('Paused')}<LeaderboardIndicator eligibility={eligibility} id="pause-eligibility" />
        </h2>
        {chillLevel !== undefined && <p className={styles.subtitle}>{modeLabel('chill', solo)} | {translate('Level {{level}}', { level: chillLevel })}</p>}
        {blockGeometry && <BlockGeometryDetails blockGeometry={blockGeometry} />}
        <p className={styles.subtitle}>{translate('The clock is stopped.')}</p>
        {note && <p className={styles.subtitle}>{note}</p>}
        {dailyLabel && <p className={styles.subtitle}>{dailyLabel}</p>}
        {architectBoards ? <ArchitectDetails boards={architectBoards} /> : architect && <ArchitectPanel architect={architect} diagram />}
        <AudioSettings settings={settings} onSettingsChange={onSettingsChange} prefix="pause" />
        <div className={styles.actions}>
          <button type="button" data-pad-initial className={styles.button} onClick={onResume}>{translate('Resume')}</button>
          {onRestart && <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onRestart}>{translate('Restart')}</button>}
          <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onQuit}>{translate('Quit to menu')}</button>
        </div>
      </div>
    </div>
  );
}

/**
 * The moment between deciding to play and playing. Deliberately not the pause backdrop:
 * that dims the well to near black, and the whole point here is to read the stack before
 * the piece starts falling again.
 */
export function ResumeCountdown({ seconds }: { seconds: number }) {
  // Captured on mount, so the announcement is made once rather than once per number.
  const [announced] = useState(seconds);

  return (
    <div className={styles.countdown}>
      {/* A live region tracking every number would read "3 2 1" over the top of itself. */}
      <p className={styles.srOnly} role="status">
        {translate('playBegins', { count: announced })}
      </p>
      <span className={styles.countdownDigit} key={seconds} aria-hidden="true">
        {seconds}
      </span>
    </div>
  );
}

export function LeaveOverlay({ onLeave, onStay, substitution = false, recovery = null }: {
  onLeave: () => void;
  onStay: () => void;
  substitution?: boolean;
  recovery?: 'player' | 'spectator' | null;
}) {
  const menuRef = useMenuNavigation({ id: 'leave', priority: 20, onBack: onStay, onMenu: onStay });
  return (
    <div ref={menuRef} className={styles.backdrop}>
      <div className={styles.card}>
        <h2 className={styles.title}>{translate('Leave the match?')}</h2>
        <p className={styles.subtitle}>{translate('The others play on without you.')}</p>
        {substitution && <p className={styles.subtitle}>{translate('A Normal CPU covers your piece after five seconds. This round will be unranked.')}</p>}
        {recovery === 'player' && <p className={styles.subtitle}>{translate('Rejoin from Online Play in this browser while the room remains open. The last human leaving closes the room.')}</p>}
        {recovery === 'spectator' && <p className={styles.subtitle}>{translate('You can watch again with the room code while it remains open. The last human leaving closes the room.')}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={onStay}>{translate('Keep playing')}</button>
          <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onLeave}>{translate('Leave')}</button>
        </div>
      </div>
    </div>
  );
}

const MATCH_TITLES: Record<MatchMode, string> = {
  solo: 'Game over',
  coop: 'Run over',
  versus: 'Match over',
  versusWar: 'Match over',
  teamWar: 'Match over',
};

/** Why a finished game offers no replay: local recording caps, or what an online page could keep. */
export type ReplayUnavailable = 'limit' | 'missing' | 'memory' | 'unreceived';

const REPLAY_UNAVAILABLE: Record<ReplayUnavailable, MessageKey> = {
  limit: 'Replay unavailable: this game exceeded 60 minutes or 120,000 input frames.',
  missing: 'The replay could not be recorded.',
  memory: 'Replay unavailable: this game was too long to keep on this device.',
  unreceived: 'Replay unavailable: this device did not receive this game.',
};

interface MatchOverProps {
  architect?: ArchitectSnapshot;
  architectBoards?: readonly BoardHud[];
  onWatchReplay?: (() => void) | null;
  replayError?: ReplayUnavailable;
  /** Coming back from that replay, Replay takes focus instead of the score. */
  focusReplay?: boolean;
  eligibility?: LeaderboardEligibility | null;
  scoreScope?: LeaderboardScope | null;
  scoreSource?: 'local' | 'online';
  botAssisted?: boolean;
  chillLevel?: number;
  blockGeometry?: BlockGeometry;
  chillResult?: ChillResult | null;
  dailyDate?: string;
  dailyBest?: DailyRankedEntry | null;
  scoreStatus?: string | null;
  mode: GameModeId;
  matchMode: MatchMode;
  outcome: MatchOutcome;
  solo: boolean;
  best: BestRecord | null;
  isRecord: boolean;
  /** World rank, once a submission has been accepted. Absent offline, which is fine. */
  rank?: number | null;
  onRestart: () => void;
  /** Omitted when it would only repeat the primary action, as an online room does. */
  onQuit?: () => void;
  /** Online rooms cannot replay in place, so the primary action changes. */
  restartLabel?: string;
  restartDisabled?: boolean;
}

export function MatchOverOverlay(props: MatchOverProps) {
  const { outcome, matchMode, mode, solo } = props;
  const coop = matchMode === 'coop';
  const teamWar = matchMode === 'teamWar';
  const localPlayerId = useMatchStore((state) => state.localPlayerId);
  const [reviewing, setReviewing] = useState(false);
  const [activePlayer, setActivePlayer] = useState(0);
  const replayButton = useRef<HTMLButtonElement>(null);
  const menuRef = useMenuNavigation({
    id: reviewing ? 'review' : 'results',
    priority: 20,
    // A match ends under the player's own drop presses, so focus starts on the score rather than
    // on a control, and a previous game's remembered button cannot restart this one.
    restoreFocus: reviewing,
    onBack: () => reviewing ? setReviewing(false) : (props.onQuit ?? props.onRestart)(),
    onAction: (action, element) => {
      if (!element?.hasAttribute('data-results-scroll') || (action !== 'left' && action !== 'right')) return false;
      setActivePlayer((index) => Math.max(0, Math.min(outcome.results.length - 1, index + (action === 'left' ? -1 : 1))));
      return true;
    },
  });

  // The renderer reads this to drop the KO veil covering every finished board.
  useEffect(() => {
    useMatchStore.setState({ reviewing });
    return () => useMatchStore.setState({ reviewing: false });
  }, [reviewing]);

  const focusReplay = props.focusReplay === true;
  useEffect(() => {
    const button = replayButton.current;
    if (!focusReplay || !button || button.disabled) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') button.dataset.padFocus = 'true';
    button.focus({ preventScroll: true });
    // Short landscape screens scroll the results card; the returning control must be on screen.
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focusReplay]);

  if (reviewing) {
    return (
      <div ref={menuRef}>
      <button
        type="button"
        className={styles.resultsButton}
        onClick={() => setReviewing(false)}
      >{translate('Results')}</button>
      </div>
    );
  }

  return (
    <div ref={menuRef} className={`${styles.backdrop} ${styles.resultsBackdrop}`}>
      <div
        className={`${styles.card} ${styles.resultsCard}`}
        style={{ width: 'min(28rem, calc(100vw - 1rem))' }}
      >
        <MatchResultHeading {...props} />
        <MatchResultRecords {...props} />
        {mode === 'architect' && (props.architectBoards
          ? <ArchitectDetails boards={props.architectBoards} summary />
          : props.architect && <ArchitectSummary architect={props.architect} />)}

        {teamWar && <dl className={styles.teamResults} aria-label={translate('Team results')}>
          {outcome.teams?.map((team) => <div key={team.boardId}>
            <dt className={team.boardId === outcome.winnerTeamId ? styles.record : undefined}>{translateLabel(team.name)}</dt>
            <dd>{formatScore(team.stats.score)}</dd>
            <dd>{translate('lineCount', { count: team.stats.lines })}</dd>
          </div>)}
        </dl>}

        {coop && (
          <p className={styles.resultsHint}>{translate('Score, lines and pieces are individual contributions. Clear counts are shared by the team.')}</p>
        )}
        {props.blockGeometry && <BlockGeometryDetails blockGeometry={props.blockGeometry} />}
        <ResultsCards outcome={outcome} matchMode={matchMode} mode={mode} best={props.best} showBest={solo && !props.dailyDate && mode !== 'chill'} localPlayerId={localPlayerId} activeIndex={activePlayer} onSelect={setActivePlayer} />
        <p className={styles.resultsHint}>
          {outcome.results.length > 1 ? translate('Swipe left or right for another player. Scroll for more stats.') : translate('Scroll for more stats.')}
        </p>

        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={props.onRestart} disabled={props.restartDisabled}>
            {props.restartLabel ? translateLabel(props.restartLabel) : translate('Play again')}
          </button>
          {props.onWatchReplay !== undefined && <button ref={replayButton} type="button" className={`${styles.button} ${styles.secondary}`}
            data-watch-replay
            disabled={!props.onWatchReplay} onClick={props.onWatchReplay ?? undefined}
            aria-describedby={props.replayError ? 'local-replay-error' : undefined}>{translate('Replay')}</button>}
          {props.onQuit && (
            <button
              type="button"
              className={`${styles.button} ${styles.secondary}`}
              onClick={props.onQuit}
            >
              {translate('Back')}
            </button>
          )}
        </div>

        {props.replayError && <p id="local-replay-error" className={styles.resultsHint} role="status">
          {translate(REPLAY_UNAVAILABLE[props.replayError])}
        </p>}
        <button type="button" className={styles.review} onClick={() => setReviewing(true)}>{translate('See the board')}</button>
      </div>
    </div>
  );
}

function resultModeLabel({ mode, matchMode, solo, chillLevel, dailyDate }: MatchOverProps): string {
  if (mode === 'chill') return `${matchMode === 'teamWar' ? `${translate('Team War')} | ` : ''}${modeLabel(mode, solo)} | ${translate('Level {{level}}', { level: chillLevel ?? 1 })}`;
  if (dailyDate) return translate('Daily {{mode}} | {{date}}', { mode: translateLabel(MODE_LABELS[mode]), date: dailyDate });
  if (matchMode === 'teamWar') return translate('Team War');
  return translateLabel(MODE_LABELS[mode]);
}

function resultOwnerLabel({ scoreSource, matchMode, solo }: MatchOverProps): string {
  if (scoreSource === 'online') return matchMode === 'coop' || matchMode === 'solo' ? '' : translate(matchMode === 'teamWar' ? 'Host team' : 'Host');
  if (solo || matchMode === 'coop') return '';
  return matchMode === 'teamWar' ? translate('P1 team') : 'P1';
}

function resultRankLabel(props: MatchOverProps): string {
  const { rank, dailyDate, scoreScope } = props;
  if (dailyDate) return translate('#{{rank}} today', { rank: String(rank) });
  if (!scoreScope || scoreScope === 'solo') return translate('#{{rank}} in the world', { rank: String(rank) });
  const owner = resultOwnerLabel(props);
  return translate('{{owner}}#{{rank}} in {{scope}}', { owner: owner ? `${owner} ` : '', rank: String(rank), scope: translateLabel(LEADERBOARD_SCOPE_LABELS[scoreScope]) });
}

function MatchResultHeading(props: MatchOverProps) {
  const { outcome, matchMode, mode, solo } = props;
  const winner = outcome.results.find((result) => result.playerId === outcome.winnerId);
  const coop = matchMode === 'coop';
  const teamWar = matchMode === 'teamWar';
  const winningTeam = outcome.teams?.find((team) => team.boardId === outcome.winnerTeamId);
  const scoreOwner = resultOwnerLabel(props);
  const teamScore = outcome.results.reduce((sum, result) => sum + result.score, 0);
  const ranked = mode !== 'chill';
  return <>
    <h2 className={styles.title} data-leaderboard-anchor aria-describedby={props.eligibility ? 'result-eligibility' : undefined}>{translateLabel(MATCH_TITLES[matchMode])}
      <LeaderboardIndicator eligibility={props.eligibility ?? null} id="result-eligibility" />
    </h2>
    {props.botAssisted && <p className={styles.subtitle} role="status">{translate('CPU substitute used. This round is unranked.')}</p>}
    {ranked && !props.botAssisted && props.scoreStatus && <p className={styles.subtitle} role="status">{scoreOwner ? `${scoreOwner}: ` : ''}{props.scoreStatus}</p>}
    <p className={styles.subtitle}>
      {resultModeLabel(props)}
      {teamWar && <span className={styles.record}> · {winningTeam ? translate('{{name}} wins', { name: translateLabel(winningTeam.name) }) : translate('Draw')}</span>}
      {winner && !coop && <span className={styles.record}> · {translate('{{name}} wins', { name: winner.name })}</span>}
      {coop && <span className={styles.record}> · {translate('team {{score}}', { score: formatScore(teamScore) })}</span>}
      {ranked && props.isRecord && solo && <span className={styles.record}> · {translate('new best')}</span>}
      {ranked && props.rank != null && <span className={styles.record}> · {resultRankLabel(props)}</span>}
    </p>
  </>;
}

function MatchResultRecords(props: MatchOverProps) {
  return <>
    {props.mode === 'chill' && props.chillResult && <p className={styles.subtitle} role="status">
      {props.chillResult.saved ? <>
        {translate('{{owner}} | {{category}} local best {{score}}', { owner: chillOwnerLabel(props.chillResult.saved.record), category: chillCategoryLabel(props.chillResult.saved.record.category), score: formatScore(props.chillResult.saved.best.score) })}
        {props.chillResult.saved.isRecord && <span className={styles.record}> | {translate('New best')}</span>}
      </> : translate('Local record could not be saved.')}
    </p>}
    {props.dailyBest && <p className={styles.subtitle}>{translate('Daily best {{score}} | Rank #{{rank}}', { score: formatScore(props.dailyBest.score), rank: props.dailyBest.rank })}</p>}
  </>;
}
