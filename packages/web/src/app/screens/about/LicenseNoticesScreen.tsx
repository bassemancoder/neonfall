import { translate } from '@/i18n';
import { useEffect, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import styles from './LicenseNoticesScreen.module.css';

type NoticeState = { status: 'loading' } | { status: 'ready'; text: string } | { status: 'error' };

export function LicenseNoticesScreen({ onBack }: { onBack: () => void }) {
  const menuRef = useMenuNavigation({ id: 'license-notices', onBack });
  const title = useRef<HTMLHeadingElement>(null);
  const [state, setState] = useState<NoticeState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (document.activeElement === document.body) title.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    void fetch('/third-party-notices.txt', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok || !response.headers.get('content-type')?.includes('text/plain')) {
          throw new Error('License notices are unavailable.');
        }
        const text = await response.text();
        if (!text.trim()) throw new Error('License notices are empty.');
        if (!controller.signal.aborted) setState({ status: 'ready', text });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error' });
      });
    return () => controller.abort();
  }, [attempt]);

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={onBack} backPosition="top" onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onBack(); }
    }}>
      <div className={styles.inner}>
        <h1 ref={title} className={styles.title} tabIndex={0} data-pad-scroll data-pad-initial>{translate('License notices')}</h1>
        {state.status === 'loading' && <p className={styles.status} role="status">{translate('Loading notices...')}</p>}
        {state.status === 'error' && <div className={styles.status}>
          <p role="alert">{translate('Could not load license notices.')}</p>
          <button type="button" className={styles.retry} onClick={() => {
            title.current?.focus({ preventScroll: true });
            setAttempt((current) => current + 1);
          }}>
            <RotateCw size={18} aria-hidden="true" />{translate('Retry')}</button>
        </div>}
        {state.status === 'ready' && <article aria-label="Third-party license notices" lang="en" className={styles.document}>
          {state.text.replaceAll('\r\n', '\n').split(/^={72}$/m).map((block, index) => index % 2 === 1
            ? <h2 key={index} className={styles.heading}>{block.trim()}</h2>
            : <div key={index} className={styles.text}>{block.trim()}</div>)}
        </article>}
      </div>
    </MenuScreen>
  );
}