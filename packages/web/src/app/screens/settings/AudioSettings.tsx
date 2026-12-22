import { useState } from 'react';
import { SOUND_GROUPS, type SoundGroup } from '@/audio/soundGroups';
import { translate } from '@/i18n';
import type { InputSettings, MusicVersion, SoundTheme } from '@/input/settings';
import { ON_OFF, Segmented, Slider, type Choice, type UpdateAudio } from './SettingControls';
import styles from './SettingsScreen.module.css';

const SOUND_THEME_OPTIONS: ReadonlyArray<Choice<SoundTheme>> = [
  { value: 'zen', label: 'Zen' },
  { value: 'classic', label: 'Classic' },
  { value: 'retro', label: 'Retro' },
];

const MUSIC_OPTIONS: ReadonlyArray<Choice<MusicVersion>> = [
  { value: 'country', label: 'Country' },
  { value: 'original', label: 'Oldies' },
  { value: 'oriental', label: 'Oriental' },
];

export function AudioSettings({ settings, updateAudio }: { settings: InputSettings; updateAudio: UpdateAudio }) {
  const [soundsOpen, setSoundsOpen] = useState(false);
  const setSound = (group: SoundGroup, on: boolean) => {
    const muted = settings.mutedSounds.filter((id) => id !== group);
    const kinds = SOUND_GROUPS.find((entry) => entry.id === group)!.kinds;
    updateAudio({ mutedSounds: on ? muted : [...muted, group] }, on ? kinds[kinds.length - 1]! : null);
  };
  return (
    <>
      <section className={styles.group}>
        <span className={styles.label}>{translate('Sound')}</span>
        <span className={styles.help}>{translate('Pieces landing, lines clearing, and the end of a run.')}</span>
        <Segmented
          options={ON_OFF}
          value={settings.sound}
          onSelect={(sound) => updateAudio({ sound }, sound ? 'effect' : null)}
          initial
        />
        {settings.sound && (
          <Slider
            setting="soundVolume"
            label={translate('Sound volume')}
            min={0}
            max={100}
            step={5}
            value={Math.round(settings.soundVolume * 100)}
            display={`${Math.round(settings.soundVolume * 100)}%`}
            onChange={(volume) => updateAudio({ soundVolume: volume / 100 }, 'effect')}
          />
        )}
        {settings.sound && (
          <div className={styles.musicVersion} role="group" aria-labelledby="sound-theme-label" data-sound-theme>
            <span id="sound-theme-label" className={styles.label}>{translate('Sound theme')}</span>
            <span className={styles.help}>{translate('Soft bells, classic, or chiptune.')}</span>
            <Segmented
              options={SOUND_THEME_OPTIONS}
              value={settings.soundTheme}
              onSelect={(soundTheme) => updateAudio({ soundTheme }, 'theme')}
            />
          </div>
        )}
        {settings.sound && (
          <div className={styles.musicVersion} data-sound-groups>
            <span className={styles.label}>{translate('Individual sounds')}</span>
            <span className={styles.help}>{translate('Turn single sounds on or off.')}</span>
            <button
              type="button"
              className={`${styles.button} ${styles.secondary} ${styles.disclosure}`}
              aria-expanded={soundsOpen}
              aria-controls="sound-group-list"
              onClick={() => setSoundsOpen((open) => !open)}
            >
              {translate(soundsOpen ? 'Hide sounds' : 'Show sounds')}
            </button>
            {soundsOpen && (
              <div id="sound-group-list" className={styles.soundList}>
                {SOUND_GROUPS.map((group) => (
                  <div key={group.id} className={styles.soundRow} role="group" aria-labelledby={`sound-${group.id}`} data-sound-group={group.id}>
                    <span id={`sound-${group.id}`} className={styles.soundLabel}>{translate(group.label)}</span>
                    <Segmented
                      options={ON_OFF}
                      value={!settings.mutedSounds.includes(group.id)}
                      onSelect={(on) => setSound(group.id, on)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className={styles.group}>
        <span className={styles.label}>{translate('Music')}</span>
        <span className={styles.help}>{translate('A track under the game, playing here while you set it.')}</span>
        <Segmented options={ON_OFF} value={settings.music} onSelect={(music) => updateAudio({ music }, 'music')} />
        {settings.music && (
          <Slider
            setting="musicVolume"
            label={translate('Music volume')}
            min={0}
            max={100}
            step={5}
            value={Math.round(settings.musicVolume * 100)}
            display={`${Math.round(settings.musicVolume * 100)}%`}
            onChange={(volume) => updateAudio({ musicVolume: volume / 100 }, 'music')}
          />
        )}
        <div className={styles.musicVersion} role="group" aria-labelledby="music-version-label">
          <span id="music-version-label" className={styles.label}>{translate('Music version')}</span>
          <span className={styles.help}>{translate('Country, oldies, or Arabic-inspired arrangements.')}</span>
          <Segmented
            options={MUSIC_OPTIONS}
            value={settings.musicVersion}
            onSelect={(musicVersion) => updateAudio({ musicVersion }, 'music')}
          />
        </div>
      </section>
    </>
  );
}
