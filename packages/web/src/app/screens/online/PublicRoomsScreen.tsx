import { translate, translateLabel } from '@/i18n';
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Eye, Globe, LogIn, RefreshCw, Signal, Users } from 'lucide-react';
import { MAX_ROOM_PLAYERS, type RoomJoinRole } from '@neonfall/core/net';
import { onlinePermission } from '@/net/connectivity';
import { comparePublicRooms, discoverPublicRooms, publicRoomType, type PublicRoomSortColumn, type PublicRoomSortDirection, type PublicRoomType, type PublicShardRooms } from '@/net/publicRooms';
import { LOCAL_MODES, MODE_LABELS, TACTICS_LENGTH_LABELS } from '../../format';
import styles from './PublicRoomsScreen.module.css';

export const PUBLIC_ROOM_FILTERS: Array<{ value: PublicRoomType | 'all'; label: string }> = [
  { value: 'all', label: 'All room types' },
  ...LOCAL_MODES.map(({ value, label }) => ({ value, label })),
  { value: 'solo', label: 'Solo' },
];

const SORT_COLUMNS: Array<{ value: PublicRoomSortColumn; label: string }> = [
  { value: 'name', label: 'Room' },
  { value: 'type', label: 'Type' },
  { value: 'players', label: 'Players' },
  { value: 'ping', label: 'Ping' },
];

function usePublicRooms() {
  const [results, setResults] = useState<PublicShardRooms[]>([]);
  const [shardIds, setShardIds] = useState<number[]>([]);
  const [refreshing, setRefreshing] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    const permission = onlinePermission();
    const lifetime = new AbortController();
    const cooldowns = new Map<number, number>();
    let pending: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (lifetime.signal.aborted || permission?.signal.aborted || document.hidden || pending) return;
      clearTimeout(timer);
      const cycle = new AbortController();
      pending = cycle;
      setRefreshing(true);
      setError(null);
      try {
        await discoverPublicRooms({
          permission, signal: AbortSignal.any([lifetime.signal, cycle.signal]), cooldowns,
          onShards: (shards) => {
            const ids = shards.map((shard) => shard.id);
            setShardIds(ids);
            setResults((current) => current.filter((result) => ids.includes(result.shard)));
          },
          onShard: (result) => setResults((current) => [...current.filter((entry) => entry.shard !== result.shard), result]),
        });
      } catch (failure) {
        if (!lifetime.signal.aborted && !cycle.signal.aborted && !permission?.signal.aborted) {
          setError(failure instanceof Error ? failure.message : 'Could not load public rooms.');
        }
      } finally {
        pending = null;
        if (!lifetime.signal.aborted) setRefreshing(false);
        if (!lifetime.signal.aborted && !permission?.signal.aborted && !document.hidden) timer = setTimeout(() => void run(), 10_000);
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (document.hidden) pending?.abort();
      else void run();
    };
    refresh.current = () => void run();
    document.addEventListener('visibilitychange', visibility);
    void run();
    return () => {
      lifetime.abort();
      pending?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      refresh.current = () => {};
    };
  }, []);

  return { results, shardIds, refreshing, error, refresh: () => refresh.current() };
}

export interface PublicRoomsProps {
  gamerTag: string;
  joining: boolean;
  disabled: boolean;
  filter: PublicRoomType | 'all';
  capacity: number | 'all';
  onFilter: (filter: PublicRoomType | 'all') => void;
  onCapacity: (capacity: number | 'all') => void;
  onJoin: (code: string, gamerTag: string, role: RoomJoinRole) => void;
}

export function PublicRoomsScreen({ gamerTag, joining, disabled, filter, capacity, onFilter, onCapacity, onJoin }: PublicRoomsProps) {
  const [sort, setSort] = useState<{ column: PublicRoomSortColumn; direction: PublicRoomSortDirection }>({ column: 'name', direction: 'ascending' });
  const sortBy = (column: PublicRoomSortColumn) => setSort((current) => ({
    column, direction: current.column === column && current.direction === 'ascending' ? 'descending' : 'ascending',
  }));
  const directory = usePublicRooms();
  const rooms = directory.results.flatMap((result) => result.rooms.map((room) => ({ ...room, shard: result.shard, ping: result.ping })))
    .filter((room) => filter === 'all' || publicRoomType(room) === filter)
    .filter((room) => capacity === 'all' || room.maxPlayers === capacity)
    .sort((left, right) => comparePublicRooms(left, right, sort.column, sort.direction));
  const available = directory.results.filter((result) => result.state === 'ready').length;
  const failed = directory.results.filter((result) => result.state === 'unavailable');
  const incompatible = directory.results.filter((result) => result.state === 'incompatible');

  return (
    <section className={styles.screen} aria-label={translate('Public rooms')}>
      <div className={styles.inner}>
        <header className={styles.header}>
          <h2>{translate('Public Rooms')}</h2>
          <button type="button" className={styles.iconButton} disabled={directory.refreshing || joining} aria-label={translate('Refresh rooms')} title={translate('Refresh rooms')} onClick={directory.refresh}>
            <RefreshCw size={19} className={directory.refreshing ? styles.spinning : undefined} />
          </button>
        </header>

        <div className={styles.toolbar}>
          <label className={styles.filter}>
            <span>{translate('Room type')}</span>
            <select data-pad-initial data-room-filter aria-label={translate('Room type')} value={filter} onChange={(event) => onFilter(event.target.value as PublicRoomType | 'all')}>
              {PUBLIC_ROOM_FILTERS.map((option) => <option key={option.value} value={option.value}>{translateLabel(option.label)}</option>)}
            </select>
          </label>
          <label className={styles.filter}>
            <span>{translate('Max players')}</span>
            <select data-room-capacity aria-label={translate('Max players')} value={capacity} onChange={(event) => onCapacity(event.target.value === 'all' ? 'all' : Number(event.target.value))}>
              <option value="all">{translate('All sizes')}</option>
              {Array.from({ length: MAX_ROOM_PLAYERS - 1 }, (_, index) => index + 2).map((limit) => <option key={limit} value={limit}>{limit}</option>)}
            </select>
          </label>
        </div>

        <div className={styles.status} role="status">
          <span><Globe size={14} />{translate('{{available}}/{{total}} shards', { available, total: directory.shardIds.length })}</span>
          <span>{joining ? translate('Joining room...') : directory.refreshing ? translate('Refreshing...') : translate('roomCount', { count: rooms.length })}</span>
        </div>
        {directory.error && <p className={styles.warning} role="alert">{translateLabel(directory.error)}</p>}
        {failed.length > 0 && <p className={styles.warning}>{translate('Unavailable shards: {{shards}}. Other results are shown.', { shards: failed.map((result) => `#${result.shard}`).join(', ') })}</p>}
        {incompatible.length > 0 && <p className={styles.warning}>{translate('Incompatible shards: {{shards}}. Refresh the app after the servers update.', { shards: incompatible.map((result) => `#${result.shard}`).join(', ') })}</p>}

        <table className={styles.rooms} aria-label={translate('Public rooms')}>
          <thead>
            <tr className={styles.columns}>
              {SORT_COLUMNS.map((column) => (
                <th key={column.value} scope="col" aria-sort={sort.column === column.value ? sort.direction : 'none'}>
                  <button type="button" disabled={joining} aria-label={translate('Sort by {{column}}', { column: translateLabel(column.label) })} onClick={() => sortBy(column.value)}>
                    {translateLabel(column.label)}
                    {sort.column !== column.value ? <ArrowUpDown size={14} /> : sort.direction === 'ascending' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
                  </button>
                </th>
              ))}
              <th scope="col">{translate('Actions')}</th>
            </tr>
          </thead>
          <tbody>
          {rooms.map((room) => {
            const canJoin = room.phase === 'lobby' && room.playerCount < room.maxPlayers;
            const canWatch = room.spectatorCount < room.maxSpectators;
            const type = PUBLIC_ROOM_FILTERS.find((option) => option.value === publicRoomType(room))!.label;
            return (
              <tr key={room.code} className={styles.room} data-room-code={room.code}>
                <th scope="row" className={styles.identity}>
                  <h2>{room.name}</h2>
                  <span className={styles.code}>{room.code}</span>
                </th>
                <td className={styles.details}><strong>{translateLabel(type)}</strong><span>{room.tactics ? translateLabel(TACTICS_LENGTH_LABELS[room.tactics.length]) : translateLabel(MODE_LABELS[room.gameMode])}{room.gameMode === 'chill' && !room.tactics ? `, ${translate('Level {{level}}', { level: room.chillLevel ?? 1 })}` : ''}{room.blockGeometry === 'projected3d' ? ` · ${translate('Projected 3D')}` : ''}{room.tactics?.advanced ? ` · ${translate('Advanced')}` : ''}</span></td>
                <td className={styles.capacity}>
                  <span><Users size={14} />{translate('{{count}}/{{maximum}} players', { count: room.playerCount, maximum: room.maxPlayers })}</span>
                  {!canJoin && <span>{room.phase === 'lobby' ? translate('Full') : room.phase === 'playing' ? translate('Playing') : translate('Results')}</span>}
                </td>
                <td className={styles.ping} title={translate('Estimated HTTP round-trip to this shard')}><Signal size={16} />{room.ping ?? '?'} ms</td>
                <td className={styles.rowActions}>
                  <button type="button" className={styles.join} disabled={joining || disabled || !canJoin} aria-label={translate('Join {{name}} ({{code}})', { name: room.name, code: room.code })} onClick={() => onJoin(room.code, gamerTag, 'player')}><LogIn size={16} />{translate('Join')}</button>
                  <button type="button" className={styles.watch} disabled={joining || disabled || !canWatch} aria-label={translate('Watch {{name}} ({{code}})', { name: room.name, code: room.code })} onClick={() => onJoin(room.code, gamerTag, 'spectator')}><Eye size={16} />{translate('Watch')}</button>
                </td>
              </tr>
            );
          })}
          </tbody>
        </table>
        {rooms.length === 0 && <div className={styles.empty}>
          <Globe size={32} aria-hidden="true" />
          <h2>{directory.refreshing && directory.results.length === 0 ? translate('Finding rooms...') : filter === 'all' && capacity === 'all' ? translate('No public rooms available') : translate('No rooms match these filters')}</h2>
        </div>}
      </div>
    </section>
  );
}