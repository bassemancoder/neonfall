import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Blocks, Coins, Flame, MessageCircle, Timer, Wind, Zap } from 'lucide-react';
import {
  tacticsCurrentPlayer, tacticsHeatMultiplier, tacticsTimePenalty, tacticsTotalTurns,
  TACTICS_FREE_SECONDS, TACTICS_MARKET_CHOICES, TACTICS_MAX_HEAT, TACTICS_SPEED_BONUS, TACTICS_TURN_SECONDS,
  type TacticsAction, type TacticsStep, type TacticsTurn, type TacticsView,
} from '@neonfall/core/engine/tactics';
import type { PieceType } from '@neonfall/core/engine/pieces';
import { getLanguage, translate, translateLabel } from '@/i18n';
import { displayGamerTag, TaggedName, useTagIdentities, type TagIdentity } from '../account/gamerTagIdentity';
import { LOBBY_FEEDBACK_LABELS } from '../format';
import hud from '../hud/Overlay.module.css';
import type { TacticsSay } from './tacticsSay';
import { bindingsFromSettings } from '@/input/bindings';
import { gamepadInput } from '@/input/gamepad/GamepadInput';
import { DEFAULT_PAD_LAYOUT } from '@/input/gamepad/padBindings';
import type { TacticsFrame } from '@/render/TacticsRenderer';
import { loadSettings } from '../persistence';
import {
  canSwap, chipAwards, draftFrame, draftTurn, nextAction, startDraft, stepDraft,
  type LandedAwards, type TacticsDraft,
} from './draft';
import type { PlayingAnimation } from './animation';
import { PiecePreview } from './PiecePreview';
import { TacticsBackdrop } from './TacticsBackdrop';
import { TacticsBoard } from './TacticsBoard';
import { keyCommand, padCommand, type TacticsCommand } from './tacticsInput';
import { TacticsControls } from './tacticsControls';
import { useTurnClock } from './useTurnClock';
import styles from './TacticsTable.module.css';

/** Drains across the turn; the notch marks where free time ends and the clock starts costing points. */
function TimeBar({ seconds }: { seconds: number | null }) {
  if (seconds === null) return <div className={styles.timeBar} aria-hidden="true" data-idle />;
  const left = Math.max(0, TACTICS_TURN_SECONDS - seconds);
  const phase = seconds < TACTICS_FREE_SECONDS ? 'free' : left <= 10 ? 'final' : 'overtime';
  return (
    <div className={styles.timeBar} data-phase={phase} role="progressbar" aria-label={translate('Turn time left')}
      aria-valuemin={0} aria-valuemax={TACTICS_TURN_SECONDS} aria-valuenow={Math.ceil(left)}>
      <span className={styles.timeFill} style={{ width: `${(left / TACTICS_TURN_SECONDS) * 100}%` }} />
      <span className={styles.timeNotch}
        style={{ left: `${((TACTICS_TURN_SECONDS - TACTICS_FREE_SECONDS) / TACTICS_TURN_SECONDS) * 100}%` }} />
    </div>
  );
}

function TurnTimer({ seconds }: { seconds: number }) {
  const whole = Math.floor(seconds);
  const free = TACTICS_FREE_SECONDS - whole;
  if (free > 0) {
    return (
      <span className={styles.timer} role="timer"
        aria-label={translate('Free time left: {{seconds}} seconds, +{{points}} if you drop now', { seconds: free, points: TACTICS_SPEED_BONUS })}>
        <Timer size={14} aria-hidden="true" />{free}<small>+{TACTICS_SPEED_BONUS}</small>
      </span>
    );
  }
  const left = Math.max(0, TACTICS_TURN_SECONDS - whole);
  const penalty = tacticsTimePenalty(whole);
  return (
    <span className={`${styles.timer} ${styles.overtime}`} role="timer"
      aria-label={translate('Time penalty {{points}}, piece drops in {{seconds}} seconds', { points: penalty, seconds: left })}>
      <Timer size={14} aria-hidden="true" />−{penalty}<small>{left}s</small>
    </span>
  );
}

export interface TacticsSeatView {
  name: string;
  /** Online seats only; local seats show no marker. */
  identity?: TagIdentity;
  color: string;
  bot: boolean;
}

export function seatName(seat: TacticsSeatView | undefined): string {
  return seat ? displayGamerTag(seat.name, seat.identity) : '';
}

interface TacticsTableProps {
  state: TacticsView;
  seats: readonly TacticsSeatView[];
  /** Input is listened for at all; false while an overlay owns the controls. */
  controls: boolean;
  /** This device steers the current turn. */
  active: boolean;
  /** Someone else's move being shown, such as a CPU playing its path out. */
  preview: TacticsDraft | null;
  status: string;
  /** Turns run on the clock: free time, then a point lost every few seconds, then a forced drop. */
  timed: boolean;
  /** Replaces the Menu label, such as Results while reviewing a finished board. */
  menuLabel?: string;
  /** Seconds measured elsewhere, such as by the server; the table then never drops on its own. */
  clockSeconds?: number;
  /** Every change to the local draft, for showing it to other devices. */
  onDraft?: (draft: TacticsDraft) => void;
  /** A hold swap on this device, for its sound. */
  onHold?: () => void;
  onSubmit: (turn: TacticsTurn) => void;
  onMenu: () => void;
  /** The screen's overlays: pause, hand-over and results cards cover the table. */
  children?: ReactNode;
  /** A row under the well, such as the playback controls. */
  footer?: ReactNode;
  /** The last turn's burn or clear, played over the board; no piece is shown meanwhile. */
  animation?: PlayingAnimation | null;
  /** Advanced: no points, burn, blow or fall preview while a piece is steered or watched. */
  advanced?: boolean;
  /** What the turn that just locked gave each seat, shown on the score chips for a moment. */
  landed?: LandedAwards | null;
  /** Online only: the side panel's Say button opens the room's presets. */
  onSay?: () => void;
  sayOpen?: boolean;
  /** Online only: live Say presets, under the sender's score chip or in the watchers' line. */
  says?: readonly TacticsSay[];
}

/** Narrow chips cannot hold their bubbles side by side, so a bubble that would overlap an earlier one drops a lane. */
function useSayLanes(says: readonly TacticsSay[] | undefined) {
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const root = header.current;
    if (!root || !says) return;
    const place = () => {
      const lanes: { left: number; right: number }[][] = [];
      for (const slot of root.querySelectorAll<HTMLElement>('[data-say-slot]')) {
        slot.style.removeProperty('--say-lane');
        const { left, right, width } = slot.getBoundingClientRect();
        if (width === 0) continue;
        let lane = 0;
        while (lanes[lane]?.some((placed) => left < placed.right + SAY_GAP && right > placed.left - SAY_GAP)) lane++;
        (lanes[lane] ??= []).push({ left, right });
        if (lane > 0) slot.style.setProperty('--say-lane', String(lane));
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(root);
    return () => observer.disconnect();
  }, [says]);
  return header;
}

const SAY_GAP = 4;

/** A seat's latest Say preset under its score chip; the first and last chips align to the edge so it never clips. */
function SeatSay({ say, seat }: { say: TacticsSay | undefined; seat: TacticsSeatView }) {
  return (
    <span className={styles.say} data-say-slot role="status" aria-live="polite" aria-atomic="true"
      aria-label={translate('{{name}} feedback', { name: seatName(seat) })}>
      {say && <span key={say.sequence} className={styles.sayBubble} data-tactics-say-bubble={say.preset}>
        <span className={hud.srOnly}>{seatName(seat)}: </span>{translateLabel(LOBBY_FEEDBACK_LABELS[say.preset])}
      </span>}
    </span>
  );
}

const STEPS: readonly TacticsCommand[] = ['left', 'right', 'down', 'cw', 'ccw', 'flip', 'tilt'];
const EXTRAS: ReadonlySet<TacticsCommand> = new Set(['action', 'pick0', 'pick1', 'nextPick']);

const ACTION_ICONS = { build: Blocks, burn: Zap, blow: Wind } as const;

function actionLabel(action: TacticsAction): string {
  return action === 'burn' ? translate('Burn') : action === 'blow' ? translate('Blow') : translate('Build');
}

export function formatMultiplier(heat: number): string {
  return tacticsHeatMultiplier(heat).toLocaleString(getLanguage());
}

/** The seat number printed on that player's cells, so the header and the board match. */
export function SeatBadge({ seat, color }: { seat: number; color: string }) {
  return <span className={styles.seatBadge} style={{ background: color }} aria-hidden="true">{seat + 1}</span>;
}

/** Every seat's hold in seat order, which never changes; only the current seat lights up and can be pressed. */
export function HoldList({ seats, holds, current, holding, swappable, onHold }: {
  seats: readonly TacticsSeatView[];
  holds: readonly (PieceType | undefined)[];
  current: number;
  holding: boolean;
  swappable: boolean;
  onHold: () => void;
}) {
  return (
    <ol className={styles.holds} aria-label={translate('Holds')}>
      {seats.map((entry, index) => {
        const type = holds[index];
        const content = <><SeatBadge seat={index} color={entry.color} />{type && <PiecePreview type={type} size="medium" />}</>;
        return (
          <li key={index} data-tactics-hold={index} aria-current={index === current ? 'step' : undefined}
            aria-label={translate('{{name}} holds {{piece}}', { name: seatName(entry), piece: type ?? '' })}>
            {index === current
              ? <button type="button" className={`${styles.holdSlot} ${styles.holdCurrent}`} disabled={!swappable}
                style={{ '--seat-color': entry.color } as CSSProperties} aria-pressed={holding}
                aria-label={translate('Hold: {{piece}}', { piece: type ?? '' })}
                onMouseDown={(event) => event.preventDefault()} onClick={onHold}>{content}</button>
              : <span className={styles.holdSlot}>{content}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function AwardDelta({ points, landed }: { points: number; landed: boolean }) {
  if (points === 0) return null;
  const label = landed
    ? points > 0
      ? translate('Gained {{points}} this turn', { points })
      : translate('Lost {{points}} this turn', { points: -points })
    : points > 0
      ? translate('Would gain {{points}} if dropped here', { points })
      : translate('Would lose {{points}} if dropped here', { points: -points });
  return (
    <span className={`${styles.delta} ${landed ? styles.landed : ''}`} data-sign={points > 0 ? 'gain' : 'loss'}
      {...(landed ? { 'data-tactics-landed': points } : { 'data-tactics-delta': points })}>
      <span aria-hidden="true">{points > 0 ? `+${points}` : points}</span>
      <span className={styles.visuallyHidden}>{label}</span>
    </span>
  );
}

export function TacticsTable({
  state, seats, controls, active, preview, status, timed, menuLabel, clockSeconds, onDraft, onHold, onSubmit, onMenu, children,
  footer, animation = null, advanced = false, landed = null, onSay, sayOpen = false, says,
}: TacticsTableProps) {
  const identities = useTagIdentities();
  const [stored, setDraft] = useState<TacticsDraft | null>(null);
  const settings = useMemo(() => loadSettings(), []);
  const bindings = useMemo(() => bindingsFromSettings(settings, 0), [settings]);
  const padLayout = settings.padBindings[0] ?? DEFAULT_PAD_LAYOUT;
  const external = clockSeconds !== undefined;
  const clock = useTurnClock(state.turn, timed && active && !external);
  const seconds = clockSeconds ?? clock.seconds;

  // Every turn starts from the front market piece until the player picks the second one or Hold.
  const fallback = useMemo(() => (active ? startDraft(state, 0, false) : null), [active, state]);
  const draft = active ? (stored?.turn === state.turn ? stored : fallback) : null;
  const latest = useRef(draft);
  latest.current = draft;
  const update = (next: TacticsDraft) => {
    latest.current = next;
    setDraft(next);
    onDraft?.(next);
  };
  const steer = (steps: readonly TacticsStep[]) => {
    const base = latest.current;
    if (!base) return;
    update(steps.reduce((value, step) => stepDraft(state, value, step), base));
  };

  const current = tacticsCurrentPlayer(state);
  const shown = animation ? null : active ? draft : preview;

  const run = (command: TacticsCommand) => {
    if (command === 'menu') { onMenu(); return; }
    const draft = latest.current;
    if (!active || !draft || draft.turn !== state.turn) return;
    if (STEPS.includes(command)) { steer([command as TacticsStep]); return; }
    // The action changes how the piece lands, not which piece it is, so the swap lock does not apply.
    if (command === 'action') { update({ ...draft, action: nextAction(draft.action) }); return; }
    if (command !== 'drop' && !canSwap(state, draft)) return;
    const choose = (pick: number, fromHold: boolean) => update(startDraft(state, pick, fromHold, draft.action) ?? draft);
    switch (command) {
      case 'drop': {
        const seconds = Math.min(TACTICS_TURN_SECONDS, Math.floor(clock.read()));
        onSubmit(timed && !external ? { ...draftTurn(draft), seconds } : draftTurn(draft));
        break;
      }
      case 'hold': choose(draft.pick, !draft.fromHold); onHold?.(); break;
      case 'pick0': choose(0, false); break;
      case 'pick1': choose(1, false); break;
      case 'nextPick': choose((draft.pick + 1) % Math.min(TACTICS_MARKET_CHOICES, state.market.length), false); break;
    }
  };
  const runRef = useRef(run);
  runRef.current = run;
  // While reviewing or watching, only Menu does anything, so other keys keep their browser defaults.
  const claimsRef = useRef(active);
  claimsRef.current = active;
  const inputRef = useRef<TacticsControls | null>(null);

  const outOfTime = timed && active && !external && clock.seconds >= TACTICS_TURN_SECONDS;
  useEffect(() => {
    if (outOfTime) runRef.current('drop');
  }, [outOfTime]);

  useEffect(() => {
    if (!controls) return;
    const input = new TacticsControls(settings, (command) => {
      if (command === 'menu' || claimsRef.current) runRef.current(command);
    });
    inputRef.current = input;
    // Frames run only while a key, button or stick is held; the board otherwise paints on change alone.
    let handle = 0;
    const repeat = () => {
      input.advance();
      handle = input.holding ? requestAnimationFrame(repeat) : 0;
    };
    // Tactics-only actions have no binding in the shared layouts, so they skip the seat input.
    const route = (code: string, command: TacticsCommand | null) => {
      if (command && EXTRAS.has(command)) runRef.current(command);
      else if (!input.press(code) && command === 'menu') runRef.current('menu');
      if (handle === 0 && input.holding) handle = requestAnimationFrame(repeat);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select')) return;
      if (target?.closest('button') && (event.code === 'Space' || event.code === 'Enter')) return;
      const command = keyCommand(bindings, event.code);
      if (!command || (command !== 'menu' && !claimsRef.current)) return;
      event.preventDefault();
      if (!event.repeat) route(event.code, command);
    };
    const onKeyUp = (event: KeyboardEvent) => input.release(event.code);
    const onBlur = () => input.releaseAll();
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    const unsubscribe = gamepadInput.subscribe({
      priority: 0,
      systemBack: () => runRef.current('menu'),
      filter: (pads, codes) => input.filterPads(pads, codes),
      press: (code) => {
        const command = padCommand(padLayout, code);
        if (command === 'menu' || claimsRef.current) route(code, command);
      },
      release: (code) => input.release(code),
      cancel: () => input.releaseAll(),
    });
    return () => {
      cancelAnimationFrame(handle);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      unsubscribe();
      input.releaseAll();
      inputRef.current = null;
    };
  }, [controls, settings, bindings, padLayout]);

  // A held key or stick never carries into the next turn or another player's.
  useEffect(() => {
    inputRef.current?.beginTurn();
  }, [state.turn, active]);

  const frame = useMemo<TacticsFrame>(() => draftFrame(state, shown, current, advanced), [state, shown, current, advanced]);

  const selection = shown ?? { pick: -1, fromHold: false };
  // A hold swaps at once, as in the normal game: the picked piece sits in hold and leaves the market.
  const holding = selection.fromHold && selection.pick >= 0;
  const held = holding ? state.market[selection.pick] : state.holds[current];
  const market = state.market.map((type, index) => ({ type, index }))
    .filter((entry) => !holding || entry.index !== selection.pick);
  const turnsLeft = Math.ceil((tacticsTotalTurns(state) - state.turn) / state.config.players);
  const chips = useMemo(() => chipAwards(state, shown, advanced, landed), [state, shown, advanced, landed]);
  const swappable = active && !!draft && canSwap(state, draft);
  const action = shown?.action ?? 'build';
  const ActionIcon = ACTION_ICONS[action];
  const header = useSayLanes(says);

  return (
    <div className={`${styles.table} ${footer ? styles.withFooter : ''}`}>
      <TacticsBackdrop />
      <header ref={header} className={styles.header}>
        <ol className={styles.scores} aria-label={translate('Scores')}>
          {seats.map((entry, index) => (
            <li key={index} className={`${styles.score} ${index === current ? styles.current : ''}`}
              style={{ borderColor: index === current ? entry.color : undefined }}
              data-say-align={index === 0 ? 'start' : index === seats.length - 1 ? 'end' : 'center'}
              aria-current={index === current ? 'step' : undefined}>
              <SeatBadge seat={index} color={entry.color} />
              <span className={styles.name}><TaggedName name={entry.name} identity={entry.identity} /></span>
              <span className={styles.points}>
                {state.scores[index]}
                {chips && <AwardDelta key={chips.landed ? landed?.id : 'preview'} points={chips.awards[index] ?? 0} landed={chips.landed} />}
              </span>
              {says && !entry.bot && <SeatSay seat={entry} say={says.findLast((say) => say.seat === index)} />}
            </li>
          ))}
        </ol>
        {timed && active && <TurnTimer seconds={seconds} />}
        <button type="button" className={`${styles.menu} ${styles.menuText}`} data-variant={menuLabel ? 'results' : 'menu'}
          onMouseDown={(event) => event.preventDefault()} onClick={onMenu}>{menuLabel ?? translate('Menu')}</button>
        {says && (
          <ul className={styles.watcherSays} role="status" aria-live="polite" aria-label={translate('Watchers say')}
            data-tactics-watcher-says>
            {says.filter((say) => say.seat === null).map((say) => (
              <li key={say.sequence} className={styles.say} data-say-slot>
                <span className={styles.sayBubble} data-tactics-say-bubble={say.preset}>
                  {translate('{{name}} (watching): {{message}}', {
                    name: displayGamerTag(say.name, identities?.get(say.playerId)),
                    message: translateLabel(LOBBY_FEEDBACK_LABELS[say.preset]),
                  })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </header>

      <TimeBar seconds={timed && (active || external) ? seconds : null} />
      <p className={styles.status} role="status" aria-live="polite" data-tactics-status>{status}</p>

      <div className={styles.main}>
        <div className={styles.well}>
          <TacticsBoard frame={frame} animation={animation} label={translate('Shared well')} settings={settings}
            allowTilt={state.config.blockGeometry === 'projected3d'}
            onCommands={active && draft ? (commands) => commands.forEach((command) => run(command)) : null} />
        </div>
        <div className={styles.sideColumn}>
          <aside className={styles.side}>
            <div className={styles.heat} data-heat={state.heat}
              aria-label={translate('Heat: next clear bonus ×{{value}}', { value: formatMultiplier(state.heat) })}>
              <span className={styles.heatValue}><Flame size={16} aria-hidden="true" />×{formatMultiplier(state.heat)}</span>
              <span className={styles.heatPips} aria-hidden="true">
                {Array.from({ length: TACTICS_MAX_HEAT }, (_, index) => (
                  <span key={index} className={index < state.heat ? styles.heatPipOn : styles.heatPip} />
                ))}
              </span>
            </div>
            <div className={styles.pot} data-tactics-pot={state.pot}
              aria-label={translate('Pot: the next clear also wins {{points}}', { points: state.pot })}>
              <Coins size={14} aria-hidden="true" />+{state.pot}
            </div>
            <span className={styles.sideLabel}>{translate('Market')}</span>
            {market.filter(({ index }) => index < TACTICS_MARKET_CHOICES).map(({ type, index }) => (
              <button key={index} type="button" className={styles.piece} disabled={!swappable} data-tactics-market={index}
                aria-pressed={!holding && selection.pick === index}
                aria-label={translate('Market piece {{number}}: {{piece}}', { number: index + 1, piece: type })}
                onMouseDown={(event) => event.preventDefault()} onClick={() => run(`pick${index}` as TacticsCommand)}>
                <PiecePreview type={type} />
              </button>
            ))}
            {holding && <span className={styles.refill} aria-hidden="true" />}
            <span className={styles.sideLabel}>{translate('Next')}</span>
            <ol className={styles.nextList} aria-label={translate('Next pieces')}>
              {market.filter(({ index }) => index >= TACTICS_MARKET_CHOICES).map(({ type, index }) => (
                <li key={index} className={`${styles.piece} ${styles.nextPiece}`} data-tactics-next={index}
                  aria-label={translate('Next piece {{number}}: {{piece}}', { number: index + 1, piece: type })}>
                  <PiecePreview type={type} />
                </li>
              ))}
            </ol>
            <button type="button" className={`${styles.piece} ${styles.action}`} disabled={!active || !draft}
              data-tactics-action={action}
              aria-label={translate('Action: {{action}}. Press to switch between Build, Burn and Blow', { action: actionLabel(action) })}
              title={translate('Build locks the piece, Burn destroys the blocks beside it, Blow shoves the rows beside it outward')}
              onMouseDown={(event) => event.preventDefault()} onClick={() => run('action')}>
              <ActionIcon size={18} aria-hidden="true" />{actionLabel(action)}
            </button>
            <span className={styles.sideLabel}>{translate('Hold')}</span>
            <HoldList seats={seats} holds={state.holds.map((type, index) => (index === current ? held : type))}
              current={current} holding={holding} swappable={swappable} onHold={() => run('hold')} />
            <span className={styles.sideLabel}>{translate('Turns left')}</span>
            <span className={styles.turnsLeft}>{turnsLeft}</span>
          </aside>
          {onSay && (
            <button type="button" className={`${styles.piece} ${styles.sayButton}`} data-tactics-say
              aria-haspopup="dialog" aria-expanded={sayOpen}
              onMouseDown={(event) => event.preventDefault()} onClick={onSay}>
              <MessageCircle size={18} aria-hidden="true" />{translate('Say')}
            </button>
          )}
        </div>
      </div>
      {footer}
      {children}
    </div>
  );
}
