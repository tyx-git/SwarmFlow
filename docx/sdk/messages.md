### 1. 端点与请求头
```http
POST https://api.anthropic.com/v1/messages
x-api-key: $ANTHROPIC_API_KEY
anthropic-version: 2023-06-01
anthropic-beta: <可选，如 interleaved-thinking-2025-05-14>
Content-Type: application/json
```

### 2. 完整请求
```json
{
  "model": "claude-sonnet-4-6",
  "max_tokens": 4096,
  "system": [
    { "type": "text", "text": "You are a coding assistant.",
      "cache_control": { "type": "ephemeral" } }
  ],
  "messages": [
    { "role": "user", "content": [ { "type": "text", "text": "读取 src/index.ts 并总结" } ] }
  ],
  "tools": [
    {
      "name": "read_file",
      "description": "读取文件内容",
      "input_schema": {
        "type": "object",
        "properties": { "path": { "type": "string" } },
        "required": ["path"]
      }
    }
  ],
  "tool_choice": { "type": "auto" },
  "thinking": { "type": "enabled", "budget_tokens": 2048 },
  "temperature": 0.7,
  "top_p": 1.0,
  "stream": true
}
```
**DeepSeek** 版本：
```json
{
  "model": "deepseek-flash",
  "max_tokens": 4096,
  "messages": [ { "role": "user", "content": "读取 src/index.ts 并总结" } ],
  "thinking": { "type": "enabled" },
  "output_config": { "effort": "high" },
  "stream": true
}
```
字段差异：budget_tokens 在 DeepSeek 被忽略；temperature Anthropic 范围 0–1、DeepSeek 0–2；cache_control 在 DeepSeek 被忽略。

### 3. content block 全集
```json
{ "type": "text", "text": "...", "citations": [ ... ] }

{ "type": "image",
  "source": { "type": "base64", "media_type": "image/png", "data": "<base64>" } }

{ "type": "image",
  "source": { "type": "url", "url": "https://example.com/a.png" } }

{ "type": "document",
  "source": { "type": "base64", "media_type": "application/pdf", "data": "<base64>" } }

{ "type": "tool_use", "id": "toolu_abc", "name": "read_file",
  "input": { "path": "src/index.ts" } }

{ "type": "tool_result", "tool_use_id": "toolu_abc",
  "content": [ { "type": "text", "text": "export const x = 1;" } ],
  "is_error": false }

{ "type": "thinking", "thinking": "先读取文件……", "signature": "<sig>" }
{ "type": "redacted_thinking", "data": "<opaque>" }

{ "type": "server_tool_use", "id": "srv_abc", "name": "web_search", "input": { "query": "..." } }
{ "type": "web_search_tool_result", "tool_use_id": "srv_abc", "content": [ ... ] }
```
角色只有 user / assistant；system 走顶层 system，但 DeepSeek 允许对话中间出现 system 消息。

### 4. tools 与 tool_choice
```json
{ "name": "read_file", "description": "读取文件",
  "input_schema": { "type": "object", "properties": { "path": { "type": "string" } },
                    "required": ["path"] } }
```
```json
{ "type": "auto" }
{ "type": "any", "disable_parallel_tool_use": false }
{ "type": "tool", "name": "read_file" }
{ "type": "none" }
```
服务端工具示例：
```json
{ "type": "web_search_20250305", "name": "web_search", "max_uses": 5 }
```
### 5. 完整响应
```json
{
  "id": "msg_abc",
  "type": "message",
  "role": "assistant",
  "model": "claude-sonnet-4-6",
  "content": [
    { "type": "thinking", "thinking": "先读取文件……", "signature": "<sig>" },
    { "type": "text", "text": "我来读取。" },
    { "type": "tool_use", "id": "toolu_abc", "name": "read_file",
      "input": { "path": "src/index.ts" } }
  ],
  "stop_reason": "tool_use",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 120,
    "output_tokens": 40,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0,
    "cache_creation": {
      "ephemeral_5m_input_tokens": 0,
      "ephemeral_1h_input_tokens": 0
    },
    "server_tool_use": { "web_search_requests": 0 }
  }
}
```
stop_reason：end_turn / max_tokens / stop_sequence / tool_use / pause_turn / refusal。

### 6. 流式事件
```
message_start
content_block_start
content_block_delta
content_block_stop
...（重复每个 block）
message_delta
message_stop
```
**事件示例**：
```json
event: message_start
data: {"type":"message_start","message":{"id":"msg_abc","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-6","stop_reason":null,"usage":{"input_tokens":120,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先读取"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"<sig>"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_abc","name":"read_file","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"src/"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":40}}

event: message_stop
data: {"type":"message_stop"}
delta 类型：text_delta / thinking_delta / signature_delta / input_json_delta / citations_delta。
```
**规则**：
- tool_use 的 input 是逐段 partial_json，在 content_block_stop 时拼完再 JSON.parse。
- input 用量在 message_start，output 用量在 message_delta；DeepSeek 要求以最终 message_delta.usage 为准。
- 没有 [DONE]；以 message_stop 结束。连接先断 = 响应不完整。
- 可能穿插 ping；错误是 event: error + {"type":"error","error":{...}}。

### 7. 工具回放
```json
{
  "messages": [
    { "role": "user", "content": "读取 src/index.ts" },
    { "role": "assistant", "content": [
      { "type": "thinking", "thinking": "……", "signature": "<sig>" },
      { "type": "text", "text": "我来读取。" },
      { "type": "tool_use", "id": "toolu_abc", "name": "read_file", "input": { "path": "src/index.ts" } }
    ] },
    { "role": "user", "content": [
      { "type": "tool_result", "tool_use_id": "toolu_abc",
        "content": [ { "type": "text", "text": "export const x = 1;" } ] }
    ] }
  ]
}
```
**规则**：
- 每个 tool_use.id 都要有配对的 tool_result.tool_use_id。
- 同一轮的 tool_result 要放在同一条 user 消息里，且排在该消息所有 text 之前。
- thinking + signature 必须原样回传（工具续轮时）；DeepSeek 不支持 redacted_thinking。