import { useEffect, useRef, useState } from 'react';

interface Clock {
  turn: number;
  spent: number;
  since: number | null;
}

/** Seconds a turn has been actively played, excluding pauses and hand-overs. */
export function useTurnClock(turn: number, running: boolean): { seconds: number; read: () => number } {
  const clock = useRef<Clock>({ turn, spent: 0, since: null });
  const [elapsed, setElapsed] = useState({ turn, ms: 0 });

  const read = (): number => {
    const current = clock.current;
    if (current.turn !== turn) return 0;
    return (current.spent + (current.since === null ? 0 : performance.now() - current.since)) / 1000;
  };

  useEffect(() => {
    if (clock.current.turn !== turn) clock.current = { turn, spent: 0, since: null };
    const current = clock.current;
    const publish = () => setElapsed({ turn, ms: current.spent + (current.since === null ? 0 : performance.now() - current.since) });
    if (!running) { publish(); return; }
    current.since = performance.now();
    publish();
    const timer = window.setInterval(publish, 250);
    return () => {
      window.clearInterval(timer);
      if (current.since !== null) current.spent += performance.now() - current.since;
      current.since = null;
    };
  }, [turn, running]);

  // A reading left over from the previous turn must never count against the new one.
  return { seconds: elapsed.turn === turn ? elapsed.ms / 1000 : 0, read };
}
