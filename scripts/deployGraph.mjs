const rolloutId = ({ shard }) => `rollout:s${shard}`;

/**
 * The deploy after verification. The server image is pushed first, since infrastructure creates any
 * missing app with it. Shards roll out together; the site changes only once every shard is live, and
 * old apps stop only once the site is. `steps` supplies the work so the order is testable.
 */
export function deployGraph({ rollouts, infraChanged, serialShards = false, steps }) {
  const handovers = rollouts.filter(({ mode }) => mode === 'handover');
  const tasks = [
    { id: 'image', label: 'Build and push server image', run: steps.image },
    { id: 'infra', dependsOn: ['image'], label: infraChanged ? 'Deploy infrastructure' : 'Check infrastructure outputs', run: steps.infra },
    { id: 'buildWeb', label: 'Build web artifact', run: steps.buildWeb },
    ...rollouts.map((rollout, index) => ({
      id: rolloutId(rollout),
      dependsOn: ['infra', ...(serialShards && index > 0 ? [rolloutId(rollouts[index - 1])] : [])],
      label: `Roll out shard ${rollout.shard}`,
      run: () => steps.rollout(rollout),
    })),
    { id: 'publishWeb', dependsOn: ['buildWeb', ...rollouts.map(rolloutId)], label: 'Publish web', run: steps.publishWeb },
    { id: 'verifyMap', dependsOn: ['publishWeb'], label: 'Verify published shard map and CSP', run: steps.verifyMap },
    { id: 'verifyLive', dependsOn: ['publishWeb'], label: 'Verify live web version', run: steps.verifyLive },
    // Stopped only now: open tabs of the old site keep signing in through the drained apps until here.
    ...handovers.map((rollout) => ({
      id: `stop:s${rollout.shard}`, dependsOn: ['verifyMap', 'verifyLive'], label: `Stop ${rollout.source.appName}`,
      run: () => steps.stopSource(rollout),
    })),
  ];
  const stops = handovers.map(({ shard }) => `stop:s${shard}`);
  const checks = rollouts.map(({ shard }) => `check:s${shard}`);
  tasks.push(...rollouts.map((rollout) => ({
    id: `check:s${rollout.shard}`, dependsOn: ['verifyMap', 'verifyLive', ...stops],
    label: `Check deployed configuration of ${rollout.target.appName}`, run: () => steps.checkTarget(rollout),
  })));
  // Last, so a dashboard failure is reported without ever holding back a shard or the site.
  tasks.push({
    id: 'dashboard', dependsOn: ['verifyMap', 'verifyLive', ...stops, ...checks], label: 'Deploy operations dashboard',
    run: steps.dashboard,
  });
  return tasks;
}
