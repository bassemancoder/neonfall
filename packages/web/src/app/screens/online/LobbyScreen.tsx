import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState } from 'react';
import { Globe, Link, Lock, MessageCircle, Plus, Share2, UserX } from 'lucide-react';
import { BOT_DIFFICULTIES, type BotDifficulty } from '@neonfall/core/engine/bots';
import { DEFAULT_CHILL_LEVEL, GAME_MODE_IDS, type GameModeId } from '@neonfall/core/engine/modes';
import { isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import { supportsMatchGameMode } from '@neonfall/core/game';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import { canStartRoomRound, shardOf, type LobbyFeedbackPreset, type RoomPlayer, type RoomSettings, type RoomState } from '@neonfall/core/net';
import type { LobbyFeedbackDisplay, LobbyFeedbackView } from '@/net/RemoteSession';
import { BOT_LABELS, LOBBY_FEEDBACK_LABELS, LOCAL_MODES, MODE_LABELS, TACTICS_LENGTH_LABELS, type LocalMode } from '../../format';
import { tacticsPiecesFor, TACTICS_LENGTHS, type TacticsLength } from '@neonfall/core/engine/tactics';
import styles from './LobbyScreen.module.css';
import { MenuScreen } from '../../menu/MenuScreen';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import overlayStyles from '../../hud/Overlay.module.css';
import { adjustChillLevel, ChillLevel, ChillRecordsButton } from '../../chill/ChillMenu';
import { LeaderboardIndicator } from '../../scores/LeaderboardIndicator';
import { hostedLeaderboardEligibility } from '../../scores/leaderboardEligibility';
import { inviteUrl } from '../../platform/inviteLink';
import { FeedbackChooser, preventRepeatedFeedback } from './FeedbackChooser';
import { displayGamerTag, roomPlayerIdentity, TaggedName } from '../../account/gamerTagIdentity';

type LobbyMode = LocalMode;

function toLobbyMode(settings: RoomSettings): LobbyMode {
  if (settings.tactics) return 'tactics';
  if (settings.matchMode === 'teamWar') return 'teamWar';
  if (settings.matchMode === 'coop') return settings.extended ? 'coopExtended' : 'coop';
  if (settings.matchMode !== 'versusWar') return 'versus';
  return settings.powers ? 'versusWarPowers' : 'versusWar';
}

function tacticsSettings(length: TacticsLength, blockGeometry: BlockGeometry = 'planar', advanced = false): RoomSettings {
  // The server ignores the real-time fields of a Tactics room.
  return {
    matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false,
    ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
    tactics: { length, ...(advanced ? { advanced: true } : {}) },
  };
}

function toSettings(
  mode: LobbyMode,
  gameMode: GameModeId,
  teamOrder?: number[],
  chillLevel = DEFAULT_CHILL_LEVEL,
  blockGeometry: BlockGeometry = 'planar',
): RoomSettings {
  if (mode === 'tactics') return tacticsSettings('standard', blockGeometry);
  const matchMode = mode === 'coopExtended' ? 'coop' : mode === 'versusWarPowers' ? 'versusWar' : mode;
  const objective = supportsMatchGameMode(matchMode, gameMode) ? gameMode : 'marathon';
  return {
    matchMode,
    gameMode: objective,
    ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
    ...(objective === 'chill' ? { chillLevel } : {}),
    extended: mode === 'coopExtended',
    powers: mode === 'versusWarPowers',
    ...(mode === 'teamWar' ? { teamOrder: [...(teamOrder ?? [0, 1, 2, 3])] } : {}),
  };
}

export interface LobbyProps {
  room: RoomState;
  localPlayerId: string | null;
  connected: boolean;
  error: string | null;
  onConfigure: (settings: RoomSettings) => void;
  onSpectator: (playerId: string, spectator: boolean) => void;
  onAddBot: (difficulty: BotDifficulty) => void;
  onRemoveBot: (playerId: string) => void;
  onKick: (playerId: string, lobbyRevision: number) => void;
  onStart: () => void;
  onReady: (ready: boolean) => void;
  feedback: LobbyFeedbackView;
  onFeedback: (preset: LobbyFeedbackPreset) => boolean;
  onLeave: () => void;
}

export function LobbyScreen(props: LobbyProps) {
  const { room, localPlayerId, connected, error } = props;
  const [copied, setCopied] = useState<'code' | 'link' | 'shareRefused' | null>(null);
  const [kickTarget, setKickTarget] = useState<{ id: string; name: string; revision: number } | null>(null);
  const kickOpener = useRef<HTMLButtonElement | null>(null);
  const [feedbackRevision, setFeedbackRevision] = useState<number | null>(null);
  const sayButton = useRef<HTMLButtonElement | null>(null);
  const inviteRow = useRef<HTMLDivElement | null>(null);
  /** The add-bot choice the controller last left, so Up from Max players returns to it. */
  const lastBotButton = useRef<HTMLButtonElement | null>(null);
  const capacitySelect = useRef<HTMLSelectElement>(null);
  const menuRef = useMenuNavigation({
    id: 'lobby',
    enabled: kickTarget === null && feedbackRevision === null,
    onBack: props.onLeave,
    onAction: (action, element) => {
      const fromBots = action === 'down' && element?.hasAttribute('data-add-bot');
      const backToBots = action === 'up' && element === capacitySelect.current
        ? (lastBotButton.current?.isConnected && !lastBotButton.current.disabled ? lastBotButton.current
          : menuRef.current?.querySelector<HTMLButtonElement>('[data-add-bot]:not(:disabled)') ?? null)
        : null;
      const capacityTarget = fromBots ? capacitySelect.current : backToBots;
      if (capacityTarget && !capacityTarget.disabled) {
        document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
        capacityTarget.dataset.padFocus = 'true';
        capacityTarget.focus({ preventScroll: true });
        capacityTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return true;
      }
      if (action !== 'down' || !element) return false;
      const invite = inviteRow.current;
      const inRow = invite?.contains(element) ?? false;
      if (element !== sayButton.current && !inRow) return false;
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])];
      // Down leaves a right-aligned or centred row in document order, where spatial scoring skips ahead.
      const from = inRow ? buttons.findLastIndex((button) => invite!.contains(button)) : buttons.indexOf(element);
      const next = from >= 0 ? buttons[from + 1] : undefined;
      if (!next) return false;
      document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
      next.dataset.padFocus = 'true';
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    },
    onAdjust: (element, direction) => {
      if (element.hasAttribute('data-player-limit')) {
        if (canEdit && !teamWar) configure({ playerLimit: Math.max(Math.max(2, seated.length), Math.min(6, room.maxPlayers + direction)) });
        return true;
      }
      if (adjustChillLevel(element, direction, (level) => props.onConfigure(
        toSettings(mode, room.gameMode, room.teamOrder, level, room.blockGeometry),
      ))) return true;
      if (element.tagName !== 'SELECT') return false;
      if (element.hasAttribute('data-team-slot')) {
        const select = element as HTMLSelectElement;
        assignTeamSlot(Number(select.dataset.teamSlot), Math.max(0, Math.min(3, Number(select.value) + direction)));
        return true;
      }
      return false;
    },
  });

  const me = room.players.find((player) => player.id === localPlayerId);
  const isHost = me?.host ?? false;
  const mode = toLobbyMode(room);
  const teamWar = mode === 'teamWar';
  const teamOrder = room.teamOrder ?? [0, 1, 2, 3];
  const seated = room.players.filter((player) => !player.spectator);
  const watching = room.players.filter((player) => player.spectator);
  // Watchers cannot make a match, so the host needs someone holding a board.
  const canEdit = isHost && connected && room.phase === 'lobby';
  // Every member picks their own role; the host cannot move anyone else.
  const canSwitch = connected && room.phase === 'lobby' && !!me?.connected && !me.bot;
  const configure = (changes: Partial<RoomSettings>) => props.onConfigure({
    ...toSettings(mode, room.gameMode, room.teamOrder, room.chillLevel, room.blockGeometry),
    ...(room.tactics ? { tactics: room.tactics } : {}),
    playerLimit: room.playerLimit ?? 6,
    ...changes,
  });
  const canStart = isHost && connected && canStartRoomRound(room);
  const canSay = connected && room.phase === 'lobby' && !!me?.connected && !me.bot;
  const eligibility = connected ? hostedLeaderboardEligibility(room.leaderboardEligibility) : null;
  const assignTeamSlot = (position: number, seat: number) => {
    if (!canEdit || !teamWar || teamOrder[position] === seat) return;
    const order = [...teamOrder];
    const other = order.indexOf(seat);
    if (other < 0) return;
    [order[position], order[other]] = [order[other], order[position]];
    props.onConfigure(toSettings(mode, room.gameMode, order, room.chillLevel, room.blockGeometry));
  };
  const closeKick = () => {
    setKickTarget(null);
    if (kickOpener.current?.isConnected) kickOpener.current.focus();
    else menuRef.current?.querySelector<HTMLButtonElement>('[data-pad-initial]')?.focus();
  };
  const closeFeedback = () => {
    setFeedbackRevision(null);
    const target = sayButton.current?.isConnected && !sayButton.current.disabled ? sayButton.current
      : menuRef.current?.querySelector<HTMLButtonElement>('[data-pad-initial]');
    if (target && document.body.dataset.gamepad === 'true') {
      document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
      target.dataset.padFocus = 'true';
    }
    target?.focus();
  };

  const copy = (what: 'code' | 'link') => {
    void navigator.clipboard?.writeText(what === 'code' ? room.code : inviteUrl(room.code)).then(
      () => {
        setCopied(what);
        setTimeout(() => setCopied(null), 1500);
      },
      () => setCopied(null),
    );
  };
  const canShare = typeof navigator.share === 'function';
  const share = () => {
    // A dismissed sheet rejects with AbortError; a controller press lacks the activation Share needs.
    void navigator.share({ title: 'Neonfall', text: translate('Join my Neonfall room {{code}}', { code: room.code }), url: inviteUrl(room.code) })
      .catch((failure: unknown) => {
        if (!(failure instanceof DOMException) || failure.name !== 'NotAllowedError') return;
        setCopied('shareRefused');
        setTimeout(() => setCopied(null), 4000);
      });
  };

  return (
    <MenuScreen ref={menuRef} className={styles.screen} onBack={props.onLeave} backLabel={translate('Leave')}>
      <div className={styles.inner}>
        <h1 className={styles.title}>{translate('Lobby')}</h1>

        <section className={styles.codeCard}>
          <div className={styles.visibility}>
            {room.visibility === 'public' ? <Globe size={14} /> : <Lock size={14} />}
            <span>{room.visibility === 'public' ? translate('Public') : translate('Private')}</span>
            <span>{translate('Shard #{{shard}}', { shard: shardOf(room.code) })}</span>
          </div>
          {room.name && <h2 className={styles.roomName}>{room.name}</h2>}
          <span className={styles.label}>{translate('Room code')}</span>
          <button type="button" data-pad-initial className={styles.code} onClick={() => copy('code')} title={translate('Copy code')}>
            {room.code}
          </button>
          <span className={styles.help}>{copied === 'code' ? translate('Copied')
            : copied === 'link' ? translate('Invite link copied')
            : copied === 'shareRefused' ? translate('Share needs a tap or click. Copy invite link works from a controller.')
            : translate('Share this with your friends')}</span>
          <div ref={inviteRow} className={styles.inviteActions}>
            <button type="button" className={styles.inviteButton} onClick={() => copy('link')}>
              <Link size={16} aria-hidden="true" />{translate('Copy invite link')}</button>
            {canShare && <button type="button" className={styles.inviteButton} onClick={share}>
              <Share2 size={16} aria-hidden="true" />{translate('Share')}</button>}
          </div>
        </section>

        <section className={styles.group}>
          <div className={styles.rosterHeading}>
            <span className={styles.label}>{translate('Players {{count}} / {{maximum}}', { count: seated.length, maximum: room.maxPlayers })}</span>
            <button ref={sayButton} type="button" className={styles.sayButton} disabled={!canSay}
              aria-haspopup="dialog" aria-expanded={feedbackRevision !== null}
              onKeyDown={preventRepeatedFeedback} onClick={() => setFeedbackRevision(room.lobbyRevision)}>
              <MessageCircle size={18} aria-hidden="true" />{' '}{translate('Say')}</button>
          </div>
          <ul className={styles.roster}>
            {seated.map((player, index) => (
              <li key={player.id} className={styles.player}>
                <span className={styles.seat}>{index + 1}</span>
                <LobbyName player={player} localPlayerId={localPlayerId}
                  feedback={props.feedback.messages.find((entry) => entry.playerId === player.id)} />
                {player.bot && <span className={styles.tag}>{translateLabel(BOT_LABELS[player.bot.difficulty])}</span>}
                {player.ping !== null && (
                  <span className={styles.ping}>{player.ping}ms</span>
                )}
                {player.host && <span className={styles.tag}>{translate('host')}</span>}
                {teamWar && <span className={styles.teamTag}>{translate('Team {{team}}', { team: teamOrder.indexOf(Number(player.id.slice(1)) - 1) < 2 ? 'A' : 'B' })}</span>}
                {player.id === localPlayerId && (!player.host || teamWar) && <button type="button" className={styles.roleButton}
                  disabled={!canSwitch} onClick={() => props.onSpectator(player.id, true)}>{translate('Watch')}</button>}
                {room.phase === 'lobby' && player.connected && (
                  <span className={styles.tag}>{player.bot || player.ready ? translate('ready') : translate('not ready')}</span>
                )}
                {!player.connected && !player.bot && <span className={styles.away}>{translate('away')}</span>}
                {isHost && player.bot && (
                  <button
                    type="button"
                    className={styles.roleButton}
                    disabled={!canEdit}
                    onClick={() => props.onRemoveBot(player.id)}
                  >{translate('Remove')}</button>
                )}
                {isHost && !player.host && !player.bot && (
                  <div className={styles.memberActions}>
                    <button type="button" className={styles.kickButton} disabled={!canEdit} aria-label={translate('Kick {{name}}', { name: tagOf(player) })} title={translate('Kick {{name}}', { name: tagOf(player) })}
                      onClick={(event) => { kickOpener.current = event.currentTarget; setKickTarget({ id: player.id, name: tagOf(player), revision: room.lobbyRevision }); }}><UserX size={17} /></button>
                  </div>
                )}
              </li>
            ))}
            {Array.from({ length: Math.max(0, room.maxPlayers - seated.length) }, (_, index) => (
              <li key={`empty-${index}`} className={`${styles.player} ${styles.empty}`}>
                <span className={styles.seat}>{seated.length + index + 1}</span>
                <span className={styles.name}>{translate('Waiting…')}</span>
              </li>
            ))}
          </ul>
          {isHost && room.phase === 'lobby' && seated.length < room.maxPlayers && (
            <div className={styles.addBot} role="group" aria-labelledby="lobby-add-bot">
              <span id="lobby-add-bot" className={styles.addBotLabel}>{translate('Add bot')}</span>
              <div className={styles.addBotChoices}>
                {BOT_DIFFICULTIES.map((difficulty) => (
                  <button
                    key={difficulty}
                    type="button"
                    data-add-bot={difficulty}
                    className={styles.addBotButton}
                    disabled={!canEdit}
                    aria-label={translate('Add {{difficulty}} bot', { difficulty: translateLabel(BOT_LABELS[difficulty]) })}
                    onFocus={(event) => { lastBotButton.current = event.currentTarget; }}
                    onClick={() => props.onAddBot(difficulty)}
                  ><Plus size={14} aria-hidden="true" />{translateLabel(BOT_LABELS[difficulty])}</button>
                ))}
              </div>
            </div>
          )}
        </section>

        {teamWar && <section className={styles.group} aria-label={translate('Teams')}>
          <span className={styles.label}>{translate('Teams')}</span>
          <div className={styles.teamSlots}>
            {teamOrder.map((seat, position) => <label key={position} className={styles.teamSlot}>
              <span>{translate('Team {{team}} / {{lane}}', { team: position < 2 ? 'A' : 'B', lane: position % 2 + 1 })}</span>
              <select className={styles.select} aria-label={translate('Team {{team}}, lane {{lane}}', { team: position < 2 ? 'A' : 'B', lane: position % 2 + 1 })}
                data-team-slot={position} disabled={!canEdit} value={seat}
                onChange={(event) => assignTeamSlot(position, Number(event.target.value))}>
                {[0, 1, 2, 3].map((candidate) => <option key={candidate} value={candidate}>
                  {(() => { const player = seated.find((entry) => entry.id === `p${candidate + 1}`); return player ? tagOf(player) : translate('Empty seat {{seat}}', { seat: candidate + 1 }); })()}
                </option>)}
              </select>
            </label>)}
          </div>
        </section>}

        {watching.length > 0 && (
          <section className={styles.group}>
            <span className={styles.label}>
              {translate('Watching {{count}} / {{maximum}}', { count: watching.length, maximum: room.maxSpectators })}
            </span>
            <ul className={styles.roster}>
              {watching.map((player) => (
                <li key={player.id} className={styles.player}>
                  <span className={styles.seat}>·</span>
                  <LobbyName player={player} localPlayerId={localPlayerId}
                    feedback={props.feedback.messages.find((entry) => entry.playerId === player.id)} />
                  {player.ping !== null && <span className={styles.ping}>{player.ping}ms</span>}
                  {!player.connected && <span className={styles.away}>{translate('away')}</span>}
                  {player.id === localPlayerId && seated.length < room.maxPlayers && (
                    <button
                      type="button"
                      className={styles.roleButton}
                      disabled={!canSwitch}
                      onClick={() => props.onSpectator(player.id, false)}
                    >{translate('Play')}</button>
                  )}
                  {isHost && !player.host && (
                    <button type="button" className={styles.kickButton} disabled={!canEdit} aria-label={translate('Kick {{name}}', { name: tagOf(player) })} title={translate('Kick {{name}}', { name: tagOf(player) })}
                      onClick={(event) => { kickOpener.current = event.currentTarget; setKickTarget({ id: player.id, name: tagOf(player), revision: room.lobbyRevision }); }}><UserX size={17} /></button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className={styles.group}>
          <span className={styles.label}>{translate('Match type')}</span>
          <label className={styles.capacityControl}>
            <span>{translate('Max players')}</span>
            <select ref={capacitySelect} data-player-limit value={room.maxPlayers} disabled={!canEdit || teamWar}
              onChange={(event) => configure({ playerLimit: Number(event.target.value) })}>
              {[2, 3, 4, 5, 6].map((limit) => <option key={limit} value={limit} disabled={limit < seated.length}>{limit}</option>)}
            </select>
          </label>
          <div className={styles.chips}>
            {LOCAL_MODES.map((option) => (
              <button
                key={option.value}
                type="button"
                disabled={!canEdit || (option.value === 'teamWar' && (seated.length > 4 || (room.playerLimit ?? 6) < 4))}
                title={option.value === 'teamWar' && (seated.length > 4 || (room.playerLimit ?? 6) < 4) ? translate('Team War needs four players.') : undefined}
                aria-pressed={mode === option.value}
                className={`${styles.chip} ${mode === option.value ? styles.chipActive : ''}`}
                onClick={() => props.onConfigure(
                  toSettings(option.value, room.gameMode, room.teamOrder, room.chillLevel, room.blockGeometry),
                )}
              >
                {translateLabel(option.label)}
              </button>
            ))}
          </div>

          <div className={styles.label} style={{ marginTop: '0.9rem' }}>{translate('Blocks')}</div>
          <div className={styles.chips} role="group" aria-label={translate('Blocks')}>
            <button type="button" disabled={!canEdit} aria-pressed={(room.blockGeometry ?? 'planar') === 'planar'}
              className={`${styles.chip} ${(room.blockGeometry ?? 'planar') === 'planar' ? styles.chipActive : ''}`}
              onClick={() => configure({ blockGeometry: 'planar' })}>{translate('2D')}</button>
            <button type="button" disabled={!canEdit}
              aria-pressed={room.blockGeometry === 'projected3d'}
              className={`${styles.chip} ${room.blockGeometry === 'projected3d' ? styles.chipActive : ''}`}
              onClick={() => configure({ blockGeometry: 'projected3d' })}>{translate('Projected 3D')}</button>
          </div>

          <div className={styles.label} style={{ marginTop: '0.9rem' }}
            data-leaderboard-anchor aria-describedby={eligibility ? 'lobby-eligibility' : undefined}>{translate(room.tactics ? 'Game length' : 'Game mode')}<LeaderboardIndicator eligibility={eligibility} id="lobby-eligibility" />
          </div>
          {room.tactics ? <div className={styles.chips}>
            {TACTICS_LENGTHS.map((length) => (
              <button
                key={length}
                type="button"
                disabled={!canEdit}
                aria-pressed={room.tactics?.length === length}
                className={`${styles.chip} ${room.tactics?.length === length ? styles.chipActive : ''}`}
                title={translate('{{pieces}} pieces each', { pieces: tacticsPiecesFor(Math.max(2, seated.length), length) })}
                onClick={() => props.onConfigure(tacticsSettings(length, room.blockGeometry, room.tactics?.advanced === true))}
              >
                {translateLabel(TACTICS_LENGTH_LABELS[length])}
              </button>
            ))}
          </div> : <div className={styles.chips}>
            {GAME_MODE_IDS.filter((id) => isRoomGameMode(id) && supportsMatchGameMode(room.matchMode, id)).map((id) => (
              <button
                key={id}
                type="button"
                disabled={!canEdit}
                aria-pressed={room.gameMode === id}
                className={`${styles.chip} ${room.gameMode === id ? styles.chipActive : ''}`}
                onClick={() => props.onConfigure(toSettings(mode, id, room.teamOrder, room.chillLevel, room.blockGeometry))}
              >
                {translateLabel(MODE_LABELS[id])}
              </button>
            ))}
          </div>}
          {room.tactics && <span className={styles.help}>{translate('{{pieces}} pieces each', { pieces: tacticsPiecesFor(Math.max(2, seated.length), room.tactics.length) })}</span>}
          {room.tactics && <>
            <div className={styles.label} style={{ marginTop: '0.9rem' }}>{translate('Previews')}</div>
            <div className={styles.chips} role="group" aria-label={translate('Previews')} data-tactics-previews>
              {[false, true].map((advanced) => (
                <button key={String(advanced)} type="button" disabled={!canEdit}
                  aria-pressed={(room.tactics?.advanced === true) === advanced}
                  className={`${styles.chip} ${(room.tactics?.advanced === true) === advanced ? styles.chipActive : ''}`}
                  data-tactics-advanced={advanced}
                  onClick={() => configure({ tactics: { length: room.tactics?.length ?? 'standard', ...(advanced ? { advanced } : {}) } })}>
                  {translate(advanced ? 'Advanced' : 'Standard play')}
                </button>
              ))}
            </div>
            <span className={styles.help}>{translate(room.tactics.advanced
              ? 'No previews: work out the points and falls yourself'
              : 'Points and moves are previewed')}</span>
          </>}
          {!isHost && <span className={styles.help}>{translate('The host picks the match settings.')}</span>}
          {room.gameMode === 'chill' && mode !== 'tactics' && <>
            <ChillLevel revision={room.lobbyRevision} commitOnRelease level={room.chillLevel ?? DEFAULT_CHILL_LEVEL} disabled={!canEdit}
              onChange={(level) => props.onConfigure(
                toSettings(mode, room.gameMode, room.teamOrder, level, room.blockGeometry),
              )} />
            <ChillRecordsButton category={room.players.filter((player) => !player.spectator).length <= 1 ? 'solo' : mode} />
          </>}
        </section>

        {!connected && <p className={styles.warning}>{translate('Reconnecting…')}</p>}
        {error && <p className={styles.warning} role="alert">{translateLabel(error)}</p>}

        <div className={styles.actions}>
          {teamWar && seated.length !== 4 && <p className={styles.help}>{translate('Team War needs four players.')}</p>}
          {me && !me.spectator && room.phase === 'lobby' && (
            <button type="button" className={styles.button}
              aria-pressed={me.ready} disabled={!connected}
              aria-describedby={eligibility ? 'lobby-eligibility' : undefined}
              onClick={() => props.onReady(!me.ready)}>
              {me.ready ? translate('Not ready') : translate('Ready')}
            </button>
          )}
          {isHost && (
            <button
              type="button"
              className={styles.button}
              disabled={!canStart}
              aria-describedby={eligibility ? 'lobby-eligibility' : undefined}
              onClick={props.onStart}
            >{translate('Start match')}</button>
          )}
          {room.phase === 'lobby' && (
            <p className={styles.help}>{translate('Starting requires two connected humans, including spectators, and every human player ready. Changing players or settings clears readiness.')}</p>
          )}
        </div>
      </div>
      {feedbackRevision !== null && <FeedbackChooser
        allowed={canSay && feedbackRevision === room.lobbyRevision}
        canSend={props.feedback.canSend} onSend={props.onFeedback} onClose={closeFeedback} />}
      {kickTarget && <KickConfirmation name={kickTarget.name}
        allowed={canEdit && room.lobbyRevision === kickTarget.revision && room.players.some((player) => player.id === kickTarget.id && !player.host && !player.bot)}
        onCancel={closeKick}
        onConfirm={() => { props.onKick(kickTarget.id, kickTarget.revision); closeKick(); }} />}
    </MenuScreen>
  );
}

function tagOf(player: RoomPlayer): string {
  return displayGamerTag(player.name, roomPlayerIdentity(player));
}

function LobbyName({ player, localPlayerId, feedback }: {
  player: RoomPlayer; localPlayerId: string | null; feedback: LobbyFeedbackDisplay | undefined;
}) {
  return <span className={styles.name}>
    <TaggedName name={player.name} identity={roomPlayerIdentity(player)} />
    {player.id === localPlayerId && <span className={styles.you}>{' '}{translate('you')}</span>}
    {!player.bot && <span className={styles.feedback} role="status" aria-label={translate('{{name}} feedback', { name: tagOf(player) })} aria-live="polite" aria-atomic="true">
      {feedback && <span key={feedback.sequence}>
        <span className={overlayStyles.srOnly}>{tagOf(player)}: </span>{translateLabel(LOBBY_FEEDBACK_LABELS[feedback.preset])}
      </span>}
    </span>}
  </span>;
}

function KickConfirmation({ name, allowed, onConfirm, onCancel }: {
  name: string; allowed: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const cancel = () => { dialog.current?.close(); onCancel(); };
  const menuRef = useMenuNavigation({ id: 'kick-confirmation', priority: 30, onBack: cancel, onMenu: cancel });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancelButton.current?.focus();
    return () => element?.close();
  }, []);
  return (
    <dialog ref={dialog} className={overlayStyles.confirmation} aria-labelledby="kick-title" aria-describedby="kick-warning" onCancel={(event) => { event.preventDefault(); cancel(); }}>
      <div ref={menuRef}>
        <h2 id="kick-title">{translate('Kick {{name}}?', { name })}</h2>
        <p id="kick-warning">{translate('Blocked from rejoining until this room closes.')}</p>
        {!allowed && <p role="alert">{translate('The lobby changed. Cancel and select the member again.')}</p>}
        <div className={overlayStyles.actions}>
          <button ref={cancelButton} type="button" data-pad-initial className={overlayStyles.button} onClick={cancel}>{translate('Cancel')}</button>
          <button type="button" disabled={!allowed} className={`${overlayStyles.button} ${styles.kickConfirm}`}
            onClick={() => { dialog.current?.close(); onConfirm(); }}>{translate('Kick player')}</button>
        </div>
      </div>
    </dialog>
  );
}
