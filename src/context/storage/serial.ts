// SerialRunner：一次只跑一个任务的执行器。
// 写入路径需要「排队 + 串行 + 失败不传染」，裸 promise 链能串行，却看不出
// 「现在有没有任务在跑」——调用方只能先 await 再猜状态，猜错就是数据丢失。
const NOOP = (): void => {};

export class SerialRunner {
  private chain: Promise<void> = Promise.resolve();
  private inFlight = 0;

  // 有任务还没结束（含正在执行的与排队中的）。与「调用方 await 已返回」严格同步：
  // 计数在返回给调用方的 promise 上递减，而不是在内部链上。
  get busy(): boolean {
    return this.inFlight > 0;
  }

  // 等到此刻队列里没有任务。用吞错的影子链而不是 inFlight：影子链只会晚于或等于
  // 在飞任务结束，且不会因为某次失败而 reject。
  idle(): Promise<void> {
    return this.chain;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    this.inFlight += 1;
    const run = this.chain.then(() => task());
    // 链上挂吞错的影子：一次失败不让后续任务连带失败，调用方拿到的仍是真实结果。
    this.chain = run.then(NOOP, NOOP);
    return run.then(
      (value) => {
        this.inFlight -= 1;
        return value;
      },
      (error: unknown) => {
        this.inFlight -= 1;
        throw error;
      },
    );
  }
}
