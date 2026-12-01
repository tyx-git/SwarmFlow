// entry id 分配器：按类型前缀生成单调递增 id，计数器可持久化、可恢复。
// 不变量：id 永不复用；rewind 截断后也不会把序号放回去。
import type { EntryId, EntryType, LogEntry } from "./types.js";

const TYPE_PREFIX_MAP: Record<EntryType, string> = {
  system_prompt: "sys",
  work_start: "ws",
  work_end: "we",
  input_received: "in",
  turn_start: "ts",
  turn_end: "te",
  user_message: "user",
  agent_result: "ar",
  assistant_text: "asst",
  reasoning: "rsn",
  tool_call: "tc",
  tool_result: "tr",
  ask_request: "askq",
  ask_resolution: "askr",
  no_reply: "nr",
  compact_marker: "cm",
  compact_context: "cc",
  summary: "sum",
  interruption_marker: "int",
  sub_agent_start: "sas",
  sub_agent_tool_call: "satc",
  sub_agent_end: "sae",
  status: "st",
  error: "err",
  token_update: "tok",
};

export class LogIdAllocator {
  private counters = new Map<string, number>();

  next(type: EntryType): EntryId {
    const prefix = TYPE_PREFIX_MAP[type];
    const value = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, value);
    return `${prefix}-${String(value).padStart(3, "0")}`;
  }

  // 只重置：加载完日志后按条目的最大序号恢复。
  restoreFrom(entries: readonly LogEntry[]): void {
    this.counters.clear();
    this.mergeFrom(entries);
  }

  // 只向上合并：用于把窗口内最大值并入持久化计数器。
  mergeFrom(entries: readonly LogEntry[]): void {
    for (const entry of entries) {
      const dash = entry.id.lastIndexOf("-");
      if (dash <= 0) continue;
      const prefix = entry.id.slice(0, dash);
      const value = Number.parseInt(entry.id.slice(dash + 1), 10);
      if (!Number.isInteger(value) || value < 0) continue;
      if (value > (this.counters.get(prefix) ?? 0)) {
        this.counters.set(prefix, value);
      }
    }
  }

  snapshotCounters(): Record<string, number> {
    return Object.fromEntries(this.counters);
  }

  // 只接受非负整数，且只向上合并（meta.json 可能落后于日志）。
  restoreCounters(counters: Record<string, number> | undefined): void {
    if (!counters) return;
    for (const [prefix, value] of Object.entries(counters)) {
      if (!Number.isInteger(value) || value < 0) continue;
      if (value > (this.counters.get(prefix) ?? 0)) {
        this.counters.set(prefix, value);
      }
    }
  }

  getCounter(type: EntryType): number {
    return this.counters.get(TYPE_PREFIX_MAP[type]) ?? 0;
  }
}

export { TYPE_PREFIX_MAP };
