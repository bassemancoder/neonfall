import { translate } from '@/i18n';
import { useEffect, useRef } from 'react';
import { FileText } from 'lucide-react';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import styles from './CreditsScreen.module.css';

const GROUPS = [
  {
    license: 'Apache 2.0',
    credits: [
      'Google Auth Library',
      'Playwright',
      'TypeScript',
    ],
  },
  {
    license: 'ISC + MIT',
    credits: ['Lucide'],
  },
  {
    license: 'CC BY 3.0 US',
    credits: ['FluidR3 GM instrument samples'],
  },
  {
    license: 'CC BY 4.0',
    credits: ['DB-IP IP-to-Country Lite'],
  },
  {
    license: 'Pixabay Content License',
    credits: ['Original theme - Gregor Quendel', 'Four-line clear - floraphonic'],
  },
  {
    license: 'Public domain',
    credits: ['Korobeiniki melody'],
  },
];

export function CreditsScreen({ onBack, onNotices, focusNotices = false }: {
  onBack: () => void;
  onNotices: () => void;
  focusNotices?: boolean;
}) {
  const menuRef = useMenuNavigation({ id: 'credits', onBack });
  const title = useRef<HTMLHeadingElement>(null);
  const noticesButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) {
      (focusNotices ? noticesButton : title).current?.focus({ preventScroll: true });
    }
  }, [focusNotices]);
  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onBack(); }
    }}>
      <div className={styles.inner}>
        <h1 ref={title} className={styles.title} tabIndex={0} data-pad-scroll data-pad-initial>{translate('Credits & licenses')}</h1>
        <div className={styles.documents}>
          <button ref={noticesButton} type="button" className={styles.documentButton} onClick={onNotices}>
            <FileText size={18} aria-hidden="true" />{translate('License notices')}</button>
        </div>

        {GROUPS.map((group) => (
          <section key={group.license} className={styles.group} lang="en">
            <h2 className={styles.heading}>{group.license}</h2>
            <ul className={styles.list}>
              {group.credits.map((credit) => (
                <li key={credit} className={styles.item}>{credit}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </MenuScreen>
  );
}