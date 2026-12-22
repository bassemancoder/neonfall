export class ReplayReads {
  private readonly pending = new Map<string, Promise<unknown>>();

  run<Result>(key: string, task: () => Promise<Result>): Promise<Result> {
    const pending = this.pending.get(key);
    if (pending) return pending as Promise<Result>;
    if (this.pending.size >= 4) return Promise.reject(new Error('Replay reads busy'));
    const work = Promise.resolve().then(task).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }
}