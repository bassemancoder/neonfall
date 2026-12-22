import { useEffect, useRef, useState } from 'react';
import type { MatchConfig } from '@neonfall/core/game';
import { makeChillRecord, newChillAttemptId, type SavedChillResult } from './chillStats';
import { recordChillResult } from '../persistence';
import { useMatchStore } from '../store';

export interface ChillResult {
  matchId: string;
  saved: SavedChillResult | null;
}

export function useChillRecord(config: MatchConfig | null, source: 'local' | 'online', playerId: string | null = null): ChillResult | null {
  const terminal = useMatchStore((state) => config?.gameMode === 'chill' && state.finished ? state : null);
  const [attemptId] = useState(newChillAttemptId);
  const processed = useRef<string | null>(null);
  const [result, setResult] = useState<ChillResult | null>(null);
  useEffect(() => {
    if (!config || !terminal || terminal !== useMatchStore.getState()) return;
    const record = makeChillRecord(config, terminal, source === 'local' ? { source } : { source, playerId }, attemptId, Date.now());
    if (!record || processed.current === record.id) return;
    processed.current = record.id;
    setResult({ matchId: config.matchId, saved: recordChillResult(record) });
  }, [config, terminal, source, playerId, attemptId]);
  return result?.matchId === config?.matchId ? result : null;
}