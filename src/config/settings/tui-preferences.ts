/**
 * 全局 TUI 偏好。
 *
 * 运行时偏好 DTO：TUI 启动时经 session RPC 读取，
 * 模型选择命令也用它把当前选择与交互偏好同步回界面。
 */

/** 全局 TUI 偏好设置 */
export interface GlobalTuiPreferences {
  /** 模型配置名称 */
  modelConfigName?: string;
  /** 模型提供商 */
  modelProvider?: string;
  /** 模型选择键 */
  modelSelectionKey?: string;
  /** 模型 ID */
  modelId?: string;
  /** 思维链级别 */
  thinkingLevel: string;
  /** 强调色 */
  accentColor?: string;
  /** 禁用的技能列表 */
  disabledSkills?: string[];
  /** 权限模式偏好。默认 "reversible" */
  permissionMode?: string;
}

/** 创建默认的全局 TUI 偏好设置对象 */
export function createGlobalTuiPreferences(
  partial?: Partial<GlobalTuiPreferences>,
): GlobalTuiPreferences {
  return {
    thinkingLevel: "",
    ...partial,
  };
}
