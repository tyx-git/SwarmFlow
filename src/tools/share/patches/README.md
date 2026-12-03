# apply_patch 引擎

Codex 风格文件补丁的纯引擎：解析补丁文本、容错定位、逐行保留 EOL、顺序应用。
逻辑移植自 [OpenAI Codex](https://github.com/openai/codex) 的 `codex-rs/apply-patch`
（Apache-2.0，归属见 `NOTICE`），只做 TypeScript 化与无关逻辑清理；文件读写由
`src/tools/apply_patch.ts` 注入。

## 管线

```
补丁文本
  └─ parse/parser.ts     解析成 Hunk[]（Add / Delete / Update+Move）
       └─ apply/update.ts    context 对齐 → 新文件内容（apply/seek.ts 四段容错匹配）
            └─ apply/source-file.ts  按行保留 CRLF/CR 的原文重写
                 └─ apply/apply.ts   顺序落盘，返回已提交变更
```

## 文件职责

| 文件 | 职责 |
|---|---|
| `parse/markers.ts` | `*** Begin Patch` / `*** End Patch` / `*** End of File` 标记，行尾归一与切行 |
| `parse/types.ts` | `Hunk`/`UpdateFileChunk` 类型、`ParseError` 与错误格式化 |
| `parse/parser.ts` | 补丁状态机：hunk 头、`@@` 锚点、Move、context/`+`/`-` 行 |
| `apply/seek.ts` | 精确 → trimEnd → trim → Unicode 标点归一四段回退 |
| `apply/source-file.ts` | 逐行 EOL 模型与替换应用 |
| `apply/update.ts` | context 对齐、`computeReplacements`、生成新内容 |
| `apply/apply.ts` | `PatchIo` 注入、顺序应用、A/M/D 汇总、失败携带已提交变更 |

## 关键语义

- 解析失败：不写任何文件（与 Codex 一致）。
- 应用顺序：按 hunk 依次写入；跨文件不原子，后面的失败保留前面已提交的修改。
- Move：先写目标再删源；删源失败时目标保留，按 `A dest` 报告。
- EOL：已有行保留原行尾；新插入行使用文件首个行尾；缺失行尾补 preferred。
- 路径：引擎只认已解析的路径，相对路径解析与去重由工具层负责。
