import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowDown, Blocks, Coins, Flame, Gamepad2, Hand, Keyboard, Repeat2, Timer, Wind, Zap } from 'lucide-react';
import {
  tacticsTimePenalty, tacticsTotalTurns, TACTICS_FREE_SECONDS, TACTICS_MAX_HEAT, TACTICS_SPEED_BONUS, TACTICS_TURN_SECONDS,
  type TacticsAction,
} from '@neonfall/core/engine/tactics';
import type { PieceType } from '@neonfall/core/engine/pieces';
import { translate, type MessageKey } from '@/i18n';
import { createTacticsRenderer, rendererKindFromSearch } from '@/render/createRenderer';
import { PILOT_COLORS } from '@/render/theme';
import { PiecePreview } from '../../tactics/PiecePreview';
import { formatMultiplier, HoldList, SeatBadge } from '../../tactics/TacticsTable';
import table from '../../tactics/TacticsTable.module.css';
import help from './HelpScreen.module.css';
import styles from './TacticsScreenGuide.module.css';
import { tourAwards, tourFrame, tourState } from './tacticsTour';

const color = (seat: number) => PILOT_COLORS[seat % PILOT_COLORS.length] as string;
const ELAPSED_SECONDS = 8;
const OVERTIME_SECONDS = 42;
const ACTIONS: readonly { action: TacticsAction; label: MessageKey; Icon: typeof Blocks }[] = [
  { action: 'build', label: 'Build', Icon: Blocks },
  { action: 'blow', label: 'Blow', Icon: Wind },
  { action: 'burn', label: 'Burn', Icon: Zap },
];

/** A cut-out of the game screen; the text beside it describes it, so it is hidden from assistive tech. */
function Shot({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return <div className={`${styles.shot} ${wide ? styles.wide : ''}`} aria-hidden="true" inert data-tactics-guide-overview={wide || undefined}>
    {children}
  </div>;
}

function Marker({ number }: { number: number }) {
  return <span className={styles.marker} aria-hidden="true">{number}</span>;
}

function Part({ number, children, className = '', end = false }: { number: number; children: ReactNode; className?: string; end?: boolean }) {
  return <div className={`${styles.part} ${end ? styles.end : ''} ${className}`}><Marker number={number} />{children}</div>;
}

/** The real board renderer drawing the pictured moment. */
function Well({ action = 'build', className }: { action?: TacticsAction; className: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const renderer = createTacticsRenderer(rendererKindFromSearch(window.location.search));
    renderer.init(canvas);
    renderer.render(tourFrame(action));
    const observer = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      renderer.resize(Math.floor(rect.width), Math.floor(rect.height), window.devicePixelRatio || 1);
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      renderer.dispose();
    };
  }, [action]);
  return <canvas ref={ref} className={className} data-tactics-guide-well={action} />;
}

function Scores({ previews = true }: { previews?: boolean }) {
  const { scores } = tourState();
  const awards = previews ? tourAwards() : [];
  return (
    <ol className={table.scores}>
      {scores.map((points, seat) => (
        <li key={seat} className={`${table.score} ${seat === 0 ? table.current : ''}`}
          style={{ borderColor: seat === 0 ? color(seat) : undefined }}>
          <SeatBadge seat={seat} color={color(seat)} />
          <span className={table.name}>P{seat + 1}</span>
          <span className={table.points}>
            {points}
            {awards[seat] ? <span className={table.delta} data-sign={awards[seat]! > 0 ? 'gain' : 'loss'}>
              {awards[seat]! > 0 ? `+${awards[seat]}` : awards[seat]}
            </span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

function FreeTimer() {
  return <span className={table.timer}><Timer size={14} />{TACTICS_FREE_SECONDS - ELAPSED_SECONDS}<small>+{TACTICS_SPEED_BONUS}</small></span>;
}

function TimeBar({ left }: { left: number }) {
  const free = (TACTICS_TURN_SECONDS - TACTICS_FREE_SECONDS) / TACTICS_TURN_SECONDS;
  return (
    <div className={table.timeBar} data-phase={left / TACTICS_TURN_SECONDS > free ? 'free' : 'overtime'}>
      <span className={table.timeFill} style={{ width: `${(left / TACTICS_TURN_SECONDS) * 100}%` }} />
      <span className={table.timeNotch} style={{ left: `${free * 100}%` }} />
    </div>
  );
}

function Heat() {
  const { heat } = tourState();
  return (
    <div className={table.heat} data-heat={heat}>
      <span className={table.heatValue}><Flame size={16} />×{formatMultiplier(heat)}</span>
      <span className={table.heatPips}>
        {Array.from({ length: TACTICS_MAX_HEAT }, (_, index) => (
          <span key={index} className={index < heat ? table.heatPipOn : table.heatPip} />
        ))}
      </span>
    </div>
  );
}

function Pot() {
  const { pot } = tourState();
  return <div className={table.pot} data-tactics-pot={pot}><Coins size={14} />+{pot}</div>;
}

function Piece({ type, pressed = false, next = false }: { type: PieceType; pressed?: boolean; next?: boolean }) {
  return <span className={`${table.piece} ${next ? table.nextPiece : ''}`} aria-pressed={pressed}><PiecePreview type={type} /></span>;
}

function Market({ next = true }: { next?: boolean }) {
  const { market } = tourState();
  return <>
    <span className={table.sideLabel}>{translate('Market')}</span>
    <Piece type={market[0]!} pressed />
    <Piece type={market[1]!} />
    {next && <>
      <span className={table.sideLabel}>{translate('Next')}</span>
      <Piece type={market[2]!} next />
    </>}
  </>;
}

function Holds() {
  const { holds } = tourState();
  const seats = holds.map((_, seat) => ({ name: `P${seat + 1}`, color: color(seat), bot: false }));
  return <>
    <span className={table.sideLabel}>{translate('Hold')}</span>
    <HoldList seats={seats} holds={holds} current={0} holding={false} swappable onHold={() => undefined} />
  </>;
}

function ActionButton({ action }: { action: TacticsAction }) {
  const { label, Icon } = ACTIONS.find((entry) => entry.action === action)!;
  return <span className={`${table.piece} ${table.action}`} data-tactics-action={action}><Icon size={18} />{translate(label)}</span>;
}

function MenuButton({ results = false }: { results?: boolean }) {
  return <span className={`${table.menu} ${table.menuText}`} data-variant={results ? 'results' : 'menu'}>
    {translate(results ? 'Results' : 'Menu')}
  </span>;
}

/** The whole screen, numbered the way the parts below are. */
function Overview() {
  return (
    <div className={styles.overview}>
      <div className={table.header}>
        <Part number={1} className={styles.grow}><Scores previews={false} /></Part>
        <Part number={2}><FreeTimer /></Part>
        <Part number={9}><MenuButton /></Part>
      </div>
      <TimeBar left={TACTICS_TURN_SECONDS - ELAPSED_SECONDS} />
      <div className={table.main}>
        <Part number={3} className={styles.wellPart}><Well className={styles.well} /></Part>
        <div className={styles.column}>
          <Part number={4} end className={styles.column}><Heat /><Pot /></Part>
          <Part number={5} end className={styles.column}><Market next={false} /></Part>
          <Part number={6} end><ActionButton action="build" /></Part>
          <Part number={7} end className={styles.column}><Holds /></Part>
        </div>
      </div>
    </div>
  );
}

function ActionCycle() {
  return (
    <ol className={styles.cycle}>
      {ACTIONS.map(({ action }, index) => (
        <li key={action} className={styles.cycleStep}>
          <div className={styles.cycleButton}>
            <ActionButton action={action} />
            {index < ACTIONS.length - 1 ? <ArrowDown size={16} className={styles.arrow} /> : <Repeat2 size={16} className={styles.arrow} />}
          </div>
          <div className={styles.crop}><Well action={action} className={styles.cropped} /></div>
        </li>
      ))}
    </ol>
  );
}

function TurnsLeft() {
  const state = tourState();
  return (
    <div className={styles.column}>
      <span className={table.sideLabel}>{translate('Turns left')}</span>
      <span className={table.turnsLeft}>{Math.ceil((tacticsTotalTurns(state) - state.turn) / state.config.players)}</span>
    </div>
  );
}

interface GuidePart {
  label: MessageKey;
  picture: ReactNode;
  text: string;
  key?: boolean;
}

function parts(): GuidePart[] {
  return [
    {
      label: 'Scores',
      picture: <div className={styles.header}><Scores /></div>,
      text: translate('One chip per player, in turn order. Its badge matches the number printed on that player’s blocks, and the lit chip shows whose turn it is. While a piece is being placed, +N or −N shows what each player would gain or lose if it dropped there.'),
    },
    {
      label: 'Turn clock',
      picture: <div className={styles.column}>
        <div className={styles.row}>
          <FreeTimer />
          <span className={`${table.timer} ${table.overtime}`}>
            <Timer size={14} />−{tacticsTimePenalty(OVERTIME_SECONDS)}<small>{TACTICS_TURN_SECONDS - OVERTIME_SECONDS}s</small>
          </span>
        </div>
        <TimeBar left={TACTICS_TURN_SECONDS - ELAPSED_SECONDS} />
      </div>,
      text: translate('On your turn, the clock chip counts down your {{free}} free seconds and shows the +{{bonus}} for dropping in time. After that it changes colour and shows the points you have lost and the seconds left. The bar under the scores drains over the whole {{limit}} seconds; its notch marks where free time ends.', {
        free: TACTICS_FREE_SECONDS, bonus: TACTICS_SPEED_BONUS, limit: TACTICS_TURN_SECONDS,
      }),
    },
    {
      label: 'Shared well',
      picture: <Well className={styles.well} />,
      text: translate('Your piece starts in the shaded area above the dashed danger line. Steer it, then drop it: the faint ghost shows where it will land. Every block shows the number of the player who placed it.'),
    },
    {
      label: 'Heat and pot',
      picture: <div className={`${styles.column} ${styles.side}`}><Heat /><Pot /></div>,
      text: translate('The flame shows heat: the multiplier for the next clear’s finisher bonus, with one pip for each clearing turn in a row. The coins show the pot, which the next player to clear lines also takes.'),
    },
    {
      label: 'Market and Next',
      picture: <div className={`${styles.column} ${styles.side}`}><Market /></div>,
      text: translate('Play either of the two Market pieces: tap one, press 1 or 2, or pull the left trigger to switch. The piece under Next is only a preview; it moves up into the Market once a piece is used.'),
    },
    {
      label: 'Build, Blow or Burn',
      picture: <ActionCycle />,
      text: translate('The button under Next decides what your piece does when it drops. Tap or click it, press B, or pull the right trigger to switch: Build, then Blow, then Burn, then back to Build. Build locks the piece in place. Blow keeps it and shoves the blocks beside it outward. Burn destroys it together with every block it touches. The ghost turns dashed cyan for Blow and dashed orange for Burn, and the scores preview each result. Your choice stays when you change piece; Scoring below explains what each one pays.'),
      key: true,
    },
    {
      label: 'Holds',
      picture: <div className={`${styles.column} ${styles.side}`}><Holds /></div>,
      text: translate('Every player’s hold, always in seat order. On your turn yours lights up in your colour: tap it, or use your Hold key or button, to play it instead, and the Market piece then waits in hold. You can only swap while part of your piece is above the danger line.'),
    },
    {
      label: 'Turns left',
      picture: <div className={styles.side}><TurnsLeft /></div>,
      text: translate('At the bottom of the side panel: how many turns each player has left before the game ends.'),
    },
    {
      label: 'Menu',
      picture: <div className={styles.row}><MenuButton /><MenuButton results /></div>,
      text: translate('A local game pauses here, with Resume, Restart and the sound switches. Online, it opens the room menu without pausing the game. Once the game ends, the same button shows Results.'),
    },
  ];
}

const CONTROLS: readonly { label: MessageKey; Icon: typeof Keyboard; text: MessageKey }[] = [
  { label: 'Keyboard', Icon: Keyboard, text: 'Arrow keys move and lower the piece, Up or X turns it right, Z turns it left, and Space drops it. Right Shift holds, 1 and 2 pick a Market piece, B switches Build, Blow and Burn, and Escape opens the menu. These are Player 1’s default keys; change them in Settings.' },
  { label: 'Controller', Icon: Gamepad2, text: 'The D-pad or left stick moves and lowers the piece, A or Y turns it right, B or X turns it left, and D-pad up drops it. LB holds, the left trigger switches Market piece, the right trigger switches Build, Blow and Burn, and Menu opens the menu. Any controller can take the turn.' },
  { label: 'Touch', Icon: Hand, text: 'Drag sideways to move and down to lower, tap to turn, and flick up to drop. Tap the Hold panel or tap with two fingers to hold, and tap a Market piece or the action button to choose them.' },
];

/** The top of the Tactics topic: every part of the screen, then the controls. */
export function TacticsScreenGuide() {
  return <>
    <h3 className={styles.subheading}>{translate('Screen and controls')}</h3>
    <p className={help.intro}>{translate('Each number in this picture matches a part explained below. The pictures use the game’s own blocks and buttons.')}</p>
    <Shot wide><Overview /></Shot>
    {parts().map(({ label, picture, text, key }, index) => (
      <div key={label} className={`${help.item} ${key ? styles.key : ''}`} data-tactics-guide={label}>
        <span className={help.name}><Marker number={index + 1} />{translate(label)}</span>
        <Shot>{picture}</Shot>
        <span className={help.detail}>{text}</span>
      </div>
    ))}
    <div className={help.item} data-tactics-guide="Controls">
      <span className={help.name}>{translate('Controls')}</span>
      {CONTROLS.map(({ label, Icon, text }) => (
        <p key={label} className={`${help.detail} ${styles.control}`}>
          <Icon size={18} aria-hidden="true" className={styles.controlIcon} />
          <span><strong className={styles.controlName}>{translate(label)}</strong> {translate(text)}</span>
        </p>
      ))}
      <p className={help.detail}>{translate('In Projected 3D games, Tilt with C, RB or a two-finger swipe up.')}</p>
    </div>
    <h3 className={styles.subheading}>{translate('Scoring')}</h3>
  </>;
}
