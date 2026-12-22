import { translate, translateLabel, getLanguage, type MessageKey } from '@/i18n';
import { useEffect, useRef, type ReactElement } from 'react';
import { GAME_MODE_IDS, type GameModeId } from '@neonfall/core/engine/modes';
import { BOARD_CAPACITY, LOBBY_HOST_GRACE_MS, MAX_GAMER_TAG_LENGTH, MIN_GAMER_TAG_LENGTH } from '@neonfall/core/net';
import {
  TACTICS_BLOW_BONUS,
  TACTICS_BURN_COST,
  TACTICS_DANGER_ROWS,
  TACTICS_FINISHER_BONUS,
  TACTICS_FREE_SECONDS,
  TACTICS_HOLE_TAX,
  TACTICS_MAX_HEAT,
  TACTICS_OPEN_BONUS,
  TACTICS_OVERFLOW_PENALTY,
  TACTICS_PENALTY_EVERY_SECONDS,
  TACTICS_PERFECT_CLEAR_BONUS,
  TACTICS_POT_MAX,
  TACTICS_POT_PER_TURN,
  TACTICS_SPEED_BONUS,
  TACTICS_TURN_SECONDS,
  tacticsHeatMultiplier,
} from '@neonfall/core/engine/tactics';
import {
  CHARGE_PLACEMENTS,
  POWER_CHANCE_PERCENT,
  POWER_IDS,
  POWERS,
  type PowerId,
} from '@neonfall/core/engine/powers';
import { drawPowerGlyph } from '@/render/canvas2d/powerGlyphs';
import { LOCAL_MODES, modeLabel, MODE_BLURBS } from '../../format';
import styles from './HelpScreen.module.css';
import { LeaderboardIndicator } from '../../scores/LeaderboardIndicator';
import { ArchitectGuide } from './ArchitectGuide';
import { BoardDiagram } from './BoardDiagram';
import { T_SPIN_DIAGRAM } from './diagrams';
import { PowerDiagram } from './PowerDiagram';
import { TacticsDiagram } from './TacticsDiagram';
import { TacticsScreenGuide } from './TacticsScreenGuide';
import type { TacticsDiagramId } from './tacticsDiagrams';
import { HelpTopicHeading } from './HelpTopicHeading';

const MARK_SIZE = 26;

/** The mark the piece itself wears, from the function that draws it on the board. */
function PowerMark({ power }: { power: PowerId }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const ratio = window.devicePixelRatio || 1;
    canvas.width = MARK_SIZE * ratio;
    canvas.height = MARK_SIZE * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, MARK_SIZE, MARK_SIZE);
    drawPowerGlyph(ctx, power, 0, 0, MARK_SIZE);
  }, [power]);

  return (
    <canvas
      ref={ref}
      className={styles.mark}
      style={{ width: MARK_SIZE, height: MARK_SIZE }}
      aria-hidden="true"
    />
  );
}

/** What the menu blurbs have no room to say. */
const MODE_DETAIL: Record<GameModeId, MessageKey> = {
  architect: 'Ten persistent blueprints with normal Marathon gravity, in solo and every local or online match type. Normal top-out and last-survivor rules apply; completing a set never ends the match. The guide below explains each blueprint.',
  chill: 'Choose a level from 1 to 20. It stays fixed until the game ends. Normal top-out, garbage and powers still apply. Practice has device-local records only, with all levels pooled by match type; scores never reach online leaderboards.',
  marathon: 'The level rises every ten lines and gravity keeps increasing beyond level 20. It ends when the stack reaches the top.',
  sprint: 'The clock starts on your first piece and stops on the fortieth line. Nothing else is scored.',
  ultra: 'The board never gets faster, so everything rests on how much you can clear before the time runs out.',
  blitz: 'The same scoring and fixed gravity as Ultra, with just sixty seconds to clear as much as you can.',
  cosmic: 'The level rises every ten lines. After fifteen safe seconds, each well faces independent random shots with a brief warning. Lasers cut locked blocks; splashes add floating debris a few rows above the stack. Shots protect falling pieces, never complete rows or award points, and become gradually more frequent as levels rise. Normal clears, garbage and powers still work.',
};

const MATCH_DETAIL: Record<string, MessageKey> = {
  teamWar: 'Four humans or CPUs form two host-assigned teams on standard wells, using Marathon, Cosmic, Architect or fixed-level Chill gravity. A top-out eliminates the shared team. Clears cancel queued attacks before garbage rises after either teammate locks, lifting the other falling piece with the stack. Simultaneous team top-outs draw. Team War has no powers; all-human Marathon, Cosmic and Architect matches can submit a team score.',
  versus: 'Separate wells share a piece sequence. Players do not send attacks; in Cosmic, each well still faces independent random hazards.',
  versusWar:
    'Clearing two or more lines at once sends garbage under the other stacks, split between them. Lines you are about to receive are cancelled by lines you send.',
  versusWarPowers: 'Everything War does, and roughly one piece in {{frequency}} arrives carrying one of the powers below.',
  coop: 'Two to six pieces fall at once on a single board. They pass through each other in the air and only collide when one of them lands.',
  coopExtended: 'The same as Co-op on a board twice as wide, which is far more forgiving with three to six players.',
  tactics: 'Two to six players take turns in one shared well with no gravity. Pick one of the first two market pieces (1, 2, the left trigger or a tap), or swap it with your hold while it is still above the danger line, then steer it and drop it to build, burn it to destroy the blocks it touches, or blow it to shove the blocks beside it outward. Burning costs 2 points, or pays 5 when it opens a blocked column; blowing is free and pays 5 when it leaves fewer covered holes. Every cleared cell pays its owner; the finisher earns a bonus that heat multiplies. Crossing the danger line costs 10 points. Unranked.',
};

const POWER_DETAIL: Record<PowerId, MessageKey> = {
  purge: 'The only one that helps you rather than hurting anyone else. Your attack still goes out in full, and the extra rows are cleared without scoring.',
  dump: 'The lines arrive as loose cells that settle onto the shape of the stack rather than as flat rows, so no single column digs them out.',
  reverse: 'Nothing announces it on the receiving side. Working out why the piece went the wrong way is the attack.',
  blackout: 'The hold piece stays, but the queue goes blank. Placing blind for four pieces is the cost.',
  haste: 'Five levels of extra gravity, soft drop included. It wears off on their own placements, not on a timer.',
  drift: 'The column that falls off the left comes back on the right, so nothing is lost and no row is broken. It is the one power that sends your lines as well, because on its own it can never finish anyone.',
  quake: 'Each of their top four rows slides one column, wrapping, on every piece they place. No row can fill or empty, but cells slide over the gaps beneath them and leave buried holes. It sends two lines with it.',
  cargo: 'The squares land at the front of the queue and the pieces they cover are gone rather than delayed, so everyone is back on the same sequence behind them. Sending one to hold is the only way to break the run.',
};

/** Each topic owns one section, so the page shows a single subject instead of every rule at once. */
export function BasicsTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="The basics" />
      <p className={styles.intro}>{translate('Fill a row all the way across and it clears. Let the stack reach the top and the run is over.')}</p>
      <p className={styles.intro}>{translate('Moving and rotating never slow gravity. A piece gets half a second of grace from its first landing, and moving or rotating cannot restart that timer. If it moves over a gap, it keeps falling and locks on contact once the grace has expired.')}</p>
      <p className={styles.intro}>{translate('On touch, sideways dragging snaps to the nearest column. Drag down to lower the piece, then turn left or right without lifting your finger to slide into a gap before it locks.')}</p>
      <p className={styles.intro}>{translate('Tap to rotate and flick up to hard drop. To Hold, tap the Hold panel or tap with two fingers; this works the same in every mode.')}</p>
      <p className={styles.intro}>{translate('With a controller, using the D-pad to steer takes control of that piece. The stick stays ignored after you release the D-pad. When a new piece appears, including after Hold, center the stick before using it again. Menus still accept both the D-pad and sticks.')}</p>
      <p className={styles.intro}>{translate('A T-spin is a T piece rotated into a tight slot as its last move. It scores more than an ordinary clear and counts toward the Twist and Momentum blueprints and the T-spin achievements. If only one corner beside the point is filled, it is a mini T-spin, which scores less.')}</p>
      <BoardDiagram diagram={T_SPIN_DIAGRAM} />
      <p className={styles.intro}>{translate('Blocks is separate from game mode and match type. Choose 2D or Projected 3D for the whole match; Projected 3D works in ordinary local and online matches and in Tactics. Daily Challenge and tournaments use 2D blocks.')}</p>
      <p className={styles.intro}>{translate('Projected 3D pieces Tilt through depth with each player’s Tilt binding or a two-finger swipe up. Fresh controls use C/R/Y/Numpad3 and gamepad RB; Hold uses Right Shift/E/O/Numpad9, gamepad LB, the Hold panel or a two-finger tap. Normal, Hard and Ace CPUs, substitutes included, Tilt too; Easy and Tactics CPUs stay flat. The unique 2D footprint controls collision and locking, so cubes hidden behind one another settle as one cell. Both geometries share overall leaderboard ranks and can be filtered separately.')}</p>
    </section>
  );
}

export function SoloModesTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="On your own" />
      {GAME_MODE_IDS.map((mode) => (
        <div key={mode} className={styles.item}>
          <span className={styles.name}>{modeLabel(mode, true)}</span>
          <span className={styles.blurb}>{translateLabel(MODE_BLURBS[mode])}</span>
          <span className={styles.detail}>{translate(MODE_DETAIL[mode])}</span>
        </div>
      ))}
      <p className={styles.intro}>{translate('After any game, Replay in its results lets you watch it again, even Offline. Pause, seek, restart playback or choose a speed from 0.25x to 4x. Back returns to the results.')}</p>
      <p className={styles.intro}>{translate('Replays are temporary, not saved for later. Games exceeding 60 active minutes or 120,000 input frames cannot be replayed. Watching never changes your records or submits another score.')}</p>
      <p className={styles.intro}>{translate('Replay availability depends on the current gameplay rules. Recordings from older line-clear timing are unavailable.')}</p>
    </section>
  );
}

export function MultiplayerModesTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="Together" />
      {LOCAL_MODES.map((mode) => (
        <div key={mode.value} className={styles.item}>
          <span className={styles.name}>{translateLabel(mode.label)}</span>
          <span className={styles.blurb}>{translateLabel(mode.blurb)}</span>
          <span className={styles.detail}>{translate(MATCH_DETAIL[mode.value], { frequency: Math.round(100 / POWER_CHANCE_PERCENT) })}</span>
        </div>
      ))}
    </section>
  );
}

/** Tactics: the screen and controls, then its own points system, drawn from the same constants the rules use. */
export function TacticsTopic() {
  const multiplier = (heat: number) => tacticsHeatMultiplier(heat).toLocaleString(getLanguage());
  const [, single, double, triple, four] = TACTICS_FINISHER_BONUS as [number, number, number, number, number];
  const rules: readonly [MessageKey, string, readonly TacticsDiagramId[]][] = [
    ['Finisher bonus', translate('The player whose piece completes the clear also earns {{single}}, {{double}}, {{triple}} or {{four}} points for 1, 2, 3 or 4 lines. A T-spin that clears lines doubles it, and emptying the whole well adds {{perfect}}.', { single, double, triple, four, perfect: TACTICS_PERFECT_CLEAR_BONUS }), ['finisher', 'tSpin', 'perfect']],
    ['Heat', translate('Heat counts clearing turns in a row and is shared by everyone. The first clear pays its bonus ×{{first}}, the next ×{{second}}, then ×{{third}}, up to ×{{max}}. Any turn that clears nothing resets it, so a clear can hand the next player a hotter bonus. Heat never multiplies cell points or penalties.', { first: multiplier(0), second: multiplier(1), third: multiplier(2), max: multiplier(TACTICS_MAX_HEAT) }), ['heat']],
    ['Pot', translate('Every turn that clears nothing adds {{points}} to a shared pot, up to {{max}}. The next player to clear lines also takes the whole pot, so blocking only makes the prize bigger. Any pot left when the game ends is lost.', { points: TACTICS_POT_PER_TURN, max: TACTICS_POT_MAX }), ['pot']],
    ['Hole tax', translate('Each empty cell that a built piece newly covers is a hole and costs the builder {{points}}, counted after lines clear. A clear that removes old holes can cancel it out. Burns never pay it.', { points: TACTICS_HOLE_TAX }), ['holeTax']],
    ['Turn clock', translate('Dropping within {{free}} seconds earns +{{bonus}}; after that each {{every}} seconds costs 1 point, and the piece drops at {{limit}} seconds.', { free: TACTICS_FREE_SECONDS, bonus: TACTICS_SPEED_BONUS, every: TACTICS_PENALTY_EVERY_SECONDS, limit: TACTICS_TURN_SECONDS }), []],
    ['Danger line', translate('After lines clear, any block left in the hidden rows or the top {{rows}} visible rows costs the player who placed the piece {{penalty}} points and wipes those rows. Nobody is eliminated.', { rows: TACTICS_DANGER_ROWS, penalty: TACTICS_OVERFLOW_PENALTY }), ['danger']],
    ['Burn', translate('Press B, the right trigger or the Burn button before dropping to burn instead of build. The piece lands, then it and every block touching one of its sides are destroyed. Blocks above fall as far as they can; rows they complete clear and score, with you as the finisher. Each burn costs you {{cost}}; nobody loses points for their burned blocks.', { cost: TACTICS_BURN_COST }), ['burn']],
    ['Falling after a burn', translate('Burned blocks leave gaps. Any block touching a gap with an empty cell under it falls straight down as far as it can, and the space it leaves can make its neighbours fall too, even if that breaks a piece apart. Blocks resting on something stay, even when they overhang a gap. While you aim a burn, arrows mark the blocks that will fall.'), ['fall', 'hang']],
    ['Opening a column', translate('If your burn leaves any column with fewer covered holes, by uncovering a hole or by blocks falling into one, you earn +{{bonus}} instead of paying the burn cost. It pays once per burn, however many columns open.', { bonus: TACTICS_OPEN_BONUS }), ['open']],
    ['Blow', translate('Press B, the right trigger or the action button until it shows Blow before dropping. The piece lands and stays. In each row it covers, the blocks touching it on the left in an unbroken line move one column left, into the gap that ends the line; if the line reaches the wall, the block against it is knocked out of the well. The right side works the same way. Blocks past a gap do not move, nor does a side whose neighbour is empty. Then any block left with nothing under it falls, and full rows clear with you as the finisher. A blow costs nothing and is never a T-spin. It pays the hole tax like a build, but if it leaves fewer covered holes you earn +{{bonus}}.', { bonus: TACTICS_BLOW_BONUS }), ['blow']],
    ['Points preview', translate('While a piece is being placed, each score shows what that player would gain or lose if it dropped there. The clock bonus or penalty is not included; the timer shows it.'), []],
    ['Advanced', translate('Advanced mode is for players who want to do the math and the physics themselves. Choose Advanced under Previews in the Local Play setup, or in the online lobby, where the host picks it for the whole room. While a piece is being placed, the scores show no points, and a burn or blow shows only its dashed ghost: no crosses on the blocks it would destroy or knock out, and no arrows on the blocks it would push or drop. Work out where each block will go and what every player will score before you drop. Once you drop, the burn, blow or clear plays out with an arrow on every block as it moves, and each score shows what the turn gave or took. Replay after the game always shows the full previews.'), []],
    ['Winning', translate('The game ends when everyone has placed their pieces. The highest score wins; a tie goes to whoever finished more lines, and players still level share the place.'), []],
  ];
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="Tactics" />
      <TacticsScreenGuide />
      <p className={styles.intro}>{translate('Every piece you place shows your seat number. When a row clears, each of its cells pays 1 point to whoever placed it, even when someone else finishes the line.')}</p>
      <p className={styles.intro}>{translate('In the pictures, you are player 1 and take the turn; 2 is another player. Under After, each player’s badge shows the points that turn gives or takes.')}</p>
      {rules.map(([label, detail, pictures]) => (
        <div key={label} className={styles.item}>
          <span className={styles.name}>{translate(label)}</span>
          <span className={styles.detail}>{detail}</span>
          {pictures.map((id) => <TacticsDiagram key={id} id={id} />)}
        </div>
      ))}
    </section>
  );
}

export function OnlineRoomsTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="Online rooms and rematches" />
      <p className={styles.intro}>{translate('If the host leaves the lobby, the room closes for everyone and no new host takes over. If the host only loses connection, for example while sharing the invite from another app, the room waits {{seconds}} seconds for them to come back. During a round or its results, reconnecting and host changes still work.', { seconds: LOBBY_HOST_GRACE_MS / 1000 })}</p>
      <p className={styles.intro}>{translate('Everyone holding a board readies up, then the host starts the round. CPUs are ready automatically and spectators never hold up a start. Changing players or settings clears readiness.')}</p>
      <p className={styles.intro}>{translate('In the lobby, Copy invite link or Share sends friends a link that opens Online Play with the room code filled in. They still choose Join, and an Offline player is asked to go online first.')}</p>
      <p className={styles.intro}>{translate('After the result, the host can return the same party to the lobby without changing its room code. Back leaves the room instead. Empty or idle rooms expire, and a server restart ends the room.')}</p>
      <p className={styles.intro}>{translate('In Co-op and Team War, a Normal CPU covers a disconnected player after five seconds; that round becomes unranked. Versus and War never substitute an opponent. Disconnect markers follow the absent player\'s falling piece and stay beside their name without dimming the pit.')}</p>
      <p className={styles.intro}>{translate('For multiplayer players, Online Play offers Rejoin room in the same browser after leaving, refreshing or reopening it. You reclaim your current seat, not a new board. The last connected human player or spectator leaving closes an active multiplayer room immediately. Rejoining cannot revive an eliminated board or a closed room. Solo rounds and spectator memberships do not save a rejoin seat.')}</p>
    </section>
  );
}

export function LeaderboardsTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="Leaderboards" />
      <p className={styles.intro}>
        <LeaderboardIndicator id="help-eligible" eligibility={{ eligible: true, description: translate('Potentially eligible for leaderboard submission.') }} />{' '}
        <strong>{translate('Cyan trophy:')}</strong>{' '}{translate('this game can submit a leaderboard result. It does not guarantee a saved score or leaderboard placement.')}</p>
      <p className={styles.intro}>
        <LeaderboardIndicator id="help-unranked" eligibility={{ eligible: false, description: translate('Not eligible for leaderboard submission.') }} />{' '}
        <strong>{translate('Crossed circle:')}</strong>{' '}{translate('this game is unranked. The icons appear in game choices, setup, match menus and results, never over active play. Hover for the reason.')}</p>
      <p className={styles.intro}>
        {translate("Marathon, Sprint, Ultra, Blitz, Cosmic and Architect each have separate Single player, Co-op, Co-op Wide, Versus, Versus War and Versus War: Powers boards. Team War 2v2 has Marathon, Cosmic and Architect boards. Each keeps the top {{capacity}} score rows. Highest scores rank first; Sprint ranks by the scoring board's fastest 40-line time.", { capacity: BOARD_CAPACITY })}
      </p>
      <p className={styles.intro}>{translate('Local competitive games save P1\'s result, win or lose; Team War saves P1\'s team total. Co-op saves the shared team total. Online games credit the original host\'s player or team, not the winner, a later host, each teammate or a spectator. Guest human teammates and opponents can participate in a ranked match. Practice, Chill and games with CPUs are unranked.')}</p>
      <p className={styles.intro}>{translate('Every match type combines local and online results, with one best per account and input type: Keyboard, Touch, Controller or Unknown. Each account can have up to four results per board. Co-op and Co-op Wide remain separate; player counts share a board.')}</p>
      <p className={styles.intro}>{translate('Controls shown are the most used by gameplay actions on the scoring board; shared wells count the whole team.')}</p>
      <p className={styles.intro}>
        {translate("Ordinary leaderboard rows show the saved best's source and most-used input. Local means play on one device, not Offline mode; Online means a room-hosted game. Input and Geometry filters narrow the shared top {{capacity}} and keep overall ranks. Only the overall #1 can offer a replay.", { capacity: BOARD_CAPACITY })}
      </p>
      <p className={styles.intro}>
        <strong>{translate('Score uploads require Google sign-in and Online mode.')}</strong>{' '}{translate('Sign in before playing or joining a room. Eligible results upload automatically at match end. Guest and Offline runs cannot be uploaded later.')}</p>
      <p className={styles.intro}>{translate('Your first Google sign-in asks for a gamer tag of {{min}} to {{max}} letters, digits, _ or -. It is unique, cannot be changed, and replaces your name on leaderboards, in rooms and in tournaments. Deleting your account in Settings also deletes the tag, and anyone can then claim it.', { min: MIN_GAMER_TAG_LENGTH, max: MAX_GAMER_TAG_LENGTH })}</p>
      <p className={styles.intro}>{translate('Guests going Online are given an anonymous gamer tag, such as Anon-04217, which they cannot change. Rooms show it with a ~ prefix, so everyone can tell it from a verified, signed-in gamer tag.')}</p>
      <p className={styles.intro}>{translate('Daily Challenge has separate standings. Its trophy applies to today\'s selected challenge, even while viewing Yesterday. A ranked attempt must finish and reach the server before the daily reset. Losing the captured account or Online permission, or using a CPU substitute online, makes an unfinished run unranked. Results show whether submission actually succeeded; local records remain separate.')}</p>
      <p className={styles.intro}>{translate('Daily also keeps one best per input type. Input selects Your best and Your rank; All shows your best overall. Personal results outside the top {{capacity}} remain available through Yesterday.', { capacity: BOARD_CAPACITY })}</p>
    </section>
  );
}

export function PowersTopic() {
  return (
    <section className={styles.group}>
      <HelpTopicHeading label="Powers" />
      <p className={styles.intro}>
        {translate('In Versus War: Powers, about one piece in {{frequency}} arrives charged, marked in its own colour. A charge only pays out if that piece is part of a line you clear, and it fades after {{placements}} more placements. Every power except Purge replaces the lines you would have sent.', { frequency: Math.round(100 / POWER_CHANCE_PERCENT), placements: CHARGE_PLACEMENTS })}
      </p>
      {POWER_IDS.map((id) => (
        <div key={id} className={styles.item}>
          <span className={styles.name}>
            <PowerMark power={id} />
            {translateLabel(POWERS[id].name)}
          </span>
          <span className={styles.blurb}>{translateLabel(POWERS[id].blurb)}</span>
          <span className={styles.detail}>{translate(POWER_DETAIL[id])}</span>
          <PowerDiagram power={id} />
        </div>
      ))}
    </section>
  );
}

export interface HelpTopic {
  id: string;
  label: MessageKey;
  Content: () => ReactElement;
}

/** The order of the page as it used to scroll, now one subject at a time. */
export const HELP_TOPICS = [
  { id: 'basics', label: 'The basics', Content: BasicsTopic },
  { id: 'solo', label: 'On your own', Content: SoloModesTopic },
  { id: 'architect', label: 'Architect blueprints', Content: ArchitectGuide },
  { id: 'multiplayer', label: 'Together', Content: MultiplayerModesTopic },
  { id: 'tactics', label: 'Tactics', Content: TacticsTopic },
  { id: 'online', label: 'Online rooms and rematches', Content: OnlineRoomsTopic },
  { id: 'leaderboards', label: 'Leaderboards', Content: LeaderboardsTopic },
  { id: 'powers', label: 'Powers', Content: PowersTopic },
] as const satisfies readonly HelpTopic[];

export type HelpTopicId = (typeof HELP_TOPICS)[number]['id'];
