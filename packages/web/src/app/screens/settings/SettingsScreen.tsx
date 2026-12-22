import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronRight } from 'lucide-react';
import { MAX_LOCAL_PLAYERS, withKey, type BindableAction } from '@/input/bindings';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '@/input/settings';
import { gamepadInput, menuAction } from '@/input/gamepad/GamepadInput';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { AudioEngine } from '@/audio/AudioEngine';
import { audioSettings } from '@/audio/audioSettings';
import { forgetLearnedEffects, loadSettings, resetLocalStats, saveLanguage, saveSettings } from '../../persistence';
import { setLanguage, translate, useLanguage } from '@/i18n';
import { isLanguage, LANGUAGES, LANGUAGE_NAMES, type Language } from '@/i18n/languages';
import { AudioSettings } from './AudioSettings';
import type { UpdateAudio } from './SettingControls';
import { ControlsSettings, padLayoutFor, type Capture } from './ControlsSettings';
import { GameplaySettings } from './GameplaySettings';
import { GraphicsSettings } from './GraphicsSettings';
import { ConfirmationDialog } from './ConfirmationDialog';
import { DeleteAccountSettings } from './DeleteAccountSettings';
import { SETTINGS_SECTIONS, type SettingsSectionId } from './settingsSections';
import styles from './SettingsScreen.module.css';

/** The topic list, so the page opens on a choice rather than on every setting at once. */
function SettingsIndex({ onOpen, returning, onReset }: {
  onOpen: (section: SettingsSectionId) => void;
  returning: SettingsSectionId | null;
  onReset: () => void;
}) {
  const entries = useRef(new Map<SettingsSectionId, HTMLButtonElement>());
  useEffect(() => {
    const entry = returning && entries.current.get(returning);
    if (!entry) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') entry.dataset.padFocus = 'true';
    entry.focus();
  }, [returning]);
  return (
    <>
      <nav className={styles.topics} aria-label={translate('Settings')}>
        {SETTINGS_SECTIONS.map((section, index) => (
          <button
            key={section.id}
            ref={(element) => {
              if (element) entries.current.set(section.id, element);
              else entries.current.delete(section.id);
            }}
            type="button"
            className={styles.topic}
            data-settings-section={section.id}
            {...((returning ? section.id === returning : index === 0) ? { 'data-pad-initial': true } : {})}
            onClick={() => onOpen(section.id)}
          >
            <span>{translate(section.label)}</span>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        ))}
      </nav>
      <div className={`${styles.actions} ${styles.indexActions}`}>
        <button type="button" className={`${styles.button} ${styles.secondary}`} onClick={onReset}>
          {translate('Reset to defaults')}
        </button>
      </div>
    </>
  );
}

function GeneralSettings({ language, onLanguage }: { language: Language; onLanguage: (language: Language) => void }) {
  return (
    <section className={styles.group}>
      <label className={styles.label} htmlFor="language">{translate('Language')}</label>
      <select
        id="language"
        data-setting="language"
        data-pad-initial
        className={styles.language}
        value={language}
        onChange={(event) => {
          const next = event.currentTarget.value;
          if (isLanguage(next)) onLanguage(next);
        }}
      >
        {LANGUAGES.map((locale) => <option key={locale} value={locale} lang={locale}>{LANGUAGE_NAMES[locale]}</option>)}
      </select>
    </section>
  );
}

function DataSettings({ statsReset, resetButton, onReset }: {
  statsReset: boolean;
  resetButton: RefObject<HTMLButtonElement | null>;
  onReset: () => void;
}) {
  return (
    <section className={styles.group} aria-labelledby="local-stats-label">
      <span id="local-stats-label" className={styles.label}>{translate('Local stats')}</span>
      <span className={styles.help}>{translate('Clear personal bests and recent run history on this device. Settings and online leaderboard scores are not affected.')}</span>
      <button
        ref={resetButton}
        type="button"
        data-pad-initial
        className={`${styles.button} ${styles.secondary} ${styles.inlineButton}`}
        onClick={onReset}
      >{translate('Reset local stats')}</button>
      {statsReset && <p className={styles.help} role="status">{translate('Local stats reset.')}</p>}
    </section>
  );
}

export function SettingsScreen({ onBack }: { onBack: () => void }) {
  const language = useLanguage();
  const changeLanguage = (next: Language) => { setLanguage(next); saveLanguage(next); };
  const [settings, setSettings] = useState<InputSettings>(loadSettings);
  const [section, setSection] = useState<SettingsSectionId | null>(null);
  const [returning, setReturning] = useState<SettingsSectionId | null>(null);
  const [seat, setSeat] = useState(0);
  const [capture, setCapture] = useState<Capture | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [confirmingDeletion, setConfirmingDeletion] = useState(false);
  const [statsReset, setStatsReset] = useState(false);
  const resetStatsButton = useRef<HTMLButtonElement>(null);

  // A volume slider you cannot hear is guesswork, so this screen has its own player.
  const preview = useRef<AudioEngine | null>(null);
  useEffect(() => {
    const engine = new AudioEngine();
    preview.current = engine;
    return () => {
      engine.dispose();
      preview.current = null;
    };
  }, []);

  const update = (patch: Partial<InputSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveSettings(next);
  };

  const updateAudio: UpdateAudio = (patch, hear) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveSettings(next);

    const engine = preview.current;
    if (!engine) return;

    engine.configure(hear === 'music' ? audioSettings(next) : { ...audioSettings(next), music: false });
    if (hear === 'effect') engine.play('lock');
    else if (hear === 'theme') engine.preview(['lock', 'clear', 'fourLineClear']);
    else if (hear !== null && hear !== 'music') engine.preview([hear]);
  };

  // While capturing, the next key press becomes the binding instead of reaching the page.
  useEffect(() => {
    if (!capture) return;

    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      const action = capture.action;
      if (event.code === 'Escape' || capture.device !== 'key' || !action) {
        setCapture(null);
        return;
      }

      const bindings = settings.playerBindings.map((binding, index) =>
        index === capture.seat ? withKey(binding, action, event.code) : binding,
      );
      update({ playerBindings: bindings });
      setCapture(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });

  useLayoutEffect(() => {
    if (!capture) return;
    return gamepadInput.subscribe({
      priority: 30,
      systemBack: () => setCapture(null),
      press: (code) => {
        const action = menuAction(code);
        if (action === 'menu' || (capture.device === 'key' && action === 'back')) {
          setCapture(null);
          return;
        }
        if (capture.device !== 'pad') return;
        const [prefix, raw] = code.split(':');
        if (raw.startsWith('menu') || raw.startsWith('scroll')) return;
        if (capture.action) {
          const layouts = Array.from({ length: MAX_LOCAL_PLAYERS }, (_, index) =>
            index === capture.seat
              ? withKey(padLayoutFor(settings, index), capture.action as BindableAction, raw)
              : padLayoutFor(settings, index),
          );
          update({ padBindings: layouts });
        } else {
          const seats = Array.from({ length: MAX_LOCAL_PLAYERS }, (_, index) => settings.padForSeat[index] ?? index);
          seats[capture.seat] = Number(prefix.slice(3));
          update({ padForSeat: seats });
        }
        setCapture(null);
      },
    });
  }, [capture]);

  // Back climbs one level: an open section returns to the list, and the list leaves the page.
  const back = () => {
    if (!section) {
      onBack();
      return;
    }
    setCapture(null);
    setStatsReset(false);
    setReturning(section);
    setSection(null);
  };

  // Each level names its own starting control, so no earlier visit can reclaim focus.
  const menuRef = useMenuNavigation({
    id: section ? `settings:${section}` : 'settings',
    enabled: !confirmingReset && !confirmingDeletion,
    restoreFocus: false,
    onBack: back,
    onAdjust: (element, direction) => {
      if (element instanceof HTMLSelectElement && element.dataset.setting === 'language') {
        const index = Math.max(0, Math.min(LANGUAGES.length - 1, LANGUAGES.indexOf(language) + direction));
        changeLanguage(LANGUAGES[index]);
        return true;
      }
      if (!(element instanceof HTMLInputElement) || element.type !== 'range') return false;
      const value = Math.max(Number(element.min), Math.min(Number(element.max), Number(element.value) + direction * Number(element.step || 1)));
      switch (element.dataset.setting) {
        case 'softDropMultiplier': update({ softDropMultiplier: value }); break;
        case 'soundVolume': updateAudio({ soundVolume: value / 100 }, 'effect'); break;
        case 'musicVolume': updateAudio({ musicVolume: value / 100 }, 'music'); break;
        case 'dasTicks': update({ dasTicks: value }); break;
        case 'arrTicks': update({ arrTicks: value }); break;
      }
      return true;
    },
  });

  const open = SETTINGS_SECTIONS.find((entry) => entry.id === section);

  return (
    <MenuScreen
      ref={menuRef}
      className={styles.screen}
      onBack={back}
      backLabel={translate(section ? 'Back' : 'Done')}
    >
      <div className={styles.inner}>
        <h1 className={styles.title}>{translate('Settings')}</h1>
        {open && <h2 className={styles.sectionTitle} data-settings-open={open.id}>{translate(open.label)}</h2>}
        {section === null && (
          <SettingsIndex
            returning={returning}
            onOpen={(next) => { setReturning(null); setSection(next); }}
            onReset={() => {
              forgetLearnedEffects();
              updateAudio(DEFAULT_INPUT_SETTINGS, 'music');
            }}
          />
        )}
        {section === 'general' && <GeneralSettings language={language} onLanguage={changeLanguage} />}
        {section === 'gameplay' && <GameplaySettings settings={settings} update={update} />}
        {section === 'controls' && (
          <ControlsSettings
            settings={settings}
            update={update}
            seat={seat}
            onSeat={setSeat}
            capture={capture}
            onCapture={setCapture}
          />
        )}
        {section === 'audio' && <AudioSettings settings={settings} updateAudio={updateAudio} />}
        {section === 'graphics' && <GraphicsSettings settings={settings} update={update} />}
        {section === 'data' && (
          <>
            <DataSettings
              statsReset={statsReset}
              resetButton={resetStatsButton}
              onReset={() => {
                setCapture(null);
                setStatsReset(false);
                setConfirmingReset(true);
              }}
            />
            <DeleteAccountSettings onDialog={setConfirmingDeletion} />
          </>
        )}
      </div>
      {confirmingReset && (
        <ResetLocalStatsDialog
          onCancel={() => {
            setConfirmingReset(false);
            resetStatsButton.current?.focus();
          }}
          onReset={() => {
            setConfirmingReset(false);
            setStatsReset(true);
            resetStatsButton.current?.focus();
          }}
        />
      )}
    </MenuScreen>
  );
}

function ResetLocalStatsDialog({ onCancel, onReset }: { onCancel: () => void; onReset: () => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <ConfirmationDialog
      id="reset-local-stats"
      title={translate('Reset local stats?')}
      message={translate('This permanently clears personal bests and recent run history for every mode on this device. Your settings, player identity, and online leaderboard scores will stay unchanged.')}
      alert={failed ? translate('Could not reset local stats. Your saved data has not been changed.') : null}
      confirmLabel={translate('Reset local stats')}
      onCancel={onCancel}
      onConfirm={(close) => {
        try {
          resetLocalStats();
        } catch (error) {
          console.error('Could not reset local stats:', error);
          setFailed(true);
          return;
        }
        close();
        onReset();
      }}
    />
  );
}
