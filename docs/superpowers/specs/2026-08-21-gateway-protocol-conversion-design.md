# 网关协议自动转换设计（anthropic-messages ↔ 任意 pi 上游）

日期：2026-08-21
状态：已与需求方逐段评审通过，待实现

## 背景

Claude Code 内核的 SDK 子进程把 `POST /api/v1/messages` 打到本插件的网关
（`src/host/gateway.ts`），网关目前是一条哑管道：解析 `x-dsh-provider` 头与请求体
中的 `model`，经 `resolveProfiles`（`@deepseek-ai/dsh-llm-pi-ai/config`）反查连接事实，
校验 `api === 'anthropic-messages'`，然后原样透传字节流。非 anthropic-messages 的
路由（openai-completions、openai-responses、google 等）当前一律 404。

目标：非 anthropic-messages 路由不再 404，而是经协议适配把请求转给上游、把上游
响应转回 Anthropic SSE，使 claude-code 内核可以跑在任何 pi-ai 支持的 provider 上。

## 已确认的决策

| 问题 | 决策 |
|---|---|
| 协议覆盖范围 | **全部放行**：非 anthropic-messages 一律走转换，不写白名单 |
| 代码归属 | **本插件**：两个转换器放 `src/host/convert/`；新增对 `@earendil-works/pi-ai` 的直接依赖（`^0.82.1`，与 fork 的 dsh-llm-pi-ai 对齐） |
| 降级可观测性 | **日志告警**：转换时聚合降级项，经 ctx logger 每次请求打一条警告 |
| 非流式请求 | **两种都支持**：`stream: false` 时缓冲组装成单个 Anthropic Message JSON |

## 总体方案（方案 A：pi 运行时适配）

网关适配分支不转发 HTTP，而是：

```
Anthropic 请求 JSON ──request.ts──> pi Context + StreamOptions
                                    ──> pi provider 流式调用（统一事件流）
Anthropic SSE / Message JSON <──respond.ts── pi AssistantMessageEvent 流
```

写一个适配层，所有 pi-ai 支持的协议一次性可达；重试、超时、compat 方言
（如 `thinkingFormat: deepseek`）全部由 pi-ai 处理。

被否决的方案：纯 HTTP 层手写双向转换（每种协议一套流式翻译器，工作量 2–3 倍且
持续膨胀，与「全部放行」冲突）；转换器上游化到主仓 dsh-llm-pi-ai（留作后续演进）。

## 模块划分

| 文件 | 职责 | 改动量 |
|---|---|---|
| `src/host/gateway.ts` | 唯一入口。anthropic-messages 路由保持现有透传；其余进入适配分支 | 改 ~100 行 |
| `src/host/convert/request.ts`（新） | Anthropic Messages 请求 JSON → pi `{ context, options }` + 降级清单 | ~300 行 |
| `src/host/convert/respond.ts`（新） | pi 事件流 → Anthropic SSE `ReadableStream`；非流式缓冲组装 | ~250 行 |
| `src/host/bridge.ts` | 每个请求建 `AbortController`，`res.on('close')` 触发 abort，signal 挂到 WHATWG Request 上 | ~10 行 |
| driver、client、其余 | — | 不动 |

### 数据流（适配分支）

1. provider 头 + body 解析、settings 解析、`resolveProfiles` 反查 —— 沿用现有逻辑；
   但连接解析要**保留解析出的 pi `Model` 对象本体**（现有 `resolveConnection` 只取
   `baseURL/api`，适配分支需要 Model 携带的 compat、reasoning 能力、modalities 等元数据）。
2. `resolveApiKey` 解析凭据 —— 沿用现有逻辑，凭据不进子进程的安全模型不变。
3. `request.ts` 转换请求，降级项经 ctx logger 打一条警告。
4. 调 pi 流式接口拿统一事件流。两条候选调用路径（实现时定夺，都很小）：
   - 首选 `profile.piProvider.streamSimple(model, context, options)`（pi provider
     自带 `ProviderStreams`，dsh-llm-pi-ai 的 adapter 即如此调用）；
   - 备选：本插件维护 api → `*Api` 小表，从 `@earendil-works/pi-ai/api/*.lazy`
     导入（照搬 dsh-llm-pi-ai `provider.ts` 的 8 行表）。
5. `respond.ts` 把事件流序列化为 Anthropic SSE，作为 `Response` 流式返回；
   bridge 逐块流回的现有逻辑天然兼容。`body.stream === false` 时改为缓冲组装，
   返回单个 Anthropic Message JSON。

## 请求转换（request.ts）

导出 `toPiRequest(body, model): { context, options, degrade }`。

### Context 组装

| Anthropic 字段 | pi 目标 | 说明 |
|---|---|---|
| `system`（string 或 block 数组） | `context.systemPrompt` | block 数组拼接 text；`cache_control` 断点丢弃（记降级） |
| content `text` | `TextContent` | 直转 |
| content `image`（base64/url） | `ImageContent` | 目标 Model modalities 不含 image 时丢弃并记降级 |
| content `tool_use` | 历史 assistant 消息的 `ToolCall` | arguments 对象直转 |
| content `tool_result` | pi tool-result 消息 | content 块展开为 text/image；`is_error` 映射 |
| content `thinking`（历史块） | pi thinking 内容 | 仅保留带 `signature` 的；无签名的（来自 openai 上游的上轮回复）**丢弃**（不转文本），记降级 |
| `tools[]` | `context.tools` | `input_schema` 为 JSON Schema，与 typebox 兼容，直转 |
| `tool_choice` | per-api options | 仅 openai-completions 系映射；其余协议丢弃，记降级 |
| `metadata`、`cache_control`、betas 头 | — | 丢弃，记降级 |

### StreamOptions 组装

| Anthropic 字段 | pi 目标 |
|---|---|
| `max_tokens` | `options.maxTokens`（缺省 4096） |
| `temperature` / `top_p` / `stop_sequences` | 同名 options（top_p 经 per-api options） |
| `thinking: {type:'enabled', budget_tokens}` | pi reasoning effort（按 catalog `reasoningEfforts` 表换算；无表则丢弃记降级） |
| — | `options.apiKey`（已解析凭据）、`options.signal`（客户端断开联动）、`options.cacheRetention: 'short'` |

### 降级清单

每项 `{ field, reason }`；网关聚合后经 ctx logger 每次请求打一条警告
（含 `provider/model` 与字段列表），不逐条刷屏。

### 校验失败

body 缺 `messages`、不认识的块类型等：返回 400 + 说明文字，与现有 400 风格一致。

## 响应序列化（respond.ts）

pi `contentIndex` 与 Anthropic 块索引 1:1（同主仓 `toStreamChunks` 的成熟模式）。

| pi 事件 | Anthropic SSE |
|---|---|
| 首个事件前 | `message_start`（id `msg_<uuid>`、model 回显、content:[]、usage 占位） |
| `text_start/delta/end` | `content_block_start`(text) / `content_block_delta`(`text_delta`) / `content_block_stop` |
| `thinking_*` | 同上，`thinking` 块 + `thinking_delta`；不发 `signature_delta`（无签名可发，已记降级） |
| `toolcall_start` | `content_block_start`（`tool_use`，带 id/name，input:{}） |
| `toolcall_delta` | `content_block_delta`（`input_json_delta`；pi 的 delta 是 raw JSON 串，直转） |
| `toolcall_end` | `content_block_stop` |
| `done` | `message_delta`（stop_reason + 最终 usage 含 cache 字段）→ `message_stop` |
| `error` | Anthropic `error` SSE 事件（`api_error` + message）→ 关闭流并记日志 |

stop_reason 映射：`stop→end_turn`、`toolUse→tool_use`、`length→max_tokens`、
`aborted`→按错误处理。

非流式：订阅同一事件流至 `done`，pi 直接给完整 `AssistantMessage`，组装成单个
Anthropic Message JSON（content 块已是终态，无需流式拼接）。

## 错误语义

- 流开始前失败（pi setup 抛错、协议模块加载失败）→ HTTP 502 + message；
  参数校验 400、凭据 401 沿用现有风格。
- 流中失败 → `error` SSE 事件，保证 SDK 看到的总是合法 Anthropic 流。
- 客户端断开 → bridge 的 `AbortController` 中断 pi 流；透传分支的 `fetch` 顺带
  挂上同一 signal（对现有行为的小改进）。

## 测试策略

vitest，沿用现有 spec 风格：

1. `tests/convert-request.spec.ts`：请求映射表逐行断言 + 每条降级各一例。
2. `tests/convert-respond.spec.ts`：脚本化 pi 事件序列 → 断言 SSE 帧逐字节相等
  （参照 `tests/gateway.spec.ts` 的 SSE 断言与主仓 `subagent-claude-code/tests/
   messages-fixture.ts` 的帧形状）；覆盖 error 事件、stop_reason 全映射、非流式组装。
3. `tests/gateway.spec.ts`：anthropic 路由仍透传、openai 路由走进适配（mock pi
   流）、凭据与 abort 接线。
4. 实测验证：起真实 claude-code 会话打 deepseek（openai-completions）路由跑一轮
   工具调用——SDK 对 SSE 时序挑剔，纸面测试替代不了。

## 依赖变化

`dependencies` 新增 `@earendil-works/pi-ai: ^0.82.1`（本就在依赖图中，不增体积）；
`@deepseek-ai/dsh-llm-pi-ai` 的 `./config` 导入保持现状。

## 风险与已知限制

- thinking 无签名：Claude Code 基本容忍（claude-code-router 类网关的通行做法），
  但 interleaved-thinking 等高级特性退化。
- prompt caching：`cache_control` 丢弃或映射为 `cacheRetention`，cache 记账归零。
- `tool_choice` 仅 openai-completions 系生效；Claude Code 用到 tool_choice 的场景少。
- SSE 时序以真实 SDK 实测为最终关卡。
- 演进方向：转换器若对其它子系统有用，可上游化到主仓 `dsh-llm-pi-ai`。
