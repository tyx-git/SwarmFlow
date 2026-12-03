// 对外事件：session/TUI 消费。监听器同步调用，异常隔离。
import type { ToolsResult } from "../error/base.js";
import type { CompactOrigin } from "./compact/types.js";

export type ContextEvent =
  | { type: "log_changed"; revision: number }
  | { type: "compact_start"; origin: CompactOrigin }
  | {
      type: "compact_commit";
      checkpointId: string;
      compactIndex: number;
      coveredEntries: number;
      summaryEntries: number;
      // 提交后窗口的估算占用：订阅方用它立刻更新用量显示，不必等下一次 token_update。
      postTokens: number;
    }
  | { type: "compact_failed"; origin: CompactOrigin; error: ToolsResult<string> }
  | { type: "compact_skipped"; origin: CompactOrigin; reason: string };

export class ContextEmitter {
  private listeners = new Set<(event: ContextEvent) => void>();

  emit(event: ContextEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不得影响主流程。
      }
    }
  }

  subscribe(listener: (event: ContextEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
