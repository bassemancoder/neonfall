import { translate } from '@/i18n';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { MenuScreen } from '../../menu/MenuScreen';
import styles from './HelpScreen.module.css';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { HELP_TOPICS, type HelpTopicId } from './helpTopics';

/** The subject list, so the page opens on a choice rather than on every rule at once. */
function HelpIndex({ onOpen, returning }: { onOpen: (topic: HelpTopicId) => void; returning: HelpTopicId | null }) {
  const entries = useRef(new Map<HelpTopicId, HTMLButtonElement>());
  useEffect(() => {
    const entry = returning && entries.current.get(returning);
    if (!entry) return;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') entry.dataset.padFocus = 'true';
    entry.focus();
  }, [returning]);
  return (
    <nav className={styles.topics} aria-label={translate('How to play')}>
      {HELP_TOPICS.map((topic, index) => (
        <button
          key={topic.id}
          ref={(element) => {
            if (element) entries.current.set(topic.id, element);
            else entries.current.delete(topic.id);
          }}
          type="button"
          className={styles.topic}
          data-help-topic={topic.id}
          {...((returning ? topic.id === returning : index === 0) ? { 'data-pad-initial': true } : {})}
          onClick={() => onOpen(topic.id)}
        >
          <span>{translate(topic.label)}</span>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      ))}
    </nav>
  );
}

export function HelpScreen({ onBack }: { onBack: () => void }) {
  const [topic, setTopic] = useState<HelpTopicId | null>(null);
  const [returning, setReturning] = useState<HelpTopicId | null>(null);
  const open = HELP_TOPICS.find((entry) => entry.id === topic);
  // Back climbs one level: an open topic returns to the list, and the list leaves the page.
  const back = () => {
    if (!topic) {
      onBack();
      return;
    }
    setReturning(topic);
    setTopic(null);
  };
  // The list and each topic name their own starting control, so no earlier visit can reclaim focus.
  const menuRef = useMenuNavigation({ id: topic ? `help:${topic}` : 'help', restoreFocus: false, onBack: back });
  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={back}>
      <div className={styles.inner}>
        <h1 className={styles.title}>{translate('How to play')}</h1>
        {open
          ? <open.Content />
          : <HelpIndex returning={returning} onOpen={(next) => { setReturning(null); setTopic(next); }} />}
      </div>
    </MenuScreen>
  );
}
