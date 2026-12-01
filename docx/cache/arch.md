① system prompt（快照）
   session.ts:4979-4984  _getSystemPrompt() 读 _cachedSystemPrompt，命中直接返回
   session.ts:4957-4970  _assembleSystemPrompt() → assembleSystemPrompt(recipe)
                          → assembler.ts:242-290 assembleFullSystemPrompt（固定顺序：
                            agent 角色/工具/知识 → MEMORY.md → AGENTS.md → skills → SHELL_NOTES）
② 投影（log → API messages）
   activation.ts:465-478 getMessages()
     runtimeState = _buildRuntimeStateBlock()      // session.ts:3539-3583
     hookContext  = hookRuntime.getAdditionalContext()
     ephemeralTail = [runtimeState, hookContext].filter(Boolean).join("\n\n")
     projectToApiMessages(host._log, {systemPrompt, ephemeralTail, ...})
③ 归一化 + 尾巴追加（顺序很关键）
   projection/api.ts:69-84    system 置首（options.systemPrompt 覆盖日志里的 system_prompt）
   projection/api.ts:87-217   按 (turnIndex, roundIndex) 分组还原 assistant/tool_calls/tool_result
   projection/api.ts:230-236  校验工具协议、严格交替时 mergeConsecutiveSameRole
   projection/api.ts:238-247  最后 push { role:"user", content: ephemeralTail, _ephemeral_tail:true }
④ 供应商转换（只读，重新构造对象）
   anthropic-base.ts:193-337 / openai-chat.ts:160-263 / openai-responses.ts:277-367
⑤ 缓存字段注入
   anthropic-base.ts:506     _applyCacheBreakpoint(kwargs)
   anthropic-base.ts:507     _stripInternalMessageFlags(kwargs)   // 删 _ephemeral_tail
   openai-chat.ts:404-409    kwargs["prompt_cache_key"] = options.promptCacheKey
   openai-responses.ts:660   kwargs["prompt_cache_key"] = options.promptCacheKey
⑥ 发送 + 记账
   activation.ts:317-361 onTokenUpdate → token_update 条目（cacheRead/cacheCreation/cacheSupported）
   usage-accounting.ts:75-112 aggregateTokenUsage

> 本文件记录参考实现现状；重构目标设计见 docx/context/README.md（数据模型 / 投影 / 压缩 / API）。