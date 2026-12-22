import type { ReactNode } from 'react';
import styles from './MenuHeader.module.css';

export function MenuHeader({ title, children }: { title?: ReactNode; children?: ReactNode }) {
  return (
    <header className={styles.header}>
      <div className={styles.brand}>
        <h1 className={styles.wordmark}>Neonfall</h1>
        <span className={styles.beta}>Beta</span>
      </div>
      {title && <h2 className={styles.title}>{title}</h2>}
      {children}
    </header>
  );
}