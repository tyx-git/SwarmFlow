### 1. 端点与请求头
```http
POST https://api.openai.com/v1/chat/completions
Authorization: Bearer $OPENAI_API_KEY
Content-Type: application/json
```

### 2. 完整请求
```json
{
  "model": "gpt-5.1",
  "messages": [
    { "role": "developer", "content": "You are a coding assistant." },
    { "role": "user", "content": "读取 src/index.ts 并总结" }
  ],
  "temperature": 0.7,
  "top_p": 1.0,
  "max_completion_tokens": 4096,
  "reasoning_effort": "medium",
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "read_file",
        "description": "读取文件内容",
        "parameters": {
          "type": "object",
          "properties": {
            "path": { "type": "string" },
            "offset": { "type": "integer" }
          },
          "required": ["path"],
          "additionalProperties": false
        },
        "strict": true
      }
    }
  ],
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

**DeepSeek**版本（thinking 是扩展字段）：
```json
{
  "model": "deepseek-flash",
  "messages": [
    { "role": "system", "content": "You are a coding assistant." },
    { "role": "user", "content": "读取 src/index.ts 并总结" }
  ],
  "thinking": { "type": "enabled" },
  "reasoning_effort": "high",
  "max_tokens": 4096,
  "stream": true
}
```

### 3. messages 的完整块类型
```json
{ "role": "system", "content": "..." }
{ "role": "developer", "content": "..." }
{ "role": "user", "content": "..." }
{ "role": "user", "content": [
  { "type": "text", "text": "这张图里是什么？" },
  { "type": "image_url", "image_url": { "url": "https://example.com/a.png", "detail": "auto" } },
  { "type": "input_audio", "input_audio": { "data": "<base64>", "format": "wav" } }
] }
{ "role": "assistant", "content": null,
  "tool_calls": [
    { "id": "call_abc", "type": "function",
      "function": { "name": "read_file", "arguments": "{\"path\":\"src/index.ts\"}" } }
  ] }
{ "role": "assistant", "content": "总结如下……",
  "reasoning_content": "先读文件，再归纳。" }
{ "role": "tool", "tool_call_id": "call_abc", "content": "export const x = 1;" }
```
**要点**：
content 可以是字符串，或 content parts 数组；assistant 可以为 null（纯工具调用时）。
arguments 永远是 JSON 字符串，不是对象。
reasoning_content 是 DeepSeek 等非 OpenAI 厂商的思考回放字段；OpenAI 不返回该字段。

### 4. 完整响应
```json
{
  "id": "chatcmpl-abc",
  "object": "chat.completion",
  "created": 1760000000,
  "model": "gpt-5.1",
  "system_fingerprint": "fp_123",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": null,
        "refusal": null,
        "reasoning_content": "先读取文件……",
        "tool_calls": [
          {
            "id": "call_abc",
            "type": "function",
            "function": {
              "name": "read_file",
              "arguments": "{\"path\":\"src/index.ts\"}"
            }
          }
        ],
        "annotations": []
      },
      "logprobs": null,
      "finish_reason": "tool_calls"
    }
  ],
  "usage": {
    "prompt_tokens": 120,
    "completion_tokens": 40,
    "total_tokens": 160,
    "prompt_tokens_details": { "cached_tokens": 0, "audio_tokens": 0 },
    "completion_tokens_details": { "reasoning_tokens": 10, "audio_tokens": 0 }
  },
  "service_tier": "default"
}
```
finish_reason：stop / length / tool_calls / content_filter / function_call（旧）。
**DeepSeek**额外返回缓存字段：
```json
"usage": {
  "prompt_tokens": 120,
  "completion_tokens": 40,
  "total_tokens": 160,
  "prompt_cache_hit_tokens": 96,
  "prompt_cache_miss_tokens": 24
}
```
### 5. 流式
每个 chunk：
```json
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[{"index":0,"delta":{"content":"我来"},"finish_reason":null}]}
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"read_file","arguments":""}}]},"finish_reason":null}]}
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"path\":\"src/"}}]},"finish_reason":null}]}
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}
data: {"id":"chatcmpl-abc","object":"chat.completion.chunk","created":1760000000,"model":"gpt-5.1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":40,"total_tokens":160}}
```
data: [DONE]
**归约规则**：
delta.content 拼接成文本；delta.reasoning_content 拼接成思考。
delta.tool_calls[] 按 index 聚合：首个片段带 id + function.name，后续片段只带 function.arguments 字符串碎片。
finish_reason 在最后一个 choice chunk 上；tool_calls 表示本轮有工具调用。
usage 在 choices: [] 的独立 chunk 里，需要请求时带 stream_options.include_usage（OpenAI）。
以 data: [DONE] 结束；没有该行说明连接被截断。

### 6. 工具回放
```json
{
  "model": "gpt-5.1",
  "messages": [
    { "role": "user", "content": "读取 src/index.ts" },
    { "role": "assistant", "content": null,
      "tool_calls": [
        { "id": "call_abc", "type": "function",
          "function": { "name": "read_file", "arguments": "{\"path\":\"src/index.ts\"}" } }
      ] },
    { "role": "tool", "tool_call_id": "call_abc", "content": "export const x = 1;" }
  ],
  "tools": [ ... ]
}
```
**规则**：每个 tool_calls[].id 对应一条 role:"tool"，顺序一致；DeepSeek thinking 模式下，带工具调用的 assistant turn 需要回传 reasoning_content，否则会 400。