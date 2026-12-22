import { HeuristicBot } from './HeuristicBot';
import { registerBot } from './registry';
import { DEFAULT_BOT_KIND } from './types';

registerBot(DEFAULT_BOT_KIND, (context) => new HeuristicBot(context));

export { BotDirector } from './BotDirector';
export type { BotDirectorCheckpoint } from './BotDirector';
export {
  isRemoteBotPlan,
  RemoteBotRunner,
  RemotePlanBook,
  REMOTE_PLAN_MAX_PATH,
  SeatPlanner,
  type RemoteBotPlan,
  type RemoteBotSeat,
  type RemotePlacement,
} from './remote';
export {
  boardFeatures,
  scoreFeatures,
  type BotWeights,
  type Features,
  type SurfaceFeatures,
} from './evaluate';
export { HeuristicBot } from './HeuristicBot';
export type { HeuristicBotCheckpoint } from './HeuristicBot';
export {
  reachablePlacements,
  spawnPose,
  spinToward,
  type Placement,
  type Pose,
} from './placement';
export { botProfile, type BotProfile } from './profiles';
export { botKinds, createBot, isBotKind, isBotSpec, registerBot } from './registry';
export { choosePlacement, rankPlacements, type RankedPlacement, type SearchRequest } from './search';
export {
  BOT_DIFFICULTIES,
  DEFAULT_BOT_KIND,
  isBotDifficulty,
  type Bot,
  type BotContext,
  type BotDifficulty,
  type BotFactory,
  type BotInput,
  type BotPlanner,
  type BotSpec,
  type BotView,
} from './types';
