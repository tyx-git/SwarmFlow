### 1. 端点与请求头
```http
POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent
x-goog-api-key: $GEMINI_API_KEY
Content-Type: application/json
```
**流式**：POST .../models/{model}:streamGenerateContent?alt=sse（也可 ?key= 传 key）。

### 2. 完整请求
```json
{
  "systemInstruction": {
    "parts": [ { "text": "You are a coding assistant." } ]
  },
  "contents": [
    {
      "role": "user",
      "parts": [ { "text": "读取 src/index.ts 并总结" } ]
    }
  ],
  "tools": [
    {
      "functionDeclarations": [
        {
          "name": "read_file",
          "description": "读取文件内容",
          "parameters": {
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"]
          }
        }
      ]
    }
  ],
  "toolConfig": {
    "functionCallingConfig": { "mode": "AUTO" }
  },
  "generationConfig": {
    "temperature": 0.7,
    "topP": 1.0,
    "topK": 40,
    "maxOutputTokens": 4096,
    "stopSequences": [],
    "thinkingConfig": { "thinkingBudget": 2048, "includeThoughts": true }
  },
  "safetySettings": []
}
```
contents[].role 只有 user / model；systemInstruction 独立于 contents。

### 3. part 全集
```json
{ "text": "..." }

{ "inlineData": { "mimeType": "image/png", "data": "<base64>" } }
{ "fileData": { "mimeType": "application/pdf", "fileUri": "gs://..." } }

{ "functionCall": { "name": "read_file", "args": { "path": "src/index.ts" } } }
{ "functionResponse": { "name": "read_file", "response": { "content": "..." } } }

{ "text": "思考……", "thought": true }
{ "thoughtSignature": "<opaque>" }
```
**要点**：
- functionCall.args 是 对象，不是 JSON 字符串（和 Chat 相反）。
- functionResponse.response 必须是 对象；数组/标量要包一层，如 {"result": [...]}。
- Gemini 3 的 thoughtSignature 必须原样回传，否则工具续轮可能被拒或降质。

### 4. 完整响应
```json
{
  "candidates": [
    {
      "index": 0,
      "content": {
        "role": "model",
        "parts": [
          { "text": "先读取文件……", "thought": true },
          { "text": "我来读取。" },
          { "functionCall": { "name": "read_file", "args": { "path": "src/index.ts" } } }
        ]
      },
      "finishReason": "STOP",
      "safetyRatings": [ ... ],
      "citationMetadata": { "citations": [] },
      "groundingMetadata": { "webSearchQueries": [], "groundingChunks": [] }
    }
  ],
  "promptFeedback": {},
  "usageMetadata": {
    "promptTokenCount": 120,
    "candidatesTokenCount": 40,
    "totalTokenCount": 160,
    "cachedContentTokenCount": 0,
    "thoughtsTokenCount": 10,
    "toolUsePromptTokenCount": 0
  }
}
```
finishReason：STOP / MAX_TOKENS / SAFETY / RECITATION / BLOCKLIST / PROHIBITED_CONTENT / SPII / MALFORMED_FUNCTION_CALL / OTHER。 被安全策略拦截时 candidates 可能为空，看 promptFeedback.blockReason。

### 5. 流式
```
data: {"candidates":[{"content":{"role":"model","parts":[{"text":"我来"}]},"index":0}]}
data: {"candidates":[{"content":{"role":"model","parts":[{"text":"读取文件。"}]},"index":0}]}
data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read_file","args":{"path":"src/index.ts"}}}]},"finishReason":"STOP","index":0}],"usageMetadata":{...}}
```
**规则**：
- 文本以增量 parts 到达；functionCall 通常整块到达（不保证逐段）。
- finishReason 在最后一个 chunk；usageMetadata 以最后一个 chunk 为准（累计值）。
- 原生端点不发 [DONE]，读到 EOF 结束。
- 每个 chunk 都是完整的 GenerateContentResponse，不是“delta 对象”。

### 6. 工具回放
```json
{
  "contents": [
    { "role": "user", "parts": [ { "text": "读取 src/index.ts" } ] },
    { "role": "model", "parts": [
      { "text": "我来读取。" },
      { "functionCall": { "name": "read_file", "args": { "path": "src/index.ts" } } },
      { "thoughtSignature": "<opaque>" }
    ] },
    { "role": "user", "parts": [
      { "functionResponse": { "name": "read_file",
        "response": { "content": "export const x = 1;" } } }
    ] }
  ]
}
```
**规则**：
- functionResponse.name 必须与 functionCall.name 一致。
- 所有函数结果在同一条 user 消息里返回；response 是对象。
- thoughtSignature 原样带回；不要丢弃、改写或重排。