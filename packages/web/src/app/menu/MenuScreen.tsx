import { translate } from '@/i18n';
import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import { ArrowLeft } from 'lucide-react';
import styles from './MenuScreen.module.css';

interface MenuScreenProps {
  children: ReactNode;
  className: string;
  onBack: () => void;
  backLabel?: string;
  backPosition?: 'top' | 'bottom';
  ref?: Ref<HTMLDivElement>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}

export function MenuScreen({ children, className, onBack, backLabel = translate('Back'), backPosition = 'bottom', ref, onKeyDown }: MenuScreenProps) {
  const navigation = (
    <nav className={`${styles.footer} ${backPosition === 'top' ? styles.top : ''}`} aria-label={translate('Page navigation')}>
      <button type="button" className={styles.back} aria-label={backLabel} title={backLabel} onClick={onBack}>
        <ArrowLeft size={18} aria-hidden="true" />
        {backLabel}
      </button>
    </nav>
  );
  return (
    <div ref={ref} className={`${styles.screen} ${className} ${backPosition === 'top' ? styles.topScreen : ''}`} onKeyDown={onKeyDown}>
      {backPosition === 'top' && navigation}
      <div className={styles.content}>
        {children}
        {backPosition === 'bottom' && navigation}
      </div>
    </div>
  );
}