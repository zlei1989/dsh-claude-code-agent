# dsh-claude-code-agent

**一个 [DeepSeek Harness](https://www.deepseek.com/harness/) 插件，为会话添加 Claude Code 内核：会话的每个回合都可以经由官方 Claude Agent SDK 驱动，真实凭据由服务端的 Anthropic-messages 代理网关持有。**

一个包 = 一个插件，三个协作部件：

- **Claude Code 内核** —— 当会话内核为 `claude-code` 时认领 `agent/turn-driver` seam，通过 Claude Agent SDK 驱动整个回合主体，并把 SDK 消息流投影为原生 DSH 会话事件（步骤、工具卡片、todo、thinking 流、subagent 执行）。
- **消息网关** —— 挂载在 harness web 服务器上的仅限回环的 `/api/v1/messages` 代理。SDK 子进程以它为 `ANTHROPIC_BASE_URL`；网关在服务端解析所选路由的连接事实与凭据，真实密钥永远不会进入子进程环境。
- **内核选择 UI** —— composer 内核座位（`conversation.input.right`）用于切换会话级内核，另有 General 设置行管理新会话的默认内核。内核选择与模型选择相互独立，互不影响。

## 环境要求

支持上游 harness `>= 0.1.0-rc.8` 与 `deepseek-harness` fork（rc.8 基线）；宿主必须运行 Node ≥ 22.19。turn-driver seam、`agentDefaultKernel` 服务与内核端点均由插件自带——不再依赖 fork 的 in-tree 内核设施。

## 安装 / 更新

```sh
dsh plugin --profile web add dsh-claude-code-agent
```

或从本地 checkout 安装：

```sh
dsh plugin --profile web add D:\path\to\dsh-claude-code-agent
```

然后用 `dsh web` 启动 web UI。无需构建步骤，无需重启。

## 使用

- **Composer 内核座位** —— 在空白会话中，点击模型选择器旁边的内核 chip，在 **DeepSeek**（原生 loop）与 **Claude Code**（SDK 驱动）之间切换。一旦会话产生对话历史，内核即锁定：历史是在当前内核下产生的，内核切换端点会以 `kernel-switch-unavailable` 拒绝切换。
- **General 设置 → 内核 / Kernel** —— 选择此后新建会话的默认内核。
- **Subagent 执行接入** —— Claude Code 的 Agent 工具调用渲染为专属卡片：实时进度（token / 工具调用数 / 耗时）、可展开的子 agent 叙述流与终态报告；子 agent 的内部工具调用嵌套为卡片下方的执行树（与原生 `run_code` 子调用共用同一 `code-dispatch` 渲染路径），Agent 套 Agent 的递归委派同样成树。

Claude Code 内核提供的能力取决于网关：所选模型必须能在你的 `llm-pi-ai` provider 设置中解析到一条路由——`anthropic-messages` 路由原样透传，其余协议经 pi-ai 自动转换（见下节）。SDK 子进程继承你的工作区作为 `cwd`、继承会话的沙箱模式作为其权限模式，并剥离环境中的 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`——真实凭据由网关持有。

### 协议转换

网关收到的始终是 Anthropic Messages 协议。路由的线协议为 `anthropic-messages` 时
请求原样透传；其余协议（`openai-completions`、`openai-responses` 等 pi-ai 支持的
全部协议）经 pi-ai 运行时自动双向转换：请求体转为 pi 统一上下文，上游事件流转回
Anthropic SSE。转换中的能力降级（cache_control 丢弃、thinking 无签名、tool_choice
仅 openai-completions 映射等）会在宿主日志中按请求聚合告警一次。

## 配置

组合条目（`cordis.yml`）接受：

| 键 | 默认值 | 作用 |
|---|---|---|
| `mode` | `'auto'` | `'off'` 完全禁用内核认领（始终运行原生 loop）。 |
| `gatewayBaseURL` | `http://127.0.0.1:<webServer.port>/api` | SDK 子进程发送 Anthropic-messages 流量的目标地址。 |
| `gatewayPath` | `/api/v1/messages` | 网关在 harness web 服务器上的路由前缀。 |
| `maxRequestBodyBytes` | `8388608` | 缓冲 JSON 请求体的上限；超限返回 413。 |
| `defaultKernel` | `'deepseek'` | 新会话的默认内核（组合条目缺省值；settings 的 `agent-default-kernel` 命名空间实时覆盖）。 |
| `agentLoop` | `{ agents: [] }` | 透传给内联 agent-loop 的配置；替代 stock `agent-loop` 组合行——如果你曾 patch 过该行，请把配置移到本键。 |

**组合说明：** 插件的 bundle patch 会禁用 stock `agent-loop` 行与 fork 的 `agent-default-kernel` 行（factory 槽位独占 / 同名服务排他）；seam 版本由插件内联提供，两种宿主行为一致。

## 开发

```sh
pnpm install          # 三个 seam tgz 已 vendored 入库（.fork-deps/），clone 后直接安装
pnpm run build        # tsup: lib/index.js（宿主，ESM）+ lib/client.js（浏览器交付）
pnpm test             # typecheck + vitest
pnpm run register     # 把本地构建安装进 web-cca profile
```

仅 fork 才有的 harness seam 包——`dsh-turn-driver`、`dsh-agent-loop` 与 `dsh-llm-pi-ai`（fallback）——来自 `.fork-deps/` 的 tarball（`file:` 相对路径引用，tgz 已入库，任何机器 clone 后 `pnpm install` 即可解析）；其余依赖全部从 npm 解析。溯源细节与更新路径见下文「Fork 溯源与更新」。

## Fork 溯源与更新

本插件有三类 fork 来源资产，更新路径各不相同：

**1. Vendored tgz**（`.fork-deps/`，**已入库**：`file:` 相对路径 + tgz 提交进 git，任何机器 clone 后直接 `pnpm install`；`pack:fork-deps` 仅在升级 seam 基线时重新生成）：

| 包 | 版本 | fork 源路径 | 用途 |
|---|---|---|---|
| `@deepseek-ai/dsh-turn-driver` | `0.1.1-rc.2` | `packages/core/turn-driver` | turn-driver seam 的事件常量与类型；构建时经 tsup `noExternal` 内联进 `lib/index.js`。 |
| `@deepseek-ai/dsh-agent-loop` | `0.1.1-rc.2` | `packages/core/agent-loop` | seam 版 agent loop；构建时内联进 `lib/index.js`，运行时替代被禁用的 stock 行。 |
| `@deepseek-ai/dsh-llm-pi-ai` | `0.1.1-rc.2` | `packages/llm/llm-pi-ai` | fallback：npm 构建无 `./config` 导出（见「已知限制」）；保持 external，运行时按 devDep 解析，不内联。 |

更新路径（维护契约的展开）：fork merge 上游 → 在 fork 内构建这三个包 → `pnpm run pack:fork-deps`（fork checkout 默认相对解析为本仓库同级的 `..\deepseek-harness`，可用 `$env:DSH_FORK` 或 `-Fork` 覆盖） → `pnpm install` 刷新 → `pnpm test` + 双宿主 E2E，并把新的 tgz 随源码一起提交。两个坑：**agent-loop 改过 `src/` 必须先重建其 `lib/` 再打包**，否则打到过期产物；版本号变化时同步 `package.json` 里的 `file:.fork-deps/...` 引用。

**2. 逐字复制的文件**（机械同步）：

- `tests/mock-adapter.ts` —— 逐字复制自 fork 的 `packages/core/agent-loop/tests/mock-adapter.ts`，头注释钉着来源 commit。fork 侧该文件变更时整文件重新复制，并更新头注释的 commit 钉。

**3. 语义镜像的自写文件**（无机械同步，fork 侧对应实现行为变化时手工对齐）：

- `src/host/default-kernel.ts` —— 镜像 fork `agent-default-kernel` 的 settings 持久化与 `kernel/select` 解析语义。
- `src/host/kernel-api.ts` —— 内核锁定判定镜像 fork apiproxy 的语义（日志含任一 user/message 或 turn/start 即锁定）。
- `src/client/styles.ts` —— 改编自 fork 的 KernelSelect / KernelRow 样式（类名已改）。

另有一处**测试镜像**：`tests/seamed-loop-claim.spec.ts` 的 kernelRouter 谓词是 `src/host/kernel.ts` 生产谓词的有意重复（vendored loop 不可触碰，无法直接引用）；改 `kernel.ts` 的认领谓词时必须同步改该测试。

## 维护契约

每个上游 rc 版本发布时：fork merge 上游 → 构建 fork → `pnpm run pack:fork-deps` → 对齐本插件的 devDeps/peerDeps → `pnpm test` + 双宿主 E2E 清单。

## 已知限制

npm 发布的 rc.8 `dsh-llm-pi-ai` 既不发布 `src/`，也不提供网关所导入的 `./config` 导出，因此插件的 devDep 固定在 vendored fork tarball 上（由 `pack:fork-deps` 提供）。npm 安装的 plain-node 上游宿主暂不受支持；待 npm rc 发布 `./config` 导出后，该 fallback 条目将被移除。

## 许可证

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
