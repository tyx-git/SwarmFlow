/**
 * 自动上下文压缩阈值。
 *
 * 压缩阈值（compact_before_turn / compact_mid_turn）是固定默认值。
 */

export { DEFAULT_THRESHOLDS } from "../env.js";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

/** 上下文管理阈值的配置接口。 */
export interface ContextThresholds {
  /** 用户输入边界的自动压缩触发百分比。 */
  compact_before_turn: number;
  /** 工具调用后中途自动压缩触发百分比，必须 >= compact_before_turn。 */
  compact_mid_turn: number;
}
