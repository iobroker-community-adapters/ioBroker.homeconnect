/**
 * Work a stop has to wait for: whatever still writes after the unload callback is lost or meets a closed database
 * (the fleet rule, Entwicklung/CLAUDE_CODING.md, section on `onUnload`).
 */
export class PendingWork {
  private readonly running = new Set<Promise<unknown>>();

  /**
   * Remember work until it is done.
   *
   * @param work the work
   * @returns the same promise
   */
  follow<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const done = (): void => {
      this.running.delete(work);
    };
    work.then(done, done);
    return work;
  }

  /** Wait until nothing is underway, the work included that starts while this waits. Never rejects. */
  async settled(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled(this.running);
    }
  }
}
