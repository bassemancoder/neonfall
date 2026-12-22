import { CosmosClient, type Container } from '@azure/cosmos';
import { DefaultAzureCredential } from '@azure/identity';
import { MAX_PLAYERS } from '@neonfall/core/engine/constants';
import { BLOCK_GEOMETRIES, isBlockGeometry } from '@neonfall/core/engine/types';
import { BOARD_CAPACITY, CONTROL_TYPES, improvesOn, isControlType, isReplayId, isScoreSource, leaderboardId, maxTicksFor, scoreSlotKey } from '@neonfall/core/net';
import { ACTIVE_BOARDS, type BoardKey, type ScoreMetadata, type ScoreRecord, type ScoreStore, type ScoreWriteResult } from './ScoreStore';
import { MAX_REPLAY_DOCUMENT_BYTES } from '../replay/ReplayRecording';
import { log } from '../../log';
import { COSMOS_ATTEMPT_MS, cosmosAttempt, retryCosmos } from '../../cosmosRetry';

const MAX_WRITE_ATTEMPTS = 4;
// Regional shards reach Cosmos across an ocean; the browser gives the whole sweep 8 seconds.
const DELETE_CONCURRENCY = 8;
const SCORE_FIELDS = 'c.playerId, c.playerCount, c.name, c.country, c.controlType, c.blockGeometry, c.source, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion';

interface ScoreDocument extends ScoreRecord {
  id: string;
  leaderboardId: string;
  _etag?: string;
}

export interface CosmosOptions {
  endpoint: string;
  database: string;
  container: string;
}

export function createScoreContainer(options: CosmosOptions): Container {
  // The SDK waits 60 s by default; one stuck request once cost a shard its ownership lease.
  const client = new CosmosClient({
    endpoint: options.endpoint, aadCredentials: new DefaultAzureCredential(),
    connectionPolicy: { requestTimeout: COSMOS_ATTEMPT_MS },
  });
  return client.database(options.database).container(options.container);
}

/** Sprint ranks on time; every other mode ranks on score. Ties go to the newer row. */
function orderBy(gameMode: BoardKey['gameMode']): string {
  return gameMode === 'sprint'
    ? 'c.leaderboardId ASC, c.elapsedTicks ASC, c.createdAt DESC'
    : 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC';
}

/**
 * One document per player/input per board, keyed so another run in that slot replaces
 * its row rather than adding one. Conditional writes preserve improvements across
 * shards; conditional trimming cannot delete a row improved after its selection.
 */
export class CosmosScoreStore implements ScoreStore {
  private readonly container: Container;

  constructor(options: CosmosOptions | Container) {
    // Managed identity only: the account has local authentication disabled.
    this.container = 'items' in options ? options : createScoreContainer(options);
  }

  async top(board: BoardKey): Promise<ScoreMetadata[]> {
    const partition = leaderboardId(board.gameMode, board.scope);
    const { resources } = await retryCosmos((options) => this.container.items
      .query<ScoreDocument>(
        {
          query: `SELECT ${SCORE_FIELDS} FROM c WHERE c.leaderboardId = @board ORDER BY ${orderBy(board.gameMode)} OFFSET 0 LIMIT @limit`,
          parameters: [
            { name: '@board', value: partition },
            { name: '@limit', value: BOARD_CAPACITY },
          ],
        },
        { partitionKey: partition, ...options },
      )
      .fetchAll(), { label: 'scores.top' });

    return resources.map((document) => strip(document, board));
  }

  async leader(board: BoardKey, replayId: string): Promise<ScoreRecord | null> {
    const partition = leaderboardId(board.gameMode, board.scope);
    const { resources } = await retryCosmos((options) => this.container.items.query<ScoreDocument>({
      query: `SELECT TOP 1 ${SCORE_FIELDS}, IIF(c.replayId = @replayId, c.replayData, null) AS replayData FROM c WHERE c.leaderboardId = @board ORDER BY ${orderBy(board.gameMode)}`,
      parameters: [{ name: '@board', value: partition }, { name: '@replayId', value: replayId }],
    }, { partitionKey: partition, ...options }).fetchAll(), { label: 'scores.leader' });
    const leader = resources[0];
    return leader ? { ...strip(leader, board),
      ...(leader.replayId === replayId && leader.replayData ? { replayData: leader.replayData } : {}),
    } : null;
  }

  async put(board: BoardKey, entry: ScoreRecord): Promise<ScoreWriteResult> {
    const partition = leaderboardId(board.gameMode, board.scope);
    const document: ScoreDocument = {
      ...entry,
      id: `${partition}:${scoreSlotKey(entry)}`,
      leaderboardId: partition,
    };
    if (Buffer.byteLength(JSON.stringify(document)) > MAX_REPLAY_DOCUMENT_BYTES) throw new Error('Replay document too large');

    const item = this.container.item(document.id, partition);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      let current: ScoreDocument | undefined;
      try {
        current = (await retryCosmos((options) => item.read<ScoreDocument>(options), { label: 'scores.read' })).resource;
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
      }
      if (current) {
        const previous = strip(current, board);
        if (entry.replayHash && previous.replayHash === entry.replayHash) return 'saved';
        if (!improvesOn(board.gameMode, entry, previous)) return 'notBetter';
      }
      try {
        if (current) {
          const condition = etagOf(current);
          await cosmosAttempt((options) => item.replace(document, { accessCondition: { type: 'IfMatch', condition }, ...options }));
        } else {
          await cosmosAttempt((options) => this.container.items.create(document, options));
        }
      } catch (error) {
        const code = statusCode(error);
        if (current ? code === 404 || code === 412 : code === 409) {
          log.debug('cosmosWriteConflict', { store: 'scores', partition, attempt: attempt + 1, statusCode: code });
          continue;
        }
        throw error;
      }
      await this.trim(board, partition);
      return 'written';
    }
    log.error('cosmosWriteContention', { store: 'scores', partition, attempts: MAX_WRITE_ATTEMPTS });
    throw new Error('Leaderboard write conflict limit reached');
  }

  /** Every row key is known from the owner and input, so no cross-partition query is needed. */
  async deleteOwner(playerId: string): Promise<number> {
    const targets = ACTIVE_BOARDS.flatMap((board) => {
      const partition = leaderboardId(board.gameMode, board.scope);
      return CONTROL_TYPES.flatMap((controlType) => BLOCK_GEOMETRIES.map((blockGeometry) => ({
        partition, id: `${partition}:${scoreSlotKey({ playerId, controlType, blockGeometry })}`,
      })));
    });
    let deleted = 0;
    let next = 0;
    const failures: unknown[] = [];
    // Workers never reject, so the sweep stays pending (holding its admission) until every delete settles.
    const worker = async (): Promise<void> => {
      while (failures.length === 0 && next < targets.length) {
        const target = targets[next++]!;
        try {
          await retryCosmos((options) => this.container.item(target.id, target.partition).delete(options), { label: 'scores.delete' });
          deleted++;
        } catch (error) {
          if (statusCode(error) !== 404) failures.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: DELETE_CONCURRENCY }, worker));
    if (failures.length > 0) throw failures[0];
    return deleted;
  }

  private async trim(board: BoardKey, partition: string): Promise<void> {
    const { resources } = await retryCosmos((options) => this.container.items
      .query<{ id: string; _etag: string }>(
        {
          query: `SELECT c.id, c._etag FROM c WHERE c.leaderboardId = @board ORDER BY ${orderBy(board.gameMode)} OFFSET @capacity LIMIT 20`,
          parameters: [
            { name: '@board', value: partition },
            { name: '@capacity', value: BOARD_CAPACITY },
          ],
        },
        { partitionKey: partition, ...options },
      )
      .fetchAll(), { label: 'scores.trimQuery' });

    for (const candidate of resources) {
      try {
        // A retried conditional delete that already landed answers 404, which is skipped below.
        const condition = etagOf(candidate);
        await retryCosmos((options) => this.container.item(candidate.id, partition).delete({
          accessCondition: { type: 'IfMatch', condition }, ...options,
        }), { label: 'scores.trim' });
      } catch (error) {
        if (statusCode(error) !== 404 && statusCode(error) !== 412) throw error;
        log.debug('cosmosTrimSkipped', { partition, statusCode: statusCode(error) });
      }
    }
  }
}

function statusCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function etagOf(document: { _etag?: string }): string {
  if (typeof document._etag !== 'string' || document._etag.length === 0) {
    throw new Error('Missing leaderboard document version');
  }
  return document._etag;
}

function strip(document: ScoreDocument, board: BoardKey): ScoreMetadata {
  if (!isControlType(document.controlType)) throw new Error('Invalid leaderboard control type');
  if (!isScoreSource(document.source)) throw new Error('Invalid leaderboard source');
  if (document.blockGeometry !== undefined && !isBlockGeometry(document.blockGeometry)) {
    throw new Error('Invalid leaderboard block geometry');
  }
  const playerCount = document.playerCount;
  if (!Number.isInteger(playerCount) ||
    (board.scope === 'solo' ? playerCount !== 1 : board.scope === 'teamWar' ? playerCount !== 4 : playerCount < 2 || playerCount > MAX_PLAYERS)) {
    throw new Error('Invalid leaderboard player count');
  }
  if (document.replayTicks !== undefined && (!Number.isInteger(document.replayTicks) ||
    document.replayTicks <= 0 || document.replayTicks < document.elapsedTicks || document.replayTicks > maxTicksFor(board.gameMode))) {
    throw new Error('Invalid leaderboard replay ticks');
  }
  return {
    playerId: document.playerId,
    playerCount,
    controlType: document.controlType,
    blockGeometry: document.blockGeometry ?? 'planar',
    source: document.source,
    ...(document.replayHash ? { replayHash: document.replayHash } : {}),
    ...(document.replayTicks !== undefined ? { replayTicks: document.replayTicks } : {}),
    ...(isReplayId(document.replayId) && Number.isSafeInteger(document.replayVersion)
      ? { replayId: document.replayId, replayVersion: document.replayVersion! } : {}),
    name: document.name,
    country: document.country,
    score: document.score,
    lines: document.lines,
    level: document.level,
    elapsedTicks: document.elapsedTicks,
    piecesPlaced: document.piecesPlaced,
    createdAt: document.createdAt,
  };
}
