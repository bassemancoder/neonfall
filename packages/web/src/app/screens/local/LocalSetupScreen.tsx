import { translate, translateLabel } from '@/i18n';
import { useState, type CSSProperties } from 'react';
import { BOT_DIFFICULTIES, type BotDifficulty } from '@neonfall/core/engine/bots';
import { DEFAULT_CHILL_LEVEL, GAME_MODE_IDS, type GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import { isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import { MAX_LOCAL_PLAYERS } from '@/input/bindings';
import { localMatchConfig, supportsMatchGameMode, type LocalMatchRequest } from '@neonfall/core/game';
import { PILOT_COLORS } from '@/render/theme';
import { BOT_LABELS, LOCAL_MODES, MODE_BLURBS, MODE_LABELS, TACTICS_LENGTH_LABELS, type LocalMode } from '../../format';
import styles from './LocalSetupScreen.module.css';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { adjustChillLevel, ChillLevel, ChillRecordsButton } from '../../chill/ChillMenu';
import { LeaderboardIndicator, useLeaderboardIdentity } from '../../scores/LeaderboardIndicator';
import { leaderboardEligibility, unranked } from '../../scores/leaderboardEligibility';
import { loadSettings } from '../../persistence';
import { loadTacticsGame, newTacticsSeed, randomFirstPlayer, type TacticsLocalGame } from '../../tactics/tacticsStorage';
import {
  tacticsPiecesFor, TACTICS_FREE_SECONDS, TACTICS_LENGTHS, TACTICS_PENALTY_EVERY_SECONDS, TACTICS_SPEED_BONUS,
  TACTICS_TURN_SECONDS, type TacticsLength,
} from '@neonfall/core/engine/tactics';

export interface LocalSetupProps {
  initialMode?: LocalMode;
  /** The match last started from here, restored when a player returns from it. */
  initialRequest?: LocalMatchRequest;
  /** The Tactics previews choice last started from here. */
  initialTacticsAdvanced?: boolean;
  onStart: (request: LocalMatchRequest) => void;
  onStartTactics: (game: TacticsLocalGame) => void;
  onBack: () => void;
}

export function localModeOf(request: LocalMatchRequest): LocalMode {
  if (request.matchMode === 'coop') return request.extended ? 'coopExtended' : 'coop';
  if (request.matchMode === 'versusWar') return request.powers ? 'versusWarPowers' : 'versusWar';
  return request.matchMode === 'teamWar' ? 'teamWar' : 'versus';
}

export function LocalSetupScreen({
  initialMode = 'versus', initialRequest, initialTacticsAdvanced = false, onStart, onStartTactics, onBack,
}: LocalSetupProps) {
  const leaderboardIdentity = useLeaderboardIdentity();
  const [playerCount, setPlayerCount] = useState(initialRequest?.playerCount ?? 2);
  const [localMode, setLocalMode] = useState<LocalMode>(initialRequest ? localModeOf(initialRequest) : initialMode);
  const [gameMode, setGameMode] = useState<GameModeId>(initialRequest?.gameMode ?? 'marathon');
  const [blockGeometry, setBlockGeometry] = useState<BlockGeometry>(initialRequest?.blockGeometry ?? 'planar');
  const [chillLevel, setChillLevel] = useState(initialRequest?.chillLevel ?? DEFAULT_CHILL_LEVEL);
  const [tacticsLength, setTacticsLength] = useState<TacticsLength>('standard');
  const [tacticsAdvanced, setTacticsAdvanced] = useState(initialTacticsAdvanced);
  const [savedTactics] = useState(loadTacticsGame);
  const [order, setOrder] = useState<number[]>(() => [...(initialRequest?.playerOrder ?? [0, 1])]);
  const [picked, setPicked] = useState<number | null>(null);
  const menuRef = useMenuNavigation({
    id: 'local-setup',
    onBack: () => picked === null ? onBack() : setPicked(null),
    onAdjust: (element, direction) => adjustChillLevel(element, direction, setChillLevel),
  });
  // Indexed by seat, so a CPU keeps its difficulty when the positions are shuffled.
  const [seatBots, setSeatBots] = useState<(BotDifficulty | null)[]>(() =>
    initialRequest ? Array.from({ length: initialRequest.playerCount }, (_, seat) => initialRequest.bots?.[seat]?.difficulty ?? null) : [null, null]);

  const teamWar = localMode === 'teamWar';
  const tactics = localMode === 'tactics';
  const sharedBoard = localMode === 'coop' || localMode === 'coopExtended' || teamWar;
  const seats = Array.from({ length: playerCount }, (_, seat) => seat);

  const changeCount = (count: number) => {
    setPlayerCount(count);
    setOrder(Array.from({ length: count }, (_, index) => index));
    setSeatBots((current) => Array.from({ length: count }, (_, seat) => current[seat] ?? null));
    setPicked(null);
  };

  const setSeatBot = (seat: number, difficulty: BotDifficulty | null) => {
    setSeatBots((current) => {
      const next = [...current];
      next[seat] = difficulty;
      return next;
    });
  };

  const chooseSlot = (position: number) => {
    if (picked === null) {
      setPicked(position);
      return;
    }
    if (picked === position) {
      setPicked(null);
      return;
    }
    setOrder((current) => {
      const next = [...current];
      next[position] = current[picked] as number;
      next[picked] = current[position] as number;
      return next;
    });
    setPicked(null);
  };

  const request: LocalMatchRequest = {
      gameMode,
      ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
      ...(gameMode === 'chill' ? { chillLevel } : {}),
      seed: 0,
      playerCount,
      matchMode:
        localMode === 'coopExtended'
          ? 'coop'
          : localMode === 'versusWarPowers'
            ? 'versusWar'
            : localMode === 'tactics'
              ? 'versus'
              : localMode,
      extended: localMode === 'coopExtended',
      powers: localMode === 'versusWarPowers',
      playerOrder: order,
      bots: seats.map((seat) => {
        const difficulty = seatBots[seat];
        return difficulty ? { difficulty } : null;
      }),
  };
  const eligibility = tactics ? unranked('Tactics is unranked.') : leaderboardEligibility(localMatchConfig(request), leaderboardIdentity);
  const startTactics = () => onStartTactics({
    config: {
      seed: newTacticsSeed(),
      players: playerCount,
      piecesPerPlayer: tacticsPiecesFor(playerCount, tacticsLength),
      firstPlayer: randomFirstPlayer(playerCount),
      rotationMode: loadSettings().rotationMode,
      blockGeometry,
    },
    bots: seats.map((seat) => seatBots[seat] ?? null),
    turns: [],
    ...(tacticsAdvanced ? { advanced: true } : {}),
  });

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}>
      <div className={styles.inner}>
        <h1 className={styles.title}>{translate('Local Play')}</h1>

        <section className={styles.group}>
          <span className={styles.label}>{translate('Players')}</span>
          <div className={styles.segmented}>
            {Array.from({ length: MAX_LOCAL_PLAYERS }, (_, index) => index + 1).map((count) => (
              <button
                key={count}
                type="button"
                data-pad-initial={count === 1 || undefined}
                aria-pressed={playerCount === count}
                disabled={(teamWar && count !== 4) || (tactics && count === 1)}
                className={`${styles.segment} ${playerCount === count ? styles.segmentActive : ''}`}
                onClick={() => changeCount(count)}
              >
                {count}
              </button>
            ))}
          </div>
          {playerCount >= 3 && !tactics && (
            <span className={styles.warning}>{translate('Most keyboards drop inputs past about six simultaneous keys, so three or more players on one keyboard may miss presses.')}</span>
          )}
          {!tactics && seats.filter(seat => seat >= 4 && !seatBots[seat]).map(seat => (
            <span key={seat} className={styles.help}>{translate('P{{seat}} has no default keyboard keys. Use a controller or assign keys in Settings.', { seat: seat + 1 })}</span>
          ))}
          {playerCount === 1 && (
            <span className={styles.help}>{translate('One player is just a normal single-player game.')}</span>
          )}
        </section>

        <section className={styles.group}>
          <span className={styles.label}>{translate('Blocks')}</span>
          <div className={`${styles.segmented} ${styles.twoSegments}`} role="group" aria-label={translate('Blocks')}>
            <button type="button" className={`${styles.segment} ${blockGeometry === 'planar' ? styles.segmentActive : ''}`}
              aria-pressed={blockGeometry === 'planar'} onClick={() => setBlockGeometry('planar')}>{translate('2D')}</button>
            <button type="button" className={`${styles.segment} ${blockGeometry === 'projected3d' ? styles.segmentActive : ''}`}
              aria-pressed={blockGeometry === 'projected3d'}
              onClick={() => setBlockGeometry('projected3d')}>{translate('Projected 3D')}</button>
          </div>
        </section>

        {playerCount > 1 && (
          <section className={styles.group}>
            <span className={styles.label}>{translate('Match type')}</span>
            <div className={styles.stack}>
              {LOCAL_MODES.map((mode) => (
                <button
                  key={mode.value}
                  type="button"
                  aria-pressed={localMode === mode.value}
                  className={`${styles.option} ${localMode === mode.value ? styles.optionActive : ''}`}
                  onClick={() => {
                    setLocalMode(mode.value);
                    if (mode.value === 'teamWar') {
                      changeCount(4);
                      setGameMode((current) => supportsMatchGameMode('teamWar', current) ? current : 'marathon');
                    }
                    if (mode.value === 'tactics' && playerCount === 1) changeCount(2);
                  }}
                >
                  <span className={styles.optionName}>{translateLabel(mode.label)}</span>
                  <span className={styles.optionBlurb}>{translateLabel(mode.blurb)}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {playerCount > 1 && (
          <section className={styles.group}>
            <span className={styles.label}>{translate('Who is playing')}</span>
            <span className={`${styles.help} ${styles.choiceHelp}`}>{translate('Pick Human for a local player, or pick a Bot difficulty to fill that seat.')}</span>
            <div className={styles.stack}>
              {seats.map((seat) => (
                <div key={seat} className={styles.pilotRow}>
                  <span className={styles.pilotName}>P{seat + 1}</span>
                  <div className={styles.choices}>
                    <button
                      type="button"
                      aria-pressed={!seatBots[seat]}
                      className={`${styles.segment} ${!seatBots[seat] ? styles.segmentActive : ''}`}
                      onClick={() => setSeatBot(seat, null)}
                    >{translate('Human')}</button>
                    {BOT_DIFFICULTIES.map((difficulty) => (
                      <button
                        key={difficulty}
                        type="button"
                        aria-pressed={seatBots[seat] === difficulty}
                        aria-label={translate('P{{seat}} CPU {{difficulty}}', { seat: seat + 1, difficulty: translateLabel(BOT_LABELS[difficulty]) })}
                        className={`${styles.segment} ${
                          seatBots[seat] === difficulty ? styles.segmentActive : ''
                        }`}
                        onClick={() => setSeatBot(seat, difficulty)}
                      >
                        {translate('Bot {{difficulty}}', { difficulty: translateLabel(BOT_LABELS[difficulty]) })}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {playerCount > 1 && !tactics && (
          <section className={styles.group}>
            <span className={styles.label}>{teamWar ? translate('Teams') : translate('Positions')}</span>
            <div
              className={`${styles.positions} ${teamWar ? styles.teamPositions : order.length > 4 ? styles.manyPositions : ''}`}
              style={{ '--position-count': order.length } as CSSProperties}
            >
              {order.map((seat, position) => (
                <button
                  key={position}
                  type="button"
                  aria-pressed={picked === position}
                  aria-label={translate(seatBots[seat] ? '{{position}}: CPU {{seat}}' : '{{position}}: Player {{seat}}', {
                    position: teamWar ? translate('Team {{team}}, lane {{lane}}', { team: position < 2 ? 'A' : 'B', lane: position % 2 + 1 }) : translate(sharedBoard ? 'Lane {{number}}' : 'Board {{number}}', { number: position + 1 }),
                    seat: seat + 1,
                  })}
                  className={`${styles.slot} ${picked === position ? styles.slotPicked : ''}`}
                  onClick={() => chooseSlot(position)}
                >
                  <span className={styles.slotWhere}>
                    {teamWar ? translate('Team {{team}} / {{lane}}', { team: position < 2 ? 'A' : 'B', lane: position % 2 + 1 }) : translate(sharedBoard ? 'Lane {{number}}' : 'Board {{number}}', { number: position + 1 })}
                  </span>
                  <span className={styles.slotPlayer}>
                    {sharedBoard && (
                      <span
                        className={styles.dot}
                        style={{ background: PILOT_COLORS[teamWar ? position % 2 : position % PILOT_COLORS.length] }}
                      />
                    )}
                    {seatBots[seat] ? 'CPU' : 'P'}
                    {seat + 1}
                  </span>
                </button>
              ))}
            </div>
            <span className={styles.help}>
              {picked === null
                ? translate('Pick a slot, then pick another to swap them. Each player keeps their own keys.')
                : translate('Now pick the slot to swap with Player {{seat}}.', { seat: (order[picked] as number) + 1 })}
            </span>
          </section>
        )}

        {tactics ? <TacticsOptions players={playerCount} length={tacticsLength} onLength={setTacticsLength}
          advanced={tacticsAdvanced} onAdvanced={setTacticsAdvanced}
          {...(savedTactics ? { onResume: () => onStartTactics(savedTactics) } : {})} /> : (
          <section className={styles.group}>
            <span className={styles.label}>{translate('Game mode')}</span>
            <div className={styles.stack}>
              {GAME_MODE_IDS.filter((mode) => isRoomGameMode(mode) && supportsMatchGameMode(request.matchMode, mode)).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={gameMode === mode}
                  className={`${styles.option} ${gameMode === mode ? styles.optionActive : ''}`}
                  onClick={() => setGameMode(mode)}
                >
                  <span className={styles.optionName}>{translateLabel(MODE_LABELS[mode])}</span>
                  <span className={styles.optionBlurb}>{translateLabel(MODE_BLURBS[mode])}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {localMode !== 'tactics' && gameMode === 'chill' && <section className={styles.group}>
          <ChillLevel level={chillLevel} onChange={setChillLevel} />
          <ChillRecordsButton category={playerCount <= 1 ? 'solo' : localMode} blockGeometry={blockGeometry} />
        </section>}

        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={() => (tactics ? startTactics() : onStart(request))}
            data-leaderboard-anchor aria-describedby="local-start-eligibility">{translate('Start')}<LeaderboardIndicator eligibility={eligibility} id="local-start-eligibility" />
          </button>
        </div>
      </div>
    </MenuScreen>
  );
}

function TacticsOptions({ players, length, onLength, advanced, onAdvanced, onResume }: {
  players: number;
  length: TacticsLength;
  onLength: (length: TacticsLength) => void;
  advanced: boolean;
  onAdvanced: (advanced: boolean) => void;
  onResume?: () => void;
}) {
  return (
    <>
      {onResume && (
        <div className={`${styles.actions} ${styles.group}`}>
          <button type="button" className={styles.button} onClick={onResume}>{translate('Resume saved game')}</button>
        </div>
      )}
      <section className={styles.group}>
        <span className={styles.label}>{translate('Game length')}</span>
        <div className={styles.stack}>
          {TACTICS_LENGTHS.map((value) => (
            <button key={value} type="button" aria-pressed={length === value}
              className={`${styles.option} ${length === value ? styles.optionActive : ''}`}
              onClick={() => onLength(value)}>
              <span className={styles.optionName}>{translateLabel(TACTICS_LENGTH_LABELS[value])}</span>
              <span className={styles.optionBlurb}>{translate('{{pieces}} pieces each', { pieces: tacticsPiecesFor(players, value) })}</span>
            </button>
          ))}
        </div>
        <span className={styles.help}>{translate('Dropping within {{free}} seconds earns +{{bonus}}; after that each {{every}} seconds costs 1 point, and the piece drops at {{limit}} seconds.', {
          free: TACTICS_FREE_SECONDS, bonus: TACTICS_SPEED_BONUS, every: TACTICS_PENALTY_EVERY_SECONDS, limit: TACTICS_TURN_SECONDS,
        })}</span>
      </section>
      <section className={styles.group}>
        <span className={styles.label}>{translate('Previews')}</span>
        <div className={styles.stack} role="group" aria-label={translate('Previews')} data-tactics-previews>
          {[false, true].map((value) => (
            <button key={String(value)} type="button" aria-pressed={advanced === value} data-tactics-advanced={value}
              className={`${styles.option} ${advanced === value ? styles.optionActive : ''}`}
              onClick={() => onAdvanced(value)}>
              <span className={styles.optionName}>{translate(value ? 'Advanced' : 'Standard play')}</span>
              <span className={styles.optionBlurb}>{translate(value
                ? 'No previews: work out the points and falls yourself'
                : 'Points and moves are previewed')}</span>
            </button>
          ))}
        </div>
      </section>
    </>
  );
}
