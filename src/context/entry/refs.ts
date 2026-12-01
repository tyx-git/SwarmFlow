// msgRef 分配器：API 可见消息的稳定引用（m00001），一旦分配不再改变、永不复用。
import type { LogEntry, MsgRef } from "./types.js";

export class RefAllocator {
  private counter = 0;

  next(): MsgRef {
    this.counter += 1;
    return `m${String(this.counter).padStart(5, "0")}`;
  }

  restoreFrom(entries: readonly LogEntry[]): void {
    this.counter = 0;
    this.mergeFrom(entries);
  }

  mergeFrom(entries: readonly LogEntry[]): void {
    for (const entry of entries) {
      const ref = entry.meta["msgRef"];
      if (typeof ref !== "string" || !ref.startsWith("m")) continue;
      const value = Number.parseInt(ref.slice(1), 10);
      if (Number.isInteger(value) && value > this.counter) {
        this.counter = value;
      }
    }
  }

  snapshotCounters(): number {
    return this.counter;
  }

  restoreCounters(counter: number | undefined): void {
    if (typeof counter !== "number" || !Number.isInteger(counter) || counter < 0) return;
    if (counter > this.counter) this.counter = counter;
  }
}
