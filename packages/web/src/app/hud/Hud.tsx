import { translate } from '@/i18n';
import { Fragment } from 'react';
import { Bot, Flame, Signal, SignalLow, SignalMedium, SignalZero, WifiOff } from 'lucide-react';
import { isEliminationReason } from '@neonfall/core/engine/types';
import type { MatchLayout, Rect } from '@/render/layout';
import { architectHeaderLayouts, MATCH_CLOCK_WIDTH } from '@/render/layout';
import { PILOT_COLORS } from '@/render/theme';
import { formatScore, formatTime } from '../format';
import { selectLocalBoard, useMatchStore, type PlayerHud } from '../store';
import { ArchitectCompact } from './ArchitectPanel';
import { blueprintName } from '../architectLabels';
import { displayGamerTag, PlayerTag, useTagIdentities } from '../account/gamerTagIdentity';
import type { StreakTier } from '../streak/streakHeat';
import styles from './Hud.module.css';

function pingClass(ping: number): string {
  if (ping < 80) return styles.pingGood as string;
  if (ping < 160) return styles.pingFair as string;
  return styles.pingPoor as string;
}

function Connection({ player }: { player: PlayerHud }) {
  const { connected, ping } = player;
  const Icon = !connected ? WifiOff : ping === null ? SignalZero : ping < 80 ? Signal : ping < 160 ? SignalMedium : SignalLow;
  const label = !connected ? translate('Disconnected') : ping === null ? translate('Ping unavailable') : translate('Ping {{ping}} milliseconds', { ping });
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`${styles.connection} ${!connected ? styles.pingPoor : ping === null ? '' : pingClass(ping)}`}
    >
      <Icon size={12} aria-hidden="true" />
    </span>
  );
}

function position(rect: Rect) {
  return { left: rect.x, top: rect.y, width: rect.width, height: rect.height };
}

function streakLabel(tier: StreakTier): string {
  return tier === 3 ? translate('On fire') : tier === 2 ? translate('Hot') : translate('Warm');
}

export function Hud({ layout, online = false }: { layout: MatchLayout | null; online?: boolean }) {
  const local = useMatchStore(selectLocalBoard);
  const boards = useMatchStore((s) => s.boards);
  const tick = useMatchStore((s) => s.tick);
  const architectMode = useMatchStore((s) => s.gameMode === 'architect');
  const identifying = useMatchStore((s) => s.identifying);
  const identities = useTagIdentities();
  const announcement = useMatchStore((s) => s.architectAnnouncement);
  const streaks = useMatchStore((s) => s.streaks);
  if (!local || !layout) return null;

  const playerCount = boards.reduce((total, board) => total + board.players.length, 0);
  const showNames = playerCount > 1 || online;
  const architectLayouts = architectMode ? architectHeaderLayouts(layout) : null;

  return (
    <div className={styles.hud}>
      {architectMode && <output className={styles.hidden} aria-live="polite">
        {announcement && <span key={`${announcement.boardId}-${announcement.tick}`}>{announcement.kind === 'expired'
          ? translate('{{blueprint}} expired. -{{points}}', {
            blueprint: blueprintName(announcement.blueprint), points: formatScore(announcement.penalty),
          })
          : translate('{{blueprint}} complete! +{{points}}', {
            blueprint: blueprintName(announcement.blueprint), points: formatScore(announcement.reward),
          })}</span>}
      </output>}
      <div className={styles.clock} style={{ width: MATCH_CLOCK_WIDTH }} role="group" aria-label={translate('Match time')}>
        <span className={styles.label}>{translate('Time')}</span>
        <span className={styles.time}>{formatTime(playerCount > 1 ? tick : local.elapsedTicks)}</span>
      </div>

      {boards.map((board, boardIndex) => {
        const geometry = layout.boards[boardIndex];
        if (!geometry) return null;
        const architectGeometry = board.architect ? architectLayouts?.[boardIndex] ?? null : null;
        const statsGeometry = architectGeometry?.stats ?? geometry.header;
        const scoreHeight = architectGeometry?.scoreHeight ?? 20;
        const detailsHeight = architectGeometry?.detailsHeight ?? 12;
        const compact = geometry.header.width < 150;
        const score = formatScore(board.score);
        const scoreSize = Math.min(scoreHeight, (geometry.header.width - (compact ? 0 : 38)) / (score.length * 0.65));
        const linesLabel = translate(geometry.header.width < 100 ? 'L' : 'Lines');
        const lines = formatScore(board.lines);
        const detailsLength = `${linesLabel} ${lines}${translate('Lv')} ${board.level}`.length;
        const detailsSize = Math.min(11, detailsHeight, (geometry.header.width - 4) / (detailsLength * 0.65));
        const state = board.status === 'playing' ? null : isEliminationReason(board.endReason) ? translate('KO') : translate('done');
        const tracked = streaks[board.boardId];
        // A compact lane fits two badges, so the flame yields to a live combo and back-to-back pair.
        const crowded = compact && board.combo > 0 && board.backToBack;
        const streak = tracked && tracked.tier > 0 && board.status === 'playing' && !crowded ? tracked : null;
        // Another player's tier-up, keyed by its count so each rise replays the short alert.
        const rivalAlert = tracked?.alert && tracked.tier > 0 && board.status === 'playing' ? tracked : null;

        return (
          <Fragment key={board.boardId}>
            {board.architect && architectGeometry && <ArchitectCompact boardId={board.boardId} architect={board.architect}
              geometry={architectGeometry} />}
            <div
              className={styles.board}
              style={{ ...position(statsGeometry), ...(architectGeometry ? { gridTemplateRows: `${scoreHeight}px ${detailsHeight}px` } : {}) }}
              role="group"
              aria-label={translate('Well {{number}} statistics', { number: boardIndex + 1 })}
              data-board-id={board.boardId}
              data-architect-stats-inset={architectGeometry?.statsInset}
            >
              <div className={styles.score} data-stat-row="score">
                <span className={compact ? styles.hidden : styles.label}>{translate('Score')}</span>
                <span className={styles.value} style={{ fontSize: scoreSize }} data-stat="score">{score}</span>
                {state && <span className={styles.hidden}>{state}</span>}
              </div>
              <div className={styles.details} style={{ fontSize: detailsSize,
                ...(architectGeometry ? { lineHeight: `${detailsHeight}px` } : {}) }} data-stat-row="details">
                <span aria-label={translate('Lines {{lines}}', { lines: board.lines })}>
                  <span className={styles.label}>{linesLabel}</span>{' '}
                  <span data-stat="lines">{lines}</span>
                </span>
                <span aria-label={translate('Level {{level}}', { level: board.level })}>
                  <span className={styles.label}>{translate('Lv')}</span>{' '}
                  <span data-stat="level">{board.level}</span>
                </span>
              </div>
            </div>

            {board.players.map((player, pilotIndex) => {
              const panels = geometry.pilots[pilotIndex];
              if (!panels) return null;
              const single = board.players.length === 1;
              return (
                <div
                  key={player.playerId}
                  className={styles.pilot}
                  style={position(panels.label)}
                >
                  {showNames ? (
                    <span
                      className={`${styles.identity} ${identifying.includes(player.playerId) ? styles.identifying : ''}`}
                      style={{ width: panels.label.width, color: single ? undefined : PILOT_COLORS[pilotIndex % PILOT_COLORS.length] }}
                    >
                      <span className={styles.playerName} title={displayGamerTag(player.name, identities?.get(player.playerId))}>
                        <PlayerTag name={player.name} playerId={player.playerId} />
                      </span>
                      {(online || player.ping !== null || !player.connected) && <Connection player={player} />}
                      {player.substituteBot && <span className={styles.connection} role="img" aria-label={translate('CPU substitute (Normal)')} title={translate('CPU substitute (Normal)')}><Bot size={12} aria-hidden="true" /></span>}
                    </span>
                  ) : <span className={styles.previewLabel}>{translate('Hold')}</span>}
                  {!showNames && geometry.chrome && (
                    <span className={styles.previewLabel} style={{ position: 'absolute', left: panels.next.x - panels.label.x }}>{translate('Next')}</span>
                  )}
                  {pilotIndex === 0 && rivalAlert && (
                    <span
                      key={`rival-${rivalAlert.rises}`}
                      data-rival-alert={rivalAlert.tier}
                      className={`${styles.rivalAlert} ${styles[`streak${rivalAlert.tier}`]}`}
                      aria-hidden="true"
                    >
                      <Flame size={10} aria-hidden="true" />
                      {panels.label.width >= 72 && streakLabel(rivalAlert.tier)}
                    </span>
                  )}
                </div>
              );
            })}

            {geometry.chrome && (board.combo > 0 || board.backToBack || streak) && (
              <div
                className={styles.badges}
                style={{ left: geometry.well.x, top: geometry.well.y + geometry.well.height, width: geometry.well.width }}
              >
                {streak && (
                  <span
                    key={`streak-${streak.rises}`}
                    data-streak-tier={streak.tier}
                    className={`${styles.badge} ${styles.streak} ${styles[`streak${streak.tier}`]}`}
                    aria-label={streakLabel(streak.tier)}
                  >
                    <Flame size={10} aria-hidden="true" />
                    {!compact && streakLabel(streak.tier)}
                  </span>
                )}
                {board.combo > 0 && (
                  <span className={`${styles.badge} ${styles.combo}`} aria-label={translate('{{count}}x combo', { count: board.combo + 1 })}>
                    {compact ? `${board.combo + 1}x` : translate('{{count}}x combo', { count: board.combo + 1 })}
                  </span>
                )}
                {board.backToBack && (
                  <span className={`${styles.badge} ${styles.b2b}`} aria-label={translate('Back to back')}>
                    {compact ? 'B2B' : translate('Back to back')}
                  </span>
                )}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
