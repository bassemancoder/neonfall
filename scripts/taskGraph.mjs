import { timed } from './release.mjs';

function checkGraph(tasks) {
  const byId = new Map();
  for (const task of tasks) {
    if (byId.has(task.id)) throw new Error(`Task graph lists ${task.id} twice.`);
    byId.set(task.id, task);
  }
  const remaining = new Map(tasks.map((task) => [task.id, new Set(task.dependsOn ?? [])]));
  for (const [id, dependencies] of remaining) {
    for (const dependency of dependencies) {
      if (!byId.has(dependency)) throw new Error(`Task ${id} depends on unknown task ${dependency}.`);
    }
  }
  while (remaining.size > 0) {
    const ready = [...remaining].filter(([, dependencies]) => dependencies.size === 0).map(([id]) => id);
    if (ready.length === 0) throw new Error(`Task graph has a cycle among ${[...remaining.keys()].join(', ')}.`);
    for (const id of ready) remaining.delete(id);
    for (const dependencies of remaining.values()) for (const id of ready) dependencies.delete(id);
  }
  return byId;
}

/**
 * Starts every task as soon as all of its dependencies succeed. After the first failure no new
 * task starts, running tasks finish, and one error reports every failure and every skipped task.
 */
export async function runGraph(tasks, { execute = (task) => timed(task.label ?? task.id, task.run) } = {}) {
  const byId = checkGraph(tasks);
  const waiting = new Set(byId.keys());
  const succeeded = new Set();
  const running = new Set();
  const failures = [];

  const startReady = () => {
    if (failures.length > 0) return;
    for (const id of [...waiting]) {
      const task = byId.get(id);
      if (!(task.dependsOn ?? []).every((dependency) => succeeded.has(dependency))) continue;
      waiting.delete(id);
      const promise = Promise.resolve()
        .then(() => execute(task))
        .then(() => { succeeded.add(id); }, (error) => { failures.push({ id, error }); })
        .finally(() => { running.delete(promise); });
      running.add(promise);
    }
  };

  startReady();
  while (running.size > 0) {
    await Promise.race(running);
    startReady();
  }
  if (failures.length > 0) {
    const reasons = failures.map(({ id, error }) => `${id}: ${error instanceof Error ? error.message : String(error)}`);
    const skipped = waiting.size > 0 ? ` Not started: ${[...waiting].join(', ')}.` : '';
    throw new AggregateError(failures.map(({ error }) => error), `${reasons.join('; ')}.${skipped}`);
  }
}
