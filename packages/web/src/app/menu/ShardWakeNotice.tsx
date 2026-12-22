import { useSyncExternalStore } from 'react';
import { translate } from '@/i18n';
import { shardWaking, subscribeShardWake } from '@/net/shardWake';
import styles from './ShardWakeNotice.module.css';

/** True while a sleeping shard is taking more than a moment to start (see net/shardWake.ts). */
export function useShardWaking(): boolean {
  return useSyncExternalStore(subscribeShardWake, shardWaking, () => false);
}

/** A quiet status line shown only while the server wakes; it has no focusable parts. */
export function ShardWakeNotice({ className }: { className?: string }) {
  const waking = useShardWaking();
  return waking
    ? <p className={className ? `${styles.notice} ${className}` : styles.notice} role="status" data-shard-waking>{translate('Waking the server…')}</p>
    : null;
}
