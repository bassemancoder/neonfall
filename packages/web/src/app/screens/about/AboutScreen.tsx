import { translate } from '@/i18n';
import { useEffect, useRef } from 'react';
import type { NetworkPermission } from '@/net/connectivity';
import { MenuScreen } from '../../menu/MenuScreen';
import { MenuHeader } from '../../menu/MenuHeader';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import styles from './AboutScreen.module.css';

export type AboutFocus = 'credits' | 'legal' | 'privacy' | 'serverStatus';

export function AboutScreen({ network, focus, onBack, onCredits, onServerStatus, onLegal, onPrivacy }: {
  network: NetworkPermission;
  focus?: AboutFocus;
  onBack: () => void;
  onCredits: () => void;
  onServerStatus: () => void;
  onLegal: () => void;
  onPrivacy: () => void;
}) {
  const menuRef = useMenuNavigation({ id: 'about', onBack });
  const creditsButton = useRef<HTMLButtonElement>(null);
  const serverStatusButton = useRef<HTMLButtonElement>(null);
  const legalButton = useRef<HTMLButtonElement>(null);
  const privacyButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (document.activeElement !== document.body || !focus) return;
    ({ credits: creditsButton, legal: legalButton, privacy: privacyButton, serverStatus: serverStatusButton })[focus].current?.focus();
  }, [focus]);

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack}>
      <div className={styles.inner}>
        <MenuHeader title={translate('About')} />
        <div className={styles.entries}>
          <button ref={serverStatusButton} type="button" className={styles.entry} disabled={network.mode !== 'online'}
            data-pad-initial={network.mode === 'online' || undefined}
            onClick={onServerStatus} data-server-status-entry>{translate('Server status')}</button>
          <button ref={legalButton} type="button" lang="en" data-pad-initial={network.mode !== 'online' || undefined}
            className={styles.entry} onClick={onLegal}>
            Terms &amp; legal notice
          </button>
          <button ref={privacyButton} type="button" lang="en" className={styles.entry} onClick={onPrivacy} data-privacy-entry>
            Privacy &amp; data
          </button>
          <button ref={creditsButton} type="button" className={styles.entry} onClick={onCredits}>
            {translate('Credits & licenses')}
          </button>
        </div>
        <p className={styles.disclaimer}>{translate('Neonfall was developed with the assistance of AI.')}</p>
      </div>
    </MenuScreen>
  );
}
