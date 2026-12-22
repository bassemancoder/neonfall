import { useCallback, useEffect, useRef, useState } from 'react';
import type { PartyCommand, PartyView } from '@neonfall/core/net/party';
import { createParty, joinParty, leaveParty, pollParty, sendPartyCommand } from '@/net/party';

const STORAGE_KEY = 'neonfall.party.v1';
const POLL_MS = 1_000;

interface PartyLease {
  base: string;
  code: string;
  token: string;
}

function loadLease(): PartyLease | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PartyLease>;
    return typeof value.base === 'string' && typeof value.code === 'string' && typeof value.token === 'string'
      ? { base: value.base, code: value.code, token: value.token } : null;
  } catch {
    return null;
  }
}

function saveLease(lease: PartyLease | null): void {
  try {
    if (lease) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(lease));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // A tab without storage keeps the party in memory only.
  }
}

export interface PartySession {
  active: boolean;
  code: string | null;
  view: PartyView | null;
  /** Server clock minus this device's, from the latest poll. */
  offsetMs: number;
  error: string | null;
  /** Set once when the party ends for this member (closed, kicked or left). */
  ended: string | null;
  create: (name: string) => Promise<string | null>;
  /**
   * 'party' joined; 'room' the code is not a party; 'cancelled' when `stillWanted` turned false before the
   * reply (the join is undone, never adopted); otherwise an error message.
   */
  join: (code: string, name: string, stillWanted?: () => boolean) => Promise<'party' | 'room' | 'cancelled' | string>;
  leave: () => void;
  command: (command: PartyCommand) => Promise<string | null>;
  clearEnded: () => void;
}

/** Lives above the screens, so a member stays in the party (and keeps polling) while playing a game. */
export function usePartySession(enabled: boolean): PartySession {
  const [lease, setLease] = useState<PartyLease | null>(loadLease);
  const [view, setView] = useState<PartyView | null>(null);
  const [offsetMs, setOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const leaseRef = useRef(lease);
  useEffect(() => { leaseRef.current = lease; }, [lease]);

  const adopt = useCallback((next: PartyLease | null, first: PartyView | null) => {
    saveLease(next);
    leaseRef.current = next;
    setLease(next);
    setView(first);
    if (first) setOffset(first.serverNow - Date.now());
    setError(null);
  }, []);

  const end = useCallback((message: string) => {
    adopt(null, null);
    setEnded(message);
  }, [adopt]);

  useEffect(() => {
    if (!lease || !enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const reply = await pollParty(lease.base, lease.code, lease.token);
      if (stopped || leaseRef.current !== lease) return;
      if (reply.ok) {
        setView(reply.value);
        setOffset(reply.value.serverNow - Date.now());
        setError(null);
      } else if (reply.status === 404) {
        end(reply.message);
        return;
      } else setError(reply.message);
      timer = setTimeout(() => void poll(), POLL_MS + Math.floor(Math.random() * 250));
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [lease, enabled, end]);

  const create = useCallback(async (name: string) => {
    try {
      const reply = await createParty(name);
      if (!reply.ok) return reply.message;
      adopt({ base: reply.value.base, code: reply.value.code, token: reply.value.token }, reply.value.view);
      return null;
    } catch {
      return 'The party server could not be reached.';
    }
  }, [adopt]);

  const join = useCallback(async (code: string, name: string, stillWanted: () => boolean = () => true) => {
    try {
      const reply = await joinParty(code, name);
      if (!stillWanted()) {
        // Abandoned while the reply was on its way: undo a fresh membership, but never leave a party this tab is in.
        if (reply?.ok && leaseRef.current?.code !== reply.value.code) {
          void leaveParty(reply.value.base, reply.value.code, reply.value.token).catch(() => undefined);
        }
        return 'cancelled' as const;
      }
      if (!reply) return 'room' as const;
      if (!reply.ok) return reply.message;
      adopt({ base: reply.value.base, code: reply.value.code, token: reply.value.token }, reply.value.view);
      return 'party' as const;
    } catch {
      return 'room' as const;
    }
  }, [adopt]);

  const leave = useCallback(() => {
    const current = leaseRef.current;
    if (current) void leaveParty(current.base, current.code, current.token).catch(() => undefined);
    adopt(null, null);
  }, [adopt]);

  const command = useCallback(async (next: PartyCommand) => {
    const current = leaseRef.current;
    if (!current) return 'You are not in a party.';
    try {
      const reply = await sendPartyCommand(current.base, current.code, current.token, next);
      if (leaseRef.current !== current) return null;
      if (reply.ok) {
        setView(reply.value);
        return null;
      }
      if (reply.status === 404) end(reply.message);
      return reply.message;
    } catch {
      return 'The party server could not be reached.';
    }
  }, [end]);

  const clearEnded = useCallback(() => setEnded(null), []);
  return { active: lease !== null, code: lease?.code ?? null, view, offsetMs, error, ended, create, join, leave, command, clearEnded };
}
