import type { ReactNode } from 'react';
import type { SoundKind } from '@/audio/AudioEngine';
import { translateLabel } from '@/i18n';
import type { InputSettings } from '@/input/settings';
import styles from './SettingsScreen.module.css';

export type UpdateSettings = (patch: Partial<InputSettings>) => void;
/** `hear` previews the change: the drop, the theme, the music, or one particular sound. */
export type UpdateAudio = (patch: Partial<InputSettings>, hear: 'effect' | 'theme' | 'music' | SoundKind | null) => void;

export interface Choice<T> {
  value: T;
  label: string;
}

export const ON_OFF: ReadonlyArray<Choice<boolean>> = [
  { value: true, label: 'On' },
  { value: false, label: 'Off' },
];

/** One button per option; the pressed one is the current value. */
export function Segmented<T extends string | boolean>({ options, value, onSelect, initial = false, className = '', labelledBy }: {
  options: ReadonlyArray<Choice<T>>;
  value: T;
  onSelect: (value: T) => void;
  initial?: boolean;
  className?: string;
  labelledBy?: string;
}) {
  return (
    <div
      className={`${styles.segmented} ${className}`}
      {...(labelledBy ? { role: 'group', 'aria-labelledby': labelledBy } : {})}
    >
      {options.map((option, index) => (
        <button
          key={String(option.value)}
          type="button"
          data-pad-initial={(initial && index === 0) || undefined}
          aria-pressed={value === option.value}
          className={`${styles.segment} ${value === option.value ? styles.segmentActive : ''}`}
          onClick={() => onSelect(option.value)}
        >
          {translateLabel(option.label)}
        </button>
      ))}
    </div>
  );
}

export function OnOffSetting({ label, help, value, onSelect, initial = false }: {
  label: string;
  help: string;
  value: boolean;
  onSelect: (value: boolean) => void;
  initial?: boolean;
}) {
  return (
    <section className={styles.group}>
      <span className={styles.label}>{label}</span>
      <span className={styles.help}>{help}</span>
      <Segmented options={ON_OFF} value={value} onSelect={onSelect} initial={initial} />
    </section>
  );
}

/** A range whose `setting` name lets controller Left/Right adjust it through the screen's handler. */
export function Slider({ setting, label, min, max, step, value, display, onChange }: {
  setting: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  display: ReactNode;
  onChange: (value: number) => void;
}) {
  return (
    <div className={styles.sliderRow}>
      <input
        type="range"
        className={styles.slider}
        min={min}
        max={max}
        step={step}
        value={value}
        data-setting={setting}
        aria-label={label}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <span className={styles.sliderValue}>{display}</span>
    </div>
  );
}
