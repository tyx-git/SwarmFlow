### 1 端点与请求头
```http
POST https://api.openai.com/v1/responses
Authorization: Bearer $OPENAI_API_KEY
Content-Type: application/json
```
DeepSeek：

### 2 完整请求
```json
{
  "model": "gpt-5.1",
  "instructions": "You are a coding assistant.",
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "读取 src/index.ts 并总结" }
      ]
    }
  ],
  "tools": [
    {
      "type": "function",
      "name": "read_file",
      "description": "读取文件内容",
      "parameters": {
        "type": "object",
        "properties": { "path": { "type": "string" } },
        "required": ["path"],
        "additionalProperties": false
      },
      "strict": true
    }
  ],
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "reasoning": { "effort": "medium", "summary": "auto" },
  "text": { "format": { "type": "text" }, "verbosity": "medium" },
  "max_output_tokens": 4096,
  "temperature": 0.7,
  "top_p": 1.0,
  "stream": true,
  "store": false,
  "include": ["reasoning.encrypted_content"]
}
```
**字段全集**：
字段	类型	说明
model	string	必填
input	string | Item[]	与 instructions 至少一个
instructions	string	作为第一条 system
max_output_tokens	number	输出上限
temperature / top_p	number	采样
top_logprobs	number	0–20
tools	Tool[]	见 2.4
tool_choice	string | object	none/auto/required/{type:function,name}
parallel_tool_calls	boolean	并行工具
max_tool_calls	number	工具上限
reasoning	object	{effort, summary}
text	object	{format, verbosity}
stream	boolean	SSE
store	boolean	默认 true（OpenAI）；DeepSeek 恒 false
previous_response_id	string	接上一轮（要求 store）
conversation	string	服务端会话
include	string[]	如 reasoning.encrypted_content
background	boolean	后台模式
metadata	object	元数据
truncation	string	auto/disabled
prompt_cache_key / prompt_cache_retention	string	缓存
stream_options	object	流式选项
context_management	object	上下文管理
user	string	用户标识

### 3. input item 全集
```json
{ "type": "message", "role": "user",
  "content": [
    { "type": "input_text", "text": "..." },
    { "type": "input_image", "image_url": "https://example.com/a.png", "detail": "auto" },
    { "type": "input_file", "file_id": "file-api-xxx" }
  ] }

{ "type": "message", "role": "assistant",
  "content": [ { "type": "output_text", "text": "好的" } ] }

{ "type": "function_call", "call_id": "call_abc", "name": "read_file",
  "arguments": "{\"path\":\"src/index.ts\"}" }

{ "type": "function_call_output", "call_id": "call_abc",
  "output": "export const x = 1;" }

{ "type": "reasoning", "id": "rs_abc",
  "summary": [ { "type": "summary_text", "text": "..." } ],
  "content": [ { "type": "reasoning_text", "text": "..." } ],
  "encrypted_content": "gAAAA..." }

{ "type": "custom_tool_call", "call_id": "call_1", "name": "apply_patch",
  "input": "*** Begin Patch..." }

{ "type": "custom_tool_call_output", "call_id": "call_1", "output": "Done" }

{ "type": "tool_search_call", "call_id": "call_2", "execution": "client",
  "arguments": "{\"query\":\"file\"}" }

{ "type": "tool_search_output", "call_id": "call_2",
  "tools": [ { "type": "function", "name": "read_file", ... } ] }

{ "type": "item_reference", "id": "msg_abc" }
```
### 4. tools
```json
{ "type": "function", "name": "read_file", "description": "读取文件",
  "parameters": { "type": "object", "properties": { "path": { "type": "string" } },
                  "required": ["path"], "additionalProperties": false },
  "strict": true }

{ "type": "custom", "name": "apply_patch" }
{ "type": "web_search" }
{ "type": "tool_search", "execution": "client" }
{ "type": "deepseek_web_search" }
{ "type": "deepseek_read_url" }
```

### 5. 完整响应
```json
{
  "id": "resp_abc",
  "object": "response",
  "created_at": 1760000000,
  "status": "completed",
  "error": null,
  "incomplete_details": null,
  "instructions": "You are a coding assistant.",
  "max_output_tokens": 4096,
  "model": "gpt-5.1",
  "output": [
    {
      "type": "reasoning",
      "id": "rs_abc",
      "summary": [ { "type": "summary_text", "text": "先读取文件……" } ],
      "status": "completed"
    },
    {
      "type": "message",
      "id": "msg_abc",
      "status": "completed",
      "role": "assistant",
      "content": [
        { "type": "output_text", "text": "当前目录有……", "annotations": [] }
      ]
    },
    {
      "type": "function_call",
      "id": "fc_abc",
      "call_id": "call_abc",
      "name": "read_file",
      "arguments": "{\"path\":\"src/index.ts\"}",
      "status": "completed"
    }
  ],
  "parallel_tool_calls": true,
  "previous_response_id": null,
  "reasoning": { "effort": "medium", "summary": "auto" },
  "store": false,
  "temperature": 0.7,
  "text": { "format": { "type": "text" }, "verbosity": "medium" },
  "tool_choice": "auto",
  "tools": [ ... ],
  "top_p": 1.0,
  "truncation": "disabled",
  "usage": {
    "input_tokens": 120,
    "input_tokens_details": { "cached_tokens": 0 },
    "output_tokens": 40,
    "output_tokens_details": { "reasoning_tokens": 10 },
    "total_tokens": 160
  }
}
```
status：completed / incomplete / failed / in_progress。 incomplete_details.reason：max_output_tokens / content_filter。

### 6. 流式事件全集
事件	关键负载
response.created	response（status=in_progress）
response.in_progress	response
response.output_item.added	output_index、item
response.content_part.added	item_id、content_index、part
response.output_text.delta	item_id、content_index、delta
response.output_text.done	text（完整）
response.content_part.done	part
response.output_item.done	item（完整）
response.function_call_arguments.delta	item_id、delta
response.function_call_arguments.done	arguments（完整）
response.reasoning_summary_text.delta/.done	summary_index、delta/text
response.reasoning_text.delta/.done	content_index、delta/text
response.refusal.delta/.done	delta/refusal
response.custom_tool_call_input.delta/.done	input
response.web_search_call.in_progress/.searching/.completed	item_id
response.completed / .incomplete / .failed	response（含 output、usage）
error	code、message、param
**示例**：
```json
event: response.output_text.delta
data: {"type":"response.output_text.delta","sequence_number":7,"item_id":"msg_abc","output_index":1,"content_index":0,"delta":"我来"}

event: response.function_call_arguments.delta
data: {"type":"response.function_call_arguments.delta","sequence_number":9,"item_id":"fc_abc","output_index":2,"delta":"{\"path\":\"src/"}

event: response.function_call_arguments.done
data: {"type":"response.function_call_arguments.done","sequence_number":10,"item_id":"fc_abc","output_index":2,"arguments":"{\"path\":\"src/index.ts\"}"}

event: response.completed
data: {"type":"response.completed","sequence_number":12,"response":{ "id":"resp_abc","status":"completed","output":[...],"usage":{...} }}
```
**规则**：按 item_id/output_index 聚合；arguments 以 done 的完整值为准；usage 只在最终事件的 response.usage；没有 [DONE]。

### 7. 工具回放
```json
{
  "model": "gpt-5.1",
  "input": [
    { "role": "user", "content": "读取 src/index.ts" },
    { "type": "function_call", "call_id": "call_abc", "name": "read_file",
      "arguments": "{\"path\":\"src/index.ts\"}" },
    { "type": "function_call_output", "call_id": "call_abc",
      "output": "export const x = 1;" }
  ],
  "tools": [ ... ],
  "store": false
}
```
OpenAI 无状态时还要带上 reasoning item 的 encrypted_content（include 请求）；DeepSeek 不支持 encrypted，只支持明文 content，或直接省略。