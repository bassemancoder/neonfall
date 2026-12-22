import { getLanguage, translate, translateLabel } from '@/i18n';
import { CircleHelp, Gamepad2, Globe, Hand, Keyboard, Monitor, Play } from 'lucide-react';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import type { ControlType, LeaderboardPage, LeaderboardScope, ScoreSource } from '@neonfall/core/net';
import { formatScore, formatTime } from '../../format';
import styles from './LeaderboardScreen.module.css';

export type LeaderboardRow = Omit<LeaderboardPage['entries'][number], 'source' | 'blockGeometry'> & {
  source?: ScoreSource;
  blockGeometry?: BlockGeometry;
};

const CONTROL_LABELS = {
  keyboard: { label: 'Keyboard', Icon: Keyboard },
  touch: { label: 'Touch', Icon: Hand },
  gamepad: { label: 'Controller', Icon: Gamepad2 },
  unknown: { label: 'Unknown', Icon: CircleHelp },
};

function ControlLabel({ controlType }: { controlType: ControlType }) {
  const { label, Icon } = CONTROL_LABELS[controlType];
  return (
    <span className={styles.control} data-score-input={controlType}>
      <Icon size={12} aria-hidden="true" focusable="false" />
      <span>{translateLabel(label)}</span>
    </span>
  );
}

function SourceLabel({ source }: { source: ScoreSource }) {
  const label = source === 'local' ? 'Local' : 'Online';
  const Icon = source === 'local' ? Monitor : Globe;
  const title = source === 'local' ? 'Local game on one device' : 'Online room game';
  return <span className={styles.control} data-score-source={source} title={translateLabel(title)}>
    <Icon size={12} aria-hidden="true" focusable="false" />
    <span>{translateLabel(label)}</span>
  </span>;
}

function GeometryLabel({ blockGeometry = 'planar' }: { blockGeometry?: BlockGeometry }) {
  return <span className={styles.control} data-score-geometry={blockGeometry}>
    <span>{translate(blockGeometry === 'projected3d' ? 'Projected 3D' : '2D')}</span>
  </span>;
}

const regionNames = new Map<string, Intl.DisplayNames>();

function countryName(code: string): string {
  if (code === 'XX') return translate('Unknown country');
  try {
    const language = getLanguage();
    let names = regionNames.get(language);
    if (!names) {
      names = new Intl.DisplayNames(language, { type: 'region' });
      regionNames.set(language, names);
    }
    return names.of(code) ?? code;
  } catch { return code; }
}

export function LeaderboardTable({
  entries, mode, scope = 'solo', showSource = false, showGeometry = false, onWatchLeader,
}: {
  entries: LeaderboardRow[];
  mode: GameModeId;
  scope?: LeaderboardScope;
  showSource?: boolean;
  showGeometry?: boolean;
  onWatchLeader?: () => void;
}) {
  const multiplayer = scope !== 'solo';
  return (
    <table className={`${styles.board} ${onWatchLeader ? styles.watchable : ''}`}>
      <colgroup>
        <col className={styles.rankColumn} />
        <col className={styles.nameColumn} />
        {multiplayer && <col className={styles.countColumn} />}
        <col className={styles.countryColumn} />
        <col className={styles.scoreColumn} />
        <col className={styles.linesColumn} />
      </colgroup>
      <thead>
        <tr>
          <th scope="col">#</th>
          <th scope="col">{scope === 'coopStandard' || scope === 'coopWide' || scope === 'teamWar' ? translate('Team owner') : translate('Player')}</th>
          {multiplayer && <th scope="col" aria-label={translate('Players')}>
            <span className={styles.countLabel}>{translate('Players')}</span>
            <abbr className={styles.countShort} title={translate('Players')} aria-hidden="true">{translate('Ppl')}</abbr>
          </th>}
          <th scope="col" className={styles.country} aria-label={translate('From')} title={translate('From')}>
            <span className={styles.countryLabel}>{translate('From')}</span>
            <Globe className={styles.countryIcon} size={14} aria-hidden="true" />
          </th>
          <th scope="col">{mode === 'sprint' ? translate('Time') : translate('Score')}</th>
          <th scope="col">{translate('Lines')}</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry) => <tr key={entry.rank} className={entry.isMine ? styles.mine : undefined}>
          <td>{entry.rank === 1 && onWatchLeader ? <button type="button" className={styles.replayRank}
            data-daily-replay="rank" data-replay="rank" aria-label={translate('Watch #1 replay by {{name}}', { name: entry.name })} title={translate("Watch {{name}}'s replay", { name: entry.name })}
            onClick={onWatchLeader}>1<Play size={14} aria-hidden="true" /></button> : entry.rank}</td>
          <td className={styles.name} title={entry.name}>
            <span>{entry.name}</span>
            {showSource ? <div className={styles.entryMetadata}>
              {entry.source && <SourceLabel source={entry.source} />}
              <ControlLabel controlType={entry.controlType} />
              {showGeometry && <GeometryLabel {...(entry.blockGeometry ? { blockGeometry: entry.blockGeometry } : {})} />}
            </div> : <ControlLabel controlType={entry.controlType} />}
          </td>
          {multiplayer && <td>{entry.playerCount}</td>}
          <td className={styles.country}><abbr title={countryName(entry.country)}>{entry.country}</abbr></td>
          <td>{mode === 'sprint' ? formatTime(entry.elapsedTicks) : formatScore(entry.score)}</td>
          <td>{entry.lines}</td>
        </tr>)}
      </tbody>
    </table>
  );
}