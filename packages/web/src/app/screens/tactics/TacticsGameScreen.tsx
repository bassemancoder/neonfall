import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { chooseTacticsTurn } from '@neonfall/core/bot/tactics';
import {
  applyTacticsTurn, isTacticsFinished, replayTactics, tacticsCurrentPlayer, tacticsHistory, tacticsPublicView,
  tacticsStandings, type TacticsState, type TacticsTurn, type TacticsView,
} from '@neonfall/core/engine/tactics';
import { translate } from '@/i18n';
import { PILOT_COLORS } from '@/render/theme';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { draftAlong, watchedDraft, type TacticsDraft } from '../../tactics/draft';
import { outcomeText } from '../../tactics/outcomeText';
import { TacticsPlayback } from '../../tactics/TacticsPlayback';
import { SeatBadge, TacticsTable, formatMultiplier, seatName, type TacticsSeatView } from '../../tactics/TacticsTable';
import { TaggedName } from '../../account/gamerTagIdentity';
import {
  clearTacticsGame, newTacticsSeed, saveTacticsGame, type TacticsLocalGame,
} from '../../tactics/tacticsStorage';
import { tacticsGameStats, type TacticsGameStats, type TacticsPlayerStats } from '@neonfall/core/engine/tacticsStats';
import { PauseOverlay } from '../../hud/Overlay';
import hud from '../../hud/Overlay.module.css';
import { loadSettings, saveSettings } from '../../persistence';
import { tacticsSound, useTacticsAudio } from '../../tactics/useTacticsAudio';
import { useTurnAnimation } from '../../tactics/useTurnAnimation';
import styles from '../../tactics/TacticsTable.module.css';

interface TacticsGameScreenProps {
  initial: TacticsLocalGame;
  onPlayAgain: (game: TacticsLocalGame) => void;
  onQuit: () => void;
}

const CPU_THINK_MS = 450;
const CPU_PATH_MS = 900;

export function seatViews(game: TacticsLocalGame): TacticsSeatView[] {
  return game.bots.map((bot, seat) => ({
    name: bot ? `CPU ${seat + 1}` : `P${seat + 1}`,
    color: PILOT_COLORS[seat % PILOT_COLORS.length] as string,
    bot: bot !== null,
  }));
}

export function TacticsGameScreen({ initial, onPlayAgain, onQuit }: TacticsGameScreenProps) {
  const [game, setGame] = useState(initial);
  const [state, setState] = useState<TacticsState>(() => replayTactics(initial.config, initial.turns));
  const [last, setLast] = useState('');
  const [paused, setPaused] = useState(false);
  const [readyTurn, setReadyTurn] = useState(-1);
  const [preview, setPreview] = useState<TacticsDraft | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [settings, setSettings] = useState(loadSettings);
  const play = useTacticsAudio(settings, paused);
  const animation = useTurnAnimation();
  const animating = animation.playing !== null;
  const seats = useMemo(() => seatViews(game), [game]);
  const view = useMemo(() => tacticsPublicView(state), [state]);
  const finished = isTacticsFinished(state);
  const stats = useMemo(() => (finished ? tacticsGameStats(game.config, game.turns) : null), [game, finished]);
  const history = useMemo(() => (finished ? tacticsHistory(game.config, game.turns) : null), [game, finished]);

  const current = tacticsCurrentPlayer(state);
  const bot = game.bots[current] ?? null;
  const humans = game.bots.filter((entry) => entry === null).length;
  const handoff = !finished && !paused && !animating && bot === null && humans > 1 && readyTurn !== state.turn;

  const stateRef = useRef(state);
  stateRef.current = state;
  const submit = (turn: TacticsTurn): boolean => {
    const result = applyTacticsTurn(stateRef.current, turn);
    if (!result.ok) return false;
    const heatBefore = stateRef.current.heat;
    animation.start(stateRef.current.grid, result.outcome);
    stateRef.current = result.state;
    setState(result.state);
    setPreview(null);
    play(tacticsSound(result.outcome));
    setLast(outcomeText(result.outcome, seats, heatBefore));
    setGame((previous) => {
      const next = { ...previous, turns: [...previous.turns, turn] };
      if (isTacticsFinished(result.state)) clearTacticsGame();
      else saveTacticsGame(next);
      return next;
    });
    return true;
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  useEffect(() => {
    if (finished || paused || animating || !bot) return;
    const timers: number[] = [];
    timers.push(window.setTimeout(() => {
      const turn = chooseTacticsTurn(state, bot);
      const steps = turn.path.length;
      const interval = steps > 0 ? Math.min(70, CPU_PATH_MS / steps) : 0;
      for (let step = 0; step <= steps; step++) {
        timers.push(window.setTimeout(() => setPreview(draftAlong(state, turn, step)), step * interval));
      }
      timers.push(window.setTimeout(() => {
        if (!submitRef.current({ ...turn, seconds: 0 })) {
          submitRef.current({ turn: state.turn, pick: 0, fromHold: false, path: [], seconds: 0 });
        }
      }, steps * interval + 250));
    }, CPU_THINK_MS));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [state, bot, paused, finished, animating]);

  const turnText = finished ? '' : translate("{{name}}'s turn", { name: seatName(seats[current]) });
  const playAgain = () => onPlayAgain({
    ...game,
    config: { ...game.config, seed: newTacticsSeed(), firstPlayer: ((game.config.firstPlayer ?? 0) + 1) % game.config.players },
    turns: [],
  });

  if (replaying && history) {
    return <TacticsPlayback history={history} turns={game.turns} seats={seats} play={play} onClose={() => setReplaying(false)} />;
  }

  return (
    <TacticsTable state={view} seats={seats} controls={!paused && !handoff && (!finished || reviewing || animating)}
      active={!paused && !handoff && !animating && !finished && bot === null} animation={animation.playing}
      advanced={game.advanced === true} landed={animation.landed}
      preview={bot ? preview ?? watchedDraft(view, finished, null, 0) : null} timed
      status={[last, turnText].filter(Boolean).join(' ')} onSubmit={submit} onHold={() => play('hold')}
      {...(finished ? { menuLabel: translate('Results') } : {})}
      onMenu={() => (finished ? setReviewing(false) : setPaused(true))}>
      {handoff && (
        <Overlay id="tactics-handoff" onBack={() => setPaused(true)}>
          <h2 className={hud.title} style={{ color: seats[current]?.color }}>
            {translate('Pass to {{name}}', { name: seatName(seats[current]) })}
          </h2>
          {last && <p className={hud.subtitle}>{last}</p>}
          <div className={hud.actions}>
            <button type="button" data-pad-initial className={hud.button} onClick={() => setReadyTurn(state.turn)}>
              {translate('Start turn')}
            </button>
          </div>
        </Overlay>
      )}
      {paused && !finished && (
        <PauseOverlay settings={settings} note={translate('Your game is saved on this device.')}
          onSettingsChange={(next) => { setSettings(next); saveSettings(next); }}
          onResume={() => setPaused(false)} onRestart={playAgain} onQuit={onQuit} />
      )}
      {finished && !reviewing && !animating && stats && (
        <Overlay id="tactics-results" restoreFocus={false} onBack={onQuit}>
          <TacticsResults view={view} stats={stats} seats={seats} />
          <div className={hud.actions}>
            <button type="button" className={hud.button} onClick={playAgain}>{translate('Play again')}</button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} disabled={!history}
              onClick={() => setReplaying(true)}>{translate('Replay')}</button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} onClick={() => setReviewing(true)}>{translate('See the board')}</button>
            <button type="button" className={`${hud.button} ${hud.secondary}`} onClick={onQuit}>{translate('Back')}</button>
          </div>
        </Overlay>
      )}
    </TacticsTable>
  );
}

export function TacticsResults({ view, stats, seats }: {
  view: Pick<TacticsView, 'scores' | 'lines'>;
  stats: TacticsGameStats;
  seats: readonly TacticsSeatView[];
}) {
  const standings = tacticsStandings(view);
  const winners = standings.filter((row) => row.rank === 1);
  const rows: { label: string; value: (player: TacticsPlayerStats) => number }[] = [
    { label: translate('Lines'), value: (player) => player.lines },
    { label: translate('Clears'), value: (player) => player.clears },
    { label: translate('Best turn'), value: (player) => player.bestTurn },
    { label: translate('T-spins'), value: (player) => player.tSpins },
    { label: translate('Perfect clears'), value: (player) => player.perfectClears },
    { label: translate('Speed bonus'), value: (player) => player.speedBonus },
    { label: translate('Time lost'), value: (player) => player.timeLost },
    { label: translate('Danger line'), value: (player) => player.overflows },
    { label: translate('Burns'), value: (player) => player.burns },
    { label: translate('Blocks burned'), value: (player) => player.blocksBurned },
    { label: translate('Pot won'), value: (player) => player.potWon },
    { label: translate('Hole tax'), value: (player) => player.holeTax },
    { label: translate('Paid to burn'), value: (player) => player.burnLoss },
    { label: translate('Columns opened'), value: (player) => player.columnsOpened },
    { label: translate('Blows'), value: (player) => player.blows },
    { label: translate('Blocks pushed'), value: (player) => player.blocksPushed },
    { label: translate('Blocks knocked out'), value: (player) => player.blocksKnocked },
    { label: translate('Blow bonus'), value: (player) => player.blowBonus },
  ];
  return (
    <>
      <h2 className={hud.title}>{translate('Final scores')}</h2>
      <p className={styles.winner} style={{ color: winners.length === 1 ? seats[winners[0]!.player]?.color : undefined }}>
        {winners.length === 1 ? translate('{{name}} wins', { name: seatName(seats[winners[0]!.player]) }) : translate('Draw')}
      </p>
      <ol className={styles.standings}>
        {standings.map((row) => (
          <li key={row.player} className={styles.standing}>
            <span>#{row.rank}</span>
            <SeatBadge seat={row.player} color={seats[row.player]?.color ?? ''} />
            <span>{seats[row.player] && <TaggedName name={seats[row.player]!.name} identity={seats[row.player]!.identity} />}</span>
            <span>{row.score}</span>
          </li>
        ))}
      </ol>
      <div className={styles.stats} data-pad-initial data-pad-scroll tabIndex={0} role="region" aria-label={translate('Player statistics')}>
        <table>
          <thead>
            <tr>
              <th scope="col"><span className={styles.visuallyHidden}>{translate('Player statistics')}</span></th>
              {seats.map((seat, index) => (
                <th key={index} scope="col" style={{ color: seat.color }}><TaggedName name={seat.name} identity={seat.identity} /></th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {stats.players.map((player, index) => <td key={index}>{row.value(player)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {stats.hottest > 0 && (
          <p className={hud.subtitle}>{translate('Hottest streak ×{{value}}', { value: formatMultiplier(stats.hottest) })}</p>
        )}
      </div>
    </>
  );
}

/** The hand-over and results cards, in the same backdrop and card as every other in-game overlay. */
export function Overlay({ id, restoreFocus = true, onBack, children }: {
  id: string;
  restoreFocus?: boolean;
  onBack?: () => void;
  children: ReactNode;
}) {
  const ref = useMenuNavigation({ id, priority: 20, restoreFocus, ...(onBack ? { onBack } : {}) });
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[data-pad-initial]')?.focus();
  }, [ref]);
  return (
    <div className={hud.backdrop} role="dialog" aria-modal="true">
      <div ref={ref} className={hud.card}>{children}</div>
    </div>
  );
}
