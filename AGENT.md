# AGENT.md

用中文交流。

## 约束

- **动手前先读 `README.md`** — 本插件三部件（内核 / 网关 / UI）的协作方式、fork 资产溯源与维护契约（`.fork-deps/` 打包、逐字复制件、语义镜像文件）都在 README 里；fork 来源资产不要凭直觉改
- **写 Claude Agent SDK 相关代码前先读 `node_modules/@anthropic-ai/claude-agent-sdk/` 的类型声明（`sdk.d.ts` / `agentSdkTypes.d.ts` / `sdk-tools.d.ts`）与 README** — 版本钉死 0.3.220，可能有训练数据未覆盖的变更
- **改 `src/host/kernel.ts` 的认领谓词必须同步 `tests/seamed-loop-claim.spec.ts`** — 测试里的 kernelRouter 谓词是生产谓词的有意重复（vendored loop 不可触碰，无法直接引用）
- **`tests/mock-adapter.ts` 是 fork 的逐字复制件** — 不要手改；fork 侧变更时整文件替换并更新头注释中的 commit 钉
- **代码变更后、进入审查阶段前，必须先执行检查** — `pnpm run typecheck`（或直接 `pnpm test` = typecheck + vitest run），修复所有错误再继续
- **构建边界不许松动** — 宿主端 `@deepseek-ai/*` 与 Claude Agent SDK 保持 external（运行时从安装处解析），`dsh-agent-loop` / `dsh-turn-driver` 经 noExternal 内联；客户端只依赖宿主浏览器模块表提供的平台模块（见 `tsup.config.ts` 的 `PLATFORM_EXTERNALS`），其余依赖一律打包进 `lib/client.js`

## 目录

```text
dsh-claude-code-agent/  # 单包 Cordis 插件（pnpm workspace 根 = 自身）
├── src/
│   ├── host/     # 宿主端 — 插件入口、内核认领（kernel.ts）、SDK 回合驱动（driver.ts）、
│   │             # /api/v1/messages 网关（gateway.ts + bridge.ts + fence.ts）、
│   │             # 协议转换（convert/）、默认内核与内核切换 API（default-kernel.ts、kernel-api.ts）
│   ├── client/   # 浏览器端 — composer 内核座位（KernelSelect / KernelRow）、
│   │             # Agent 运行卡片（AgentRunCard）、设置与快照存储、文案与样式
│   └── shared/   # 双端共享类型与事件名（KernelId、events）
├── tests/        # vitest 规格（.spec.ts 走 node；.spec.tsx 逐文件 @vitest-environment jsdom）
├── scripts/      # pack-fork-deps / register / publish-fork-deps（PowerShell）
├── lib/          # tsup 产物：lib/index.js（宿主 ESM）+ lib/client.js（浏览器 CJS，loader 交接包裹）
└── .fork-deps/   # vendored seam tgz（已入库：file: 相对路径引用，全机器 pnpm install 可解析）
```

构建边界：`src/host` 与 `src/client` 互不引用，各自独立入口；两端只经 `src/shared` 共享类型。

## 命令

| 命令 | 说明 |
|------|------|
| `pnpm run build` | tsup 双入口构建：`lib/index.js`（宿主 ESM）+ `lib/client.js`（浏览器 CJS） |
| `pnpm run watch` | tsup 监听重建 |
| `pnpm run typecheck` | TypeScript 类型检查（tsc --noEmit） |
| `pnpm test` | typecheck + vitest run |
| `pnpm run pack:fork-deps` | 从 deepseek-harness fork checkout（默认相对解析 `..\deepseek-harness`，或 `$env:DSH_FORK` / `-Fork` 覆盖）重新打包 `.fork-deps/` 三个 tgz |
| `pnpm run register` | 把本地构建注册进 web-cca profile（`dsh plugin --profile web-cca add .`） |

开发回路：`pnpm run build`（或 `watch`）→ `pnpm run register` → `dsh web` 验证。`.fork-deps/` 的三个 tgz 已 vendored 入库：clone 后直接 `pnpm install`；`pack:fork-deps` 仅在升级 seam 基线后使用，产出的新 tgz 需随源码一并提交。

## 注释

| 规则 | 说明 |
|------|------|
| 风格 | TS/TSX 用 JSDoc；中文，简洁，先说"做什么"再说"怎么做" |
| 文件头 | 简要说明文件职责 + 注意事项 |
| 嵌套 > 2 层 | 必须注释业务含义 |
| 功能点 | 方法、条件分支、事件处理、数据转换等独立功能单元都需说明其业务目的和关键逻辑 |
| 重要方法 | 必须注释算法思路或业务逻辑 |
| 特殊处理 | 环境判断、响应处理等需注释原因 |
| 密度 | 同文件内保持一致 |

## 日志

| 级别 | 场景 |
|------|------|
| ERROR | 业务异常、外部调用失败 — 必须打印堆栈和业务上下文 |
| WARN | 降级、重试、超时、配置缺失但可继续 |
| INFO | 请求入口、关键状态变更、外部调用耗时 >500ms |
| DEBUG | 分支走向、中间变量、循环关键节点（生产默认关闭） |

**必须打日志的点位**：请求入口（INFO + 标识）、外部调用（DEBUG 参数 + INFO 耗时）、异常捕获（ERROR + 堆栈 + 上下文）、关键分支（DEBUG + 依据）

## 技术栈

- **插件宿主** — Cordis（`@deepseek-ai/cordis`）插件，挂载进 DeepSeek Harness；宿主 Node ≥ 22.19
- **内核驱动** — `@anthropic-ai/claude-agent-sdk`（0.3.220，版本钉死）；SDK 子进程指向仅回环网关，真实凭据由网关在服务端解析，绝不进入子进程环境
- **协议转换** — pi-ai（`@earendil-works/pi-ai`）：Anthropic Messages ↔ openai-completions / openai-responses 等线协议双向转换
- **UI** — React 18 + 宿主平台模块（`dsh-client-ui-primitives`、`dsh-client-ui-slots` 等），无自有 UI 框架
- **测试** — vitest + @testing-library/react（jsdom）
- **构建** — tsup：host 打 ESM、client 打 CJS 并包裹 `window.__ModuleLoader__.load` 工厂
- **包管理** — pnpm（workspace 根即本包自身；脚本一律经 pnpm 调用，不用 npm）
