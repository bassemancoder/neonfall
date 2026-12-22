import { describe, expect, it } from 'vitest';
import { runGraph } from './taskGraph.mjs';

const execute = (task) => task.run();
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('task graph', () => {
  it('starts independent tasks together and each dependent task only after its dependencies succeed', async () => {
    const events = [];
    const a = deferred();
    const b = deferred();
    const graph = runGraph([
      { id: 'a', run: () => { events.push('start a'); return a.promise; } },
      { id: 'b', run: () => { events.push('start b'); return b.promise; } },
      { id: 'c', dependsOn: ['a', 'b'], run: () => { events.push('start c'); } },
    ], { execute });
    await tick();
    expect(events).toEqual(['start a', 'start b']);
    a.resolve();
    await tick();
    expect(events).toEqual(['start a', 'start b']);
    b.resolve();
    await graph;
    expect(events).toEqual(['start a', 'start b', 'start c']);
  });

  it('starts nothing new after a failure, lets running tasks finish and reports every failure', async () => {
    const events = [];
    const slow = deferred();
    const graph = runGraph([
      { id: 'fails', run: () => Promise.reject(new Error('first broke')) },
      { id: 'slow', run: async () => { await slow.promise; events.push('slow finished'); } },
      { id: 'later', dependsOn: ['slow'], run: () => { events.push('later started'); } },
      { id: 'after', dependsOn: ['fails'], run: () => { events.push('after started'); } },
    ], { execute });
    const outcome = graph.then(() => null, (error) => error);
    await tick();
    expect(events).toEqual([]);
    slow.resolve();
    const error = await outcome;
    expect(events).toEqual(['slow finished']);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.message).toBe('fails: first broke. Not started: later, after.');
  });

  it('collects failures of tasks that were already running together', async () => {
    const error = await runGraph([
      { id: 'x', run: () => Promise.reject(new Error('x broke')) },
      { id: 'y', run: () => { throw new Error('y broke'); } },
    ], { execute }).catch((failure) => failure);
    expect(error.errors.map(({ message }) => message).sort()).toEqual(['x broke', 'y broke']);
    expect(error.message.replace(/\.$/, '').split('; ').sort()).toEqual(['x: x broke', 'y: y broke']);
  });

  it('rejects unknown dependencies, duplicates and cycles before running anything', async () => {
    let ran = false;
    const run = () => { ran = true; };
    await expect(runGraph([{ id: 'a', dependsOn: ['missing'], run }], { execute })).rejects.toThrow('unknown task missing');
    await expect(runGraph([{ id: 'a', run }, { id: 'a', run }], { execute })).rejects.toThrow('lists a twice');
    await expect(runGraph([
      { id: 'free', run },
      { id: 'a', dependsOn: ['b'], run },
      { id: 'b', dependsOn: ['a'], run },
    ], { execute })).rejects.toThrow('cycle among a, b');
    expect(ran).toBe(false);
  });
});
