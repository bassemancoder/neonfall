import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import type { RotationMode } from '@neonfall/core/engine/types';
import {
  MAX_ARR_TICKS,
  MAX_DAS_TICKS,
  MAX_SOFT_DROP_MULTIPLIER,
  MIN_DAS_TICKS,
  MIN_SOFT_DROP_MULTIPLIER,
} from '@neonfall/core/engine/timing';
import { translate } from '@/i18n';
import type { InputSettings } from '@/input/settings';
import { OnOffSetting, Segmented, Slider, type Choice, type UpdateSettings } from './SettingControls';
import styles from './SettingsScreen.module.css';

const ROTATION_MODES: ReadonlyArray<Choice<RotationMode>> = [
  { value: 'srs', label: 'Standard (SRS)' },
  { value: 'stable', label: 'Stable alignment' },
];

const ticksToMs = (ticks: number) => Math.round((ticks / TICKS_PER_SECOND) * 1000);

export function GameplaySettings({ settings, update }: { settings: InputSettings; update: UpdateSettings }) {
  return (
    <>
      <section className={styles.group} aria-labelledby="rotation-mode-label">
        <span id="rotation-mode-label" className={styles.label}>{translate('Rotation mode')}</span>
        <Segmented
          options={ROTATION_MODES}
          value={settings.rotationMode}
          onSelect={(rotationMode) => update({ rotationMode })}
          initial
          className={styles.rotationModes}
          labelledBy="rotation-mode-label"
        />
      </section>

      <section className={styles.group}>
        <span className={styles.label}>{translate('Soft drop speed')}</span>
        <span className={styles.help}>{translate('How much faster the piece falls while the down key is held. Takes effect on the next game.')}</span>
        <Slider
          setting="softDropMultiplier"
          label={translate('Soft drop speed')}
          min={MIN_SOFT_DROP_MULTIPLIER}
          max={MAX_SOFT_DROP_MULTIPLIER}
          step={1}
          value={settings.softDropMultiplier}
          display={`${settings.softDropMultiplier}×`}
          onChange={(softDropMultiplier) => update({ softDropMultiplier })}
        />
      </section>

      <OnOffSetting
        label={translate('Hold to slide')}
        help={translate('When on, holding a move key slides the piece across the board. Turn it off if holding left while you reach for rotate makes the piece run away.')}
        value={settings.autoShift}
        onSelect={(autoShift) => update({ autoShift })}
      />

      {settings.autoShift && (
        <section className={styles.group}>
          <span className={styles.label}>{translate('Auto shift delay')}</span>
          <span className={styles.help}>{translate('How long a move key must be held before the piece starts sliding on its own.')}</span>
          <Slider
            setting="dasTicks"
            label={translate('Auto shift delay')}
            min={MIN_DAS_TICKS}
            max={MAX_DAS_TICKS}
            step={1}
            value={settings.dasTicks}
            display={`${ticksToMs(settings.dasTicks)}ms`}
            onChange={(dasTicks) => update({ dasTicks })}
          />
        </section>
      )}

      {settings.autoShift && (
        <section className={styles.group}>
          <span className={styles.label}>{translate('Auto shift speed')}</span>
          <span className={styles.help}>{translate('The gap between steps once sliding starts. Zero slides straight to the wall.')}</span>
          <Slider
            setting="arrTicks"
            label={translate('Auto shift speed')}
            min={0}
            max={MAX_ARR_TICKS}
            step={1}
            value={settings.arrTicks}
            display={settings.arrTicks === 0 ? translate('Wall') : `${ticksToMs(settings.arrTicks)}ms`}
            onChange={(arrTicks) => update({ arrTicks })}
          />
        </section>
      )}

      <OnOffSetting
        label={translate('Focus my board')}
        help={translate('In multiplayer, give my board the screen and shrink everyone else into a strip beside it. Worth it on a phone, where an even split leaves every board too narrow to read.')}
        value={settings.focusLocalBoard}
        onSelect={(focusLocalBoard) => update({ focusLocalBoard })}
      />

      <OnOffSetting
        label={translate('Screen rotation')}
        help={translate('When on, the game turns with your device, which gives six-player games more room in landscape. When off, it stays upright where the browser allows: in the installed app or fullscreen.')}
        value={settings.allowRotation}
        onSelect={(allowRotation) => update({ allowRotation })}
      />
    </>
  );
}
