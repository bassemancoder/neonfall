import {
  ACTION_LABELS,
  BINDABLE_ACTIONS,
  cloneBindings,
  DEFAULT_PLAYER_BINDINGS,
  describeKey,
  findConflicts,
  keyFor,
  MAX_LOCAL_PLAYERS,
  type BindableAction,
} from '@/input/bindings';
import { DEFAULT_PAD_LAYOUT, padCodeLabel } from '@/input/gamepad/padBindings';
import { DEFAULT_INPUT_SETTINGS, type InputSettings, type RotationDirectionSetting } from '@/input/settings';
import { translate, translateLabel } from '@/i18n';
import { TACTICS_FIXED_CONTROLS } from '../../tactics/tacticsInput';
import { Segmented, type Choice, type UpdateSettings } from './SettingControls';
import styles from './SettingsScreen.module.css';

const ROTATION_OPTIONS: ReadonlyArray<Choice<RotationDirectionSetting>> = [
  { value: 'cw', label: 'Clockwise' },
  { value: 'ccw', label: 'Counter-clockwise' },
];

export interface Capture {
  seat: number;
  /** A move being rebound, or null when the seat is claiming a controller. */
  action: BindableAction | null;
  device: 'key' | 'pad';
}

export const padLayoutFor = (settings: InputSettings, seat: number) =>
  settings.padBindings[seat] ?? DEFAULT_PAD_LAYOUT;

const freshPadLayouts = () =>
  Array.from({ length: MAX_LOCAL_PLAYERS }, () => cloneBindings(DEFAULT_PAD_LAYOUT));

export function ControlsSettings({ settings, update, seat, onSeat, capture, onCapture }: {
  settings: InputSettings;
  update: UpdateSettings;
  seat: number;
  onSeat: (seat: number) => void;
  capture: Capture | null;
  onCapture: (capture: Capture) => void;
}) {
  const conflicts = findConflicts(settings.playerBindings);
  const conflictedCodes = new Set(conflicts.map((conflict) => conflict.code));
  const claiming = capture?.seat === seat && capture.action === null;
  const padIndex = settings.padForSeat[seat] ?? seat;
  const sharedPad = settings.padForSeat.some((assigned, index) => index !== seat && assigned === padIndex);

  return (
    <>
      <section className={styles.group}>
        <span className={styles.label}>{translate('Tap rotates')}</span>
        <span className={styles.help}>{translate('Which way a single tap turns the piece on touch. Rebind the keyboard below.')}</span>
        <Segmented
          options={ROTATION_OPTIONS}
          value={settings.tapRotation}
          onSelect={(tapRotation) => update({ tapRotation })}
          initial
        />
      </section>

      <section className={styles.group}>
        <span className={styles.label}>{translate('Player controls')}</span>
        <span className={styles.help}>{translate('Each local player has their own key and their own controller button for every move, and either one works. Click a slot to rebind it, then press what you want. Escape cancels.')}</span>

        <div className={styles.segmented}>
          {Array.from({ length: MAX_LOCAL_PLAYERS }, (_, index) => index).map((index) => (
            <button
              key={index}
              type="button"
              aria-pressed={seat === index}
              className={`${styles.segment} ${seat === index ? styles.segmentActive : ''}`}
              onClick={() => onSeat(index)}
            >
              P{index + 1}
            </button>
          ))}
        </div>

        <div className={styles.bindings}>
          <div className={styles.bindingRow}>
            <span className={styles.bindingLabel}>{translate('Controller')}</span>
            <span />
            <button
              type="button"
              aria-label={translate('P{{seat}} controller', { seat: seat + 1 })}
              className={`${styles.bindingKey} ${claiming ? styles.bindingCapturing : ''} ${sharedPad ? styles.bindingConflict : ''}`}
              onClick={() => onCapture({ seat, action: null, device: 'pad' })}
            >
              {claiming ? translate('Press a button…') : translate('Pad {{number}}', { number: padIndex + 1 })}
            </button>
          </div>

          <div className={styles.bindingRow}>
            <span />
            <span className={styles.bindingHead}>{translate('Key')}</span>
            <span className={styles.bindingHead}>{translate('Pad')}</span>
          </div>

          {BINDABLE_ACTIONS.map((action) => {
            const binding = settings.playerBindings[seat];
            const code = binding ? keyFor(binding, action) : null;
            const raw = keyFor(padLayoutFor(settings, seat), action);
            const capturingKey = capture?.seat === seat && capture.action === action && capture.device === 'key';
            const capturingPad = capture?.seat === seat && capture.action === action && capture.device === 'pad';
            const conflicted = code !== null && conflictedCodes.has(code);

            return (
              <div key={action} className={styles.bindingRow}>
                <span className={styles.bindingLabel}>{translateLabel(ACTION_LABELS[action])}</span>
                <button
                  type="button"
                  data-pad-skip
                  className={`${styles.bindingKey} ${capturingKey ? styles.bindingCapturing : ''} ${
                    conflicted ? styles.bindingConflict : ''} ${code ? '' : styles.bindingUnset}`}
                  onClick={() => onCapture({ seat, action, device: 'key' })}
                >
                  {capturingKey ? translate('Press a key…') : code ? translateLabel(describeKey(code)) : translate('Unbound')}
                </button>
                <button
                  type="button"
                  aria-label={translate('{{action}} controller', { action: translateLabel(ACTION_LABELS[action]) })}
                  className={`${styles.bindingKey} ${capturingPad ? styles.bindingCapturing : ''} ${raw ? '' : styles.bindingUnset}`}
                  onClick={() => onCapture({ seat, action, device: 'pad' })}
                >
                  {capturingPad ? translate('Press a button…') : raw ? translateLabel(padCodeLabel(raw)) : translate('Unbound')}
                </button>
              </div>
            );
          })}
        </div>

        {conflicts.length > 0 && (
          <span className={styles.conflictWarning}>
            {translate('{{keys}} shared between players. One of them will not respond.', { keys: conflicts.map((conflict) => translateLabel(describeKey(conflict.code))).join(', ') })}
          </span>
        )}

        {sharedPad && (
          <span className={styles.conflictWarning}>
            {translate('Pad {{number}} is assigned to more than one player. They will move the same piece.', { number: padIndex + 1 })}
          </span>
        )}

        <button
          type="button"
          className={`${styles.button} ${styles.secondary} ${styles.inlineButton}`}
          onClick={() =>
            update({
              playerBindings: DEFAULT_PLAYER_BINDINGS.map(cloneBindings),
              padBindings: freshPadLayouts(),
              padForSeat: DEFAULT_INPUT_SETTINGS.padForSeat.slice(),
            })
          }
        >{translate('Reset all layouts')}</button>
      </section>

      <section className={styles.group} data-tactics-controls>
        <span className={styles.label}>{translate('Tactics controls')}</span>
        <span className={styles.help}>{translate('Shared by every player in Tactics, alongside the moves above. These cannot be changed.')}</span>
        <div className={styles.bindings}>
          <div className={styles.bindingRow}>
            <span />
            <span className={styles.bindingHead}>{translate('Key')}</span>
            <span className={styles.bindingHead}>{translate('Pad')}</span>
          </div>
          {TACTICS_FIXED_CONTROLS.map((control) => (
            <div key={control.id} className={styles.bindingRow} data-tactics-control={control.id}>
              <span className={styles.bindingLabel}>{translate(control.label)}</span>
              <span className={`${styles.bindingKey} ${styles.bindingFixed}`} data-fixed-key>
                {control.keys.map((code) => translateLabel(describeKey(code))).join(' / ')}
              </span>
              <span className={`${styles.bindingKey} ${styles.bindingFixed}`} data-fixed-pad>
                {control.pads.map((raw) => translateLabel(padCodeLabel(raw))).join(' / ')}
              </span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
