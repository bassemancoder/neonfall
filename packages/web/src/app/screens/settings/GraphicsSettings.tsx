import { translate } from '@/i18n';
import type { InputSettings, ReduceMotion } from '@/input/settings';
import { renderScaleFor } from '@/render/effectQuality';
import { loadLearnedEffects } from '../../persistence';
import { CLEAN_MATCHES_TO_RAISE, type LearnedEffects } from '../../session/effectLearning';
import { OnOffSetting, Segmented, type Choice, type UpdateSettings } from './SettingControls';
import styles from './SettingsScreen.module.css';

const REDUCE_MOTION: ReadonlyArray<Choice<ReduceMotion>> = [
  { value: 'system', label: 'System' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

export function GraphicsSettings({ settings, update }: { settings: InputSettings; update: UpdateSettings }) {
  return (
    <>
      <OnOffSetting
        label={translate('Background animation')}
        help={translate('Floating pieces drifting behind the wells. Off shows a plain dark background.')}
        value={settings.backgroundAnimation}
        onSelect={(backgroundAnimation) => update({ backgroundAnimation })}
        initial
      />
      {settings.backgroundAnimation && (
        <OnOffSetting
          label={translate('Background collisions')}
          help={translate('Floating pieces bounce off each other. Off lets them drift through one another.')}
          value={settings.backgroundCollisions}
          onSelect={(backgroundCollisions) => update({ backgroundCollisions })}
        />
      )}
      <OnOffSetting
        label={translate('Well effects')}
        help={translate('Flashes, sparks, shaking and glow inside the well when pieces land and lines clear. Off keeps the well still; Cosmic warnings still show.')}
        value={settings.wellEffects}
        onSelect={(wellEffects) => update({ wellEffects })}
      />
      <OnOffSetting
        label={translate('Streak effects')}
        help={translate('When a player speeds up or chains clears, the well glows, embers and fireworks rise, a rising pulse quickens and a flame badge shows. Off turns all of it off.')}
        value={settings.streakEffects}
        onSelect={(streakEffects) => update({ streakEffects })}
      />
      <OnOffSetting
        label={translate('Leaderboard race')}
        help={translate('In a ranked Daily Marathon, your rank and the next player to pass show in the corner, and each player you pass falls away beside the well with a sound. Off hides it.')}
        value={settings.leaderboardRace}
        onSelect={(leaderboardRace) => update({ leaderboardRace })}
      />
      <section className={styles.group} aria-labelledby="reduce-motion-label">
        <span id="reduce-motion-label" className={styles.label}>{translate('Reduce motion')}</span>
        <span className={styles.help}>{translate('Stills the drifting background pieces, Cosmic laser bolts, shaking and Tactics turn animations. System follows your device’s setting.')}</span>
        <Segmented
          options={REDUCE_MOTION}
          value={settings.reduceMotion}
          onSelect={(reduceMotion) => update({ reduceMotion })}
          className={styles.threeChoices}
          labelledBy="reduce-motion-label"
        />
      </section>
      <AutoTuning learned={loadLearnedEffects()} />
    </>
  );
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** What automatic tuning has learned on this device, read-only, so support can ask for it. */
export function AutoTuning({ learned }: { learned: LearnedEffects }) {
  const rows: Array<[string, string]> = [
    [translate('Effect level'), percent(learned.quality)],
    [translate('Render resolution'), percent(renderScaleFor(learned.quality))],
    [translate('Smooth matches toward the next level'),
      learned.quality >= 1 ? '-' : `${learned.clean} / ${CLEAN_MATCHES_TO_RAISE}`],
  ];
  return (
    <section className={styles.group} aria-labelledby="auto-tuning-label" data-auto-tuning>
      <span id="auto-tuning-label" className={styles.label}>{translate('Automatic tuning')}</span>
      <span className={styles.help}>
        {translate('When frames run late during streaks, the game lowers effects and resolution, and remembers the level for this device. Reset to defaults clears it.')}
      </span>
      <dl className={styles.readout}>
        {rows.map(([label, value]) => (
          <div key={label} className={styles.readoutRow}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
