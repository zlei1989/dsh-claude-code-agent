/**
 * Anthropic 兼容的 `/api/v1/messages` 代理网关。
 *
 * Claude Code 内核的 SDK 子进程以该端点而非真实 provider 为目标，因此
 * provider 的 API 密钥永远不会进入子进程环境。网关通过读取合并后的
 * `llm-pi-ai` settings 段并对其配置的 providers 运行 `resolveProfiles`
 * 来解析所选路由的连接事实，再经 credentials seam 解析凭据。
 * anthropic-messages 路由把请求原样透传到 provider 自身的 Anthropic
 * 端点并将 SSE 流式回传；其余协议经 pi-ai 运行时做请求/响应双向转换
 * （见 convert/request、convert/respond）。
 *
 * provider 路由经 `x-dsh-provider` 请求头到达，由 agent-loop 内核驱动器
 * 通过 SDK 的 `ANTHROPIC_CUSTOM_HEADERS` 机制注入。模型位于请求体
 * （Anthropic Messages API）中；网关读取一次以解析路由的连接事实，之后
 * 原样透传请求体。
 *
 * @module dsh-claude-code-agent/gateway
 */

import type { Context, Logger } from '@deepseek-ai/cordis'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
// 必须使用 `./config` 子路径而非 `/src/config.ts` 深导入：npm 上的 rc.8 版
// `@deepseek-ai/dsh-llm-pi-ai` 不发布 `src/` 且无 `./config` 导出，本插件因此
// 通过 fork tgz 提供该包，其 `./config` → `lib/config.js` 是双宿主通用的稳定
// 导入面；深导入需上游发布 `src/` 后才可用（维护契约项）。
import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/config'
import type { PiAiProviderProfile, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { AssistantMessageEvent, Api, Context as PiContext, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { ConversionError, toPiRequest } from './convert/request'
import { UpstreamError, collectMessage, toAnthropicMessage, toAnthropicSse } from './convert/respond'

/** 标识网关应为之转发的 provider 路由的请求头。 */
const PROVIDER_HEADER = 'x-dsh-provider'
/** claude-code 内核要求上游路由使用的线协议。 */
const ANTHROPIC_MESSAGES_API = 'anthropic-messages'

/**
 * 从 llm-pi-ai 已解析的 profiles 反查一条路由的连接事实。catalog route 的
 * baseURL 由 `resolveProfiles` 从 pi-ai 内置 catalog 继承而来，凭据始终是引用
 * （环境变量名），绝非密钥本身。
 */
function resolveConnection(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  provider: string,
  model: string,
): { baseURL: string; apiKeyEnv?: string; api: string; profile: ResolvedPiAiProviderProfile; model: Model<Api> } | undefined {
  const profile = profiles.get(provider)
  if (profile === undefined) return undefined
  const resolved = profile.piProvider.getModels().find(entry => entry.id === model)
  if (resolved === undefined) return undefined
  const baseURL = resolved.baseUrl
  if (!baseURL) return undefined
  return {
    baseURL,
    ...profile.apiKeyEnv === undefined ? {} : { apiKeyEnv: String(profile.apiKeyEnv) },
    api: resolved.api,
    profile,
    model: resolved,
  }
}

/**
 * 经 credentials seam 解析 provider 的 API 密钥，回退到进程环境变量。
 * `undefined` 时延交给调用方自身的 auth 头——但一条命名了凭据引用却无法
 * 解析的路由必须响亮地失败，而非无凭据转发。
 * @param ctx - 带有可选 credentials 服务的宿主上下文。
 * @param apiKeyEnv - 路由的凭据引用，或 undefined。
 * @returns 解析到的密钥，或无法解析时为 undefined。
 */
async function resolveApiKey(ctx: Context, apiKeyEnv: string | undefined): Promise<string | undefined> {
  if (apiKeyEnv === undefined || apiKeyEnv.length === 0) return undefined
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(credentialRef(apiKeyEnv))
    if (hit !== undefined && hit.value.length > 0) return hit.value
  }
  const ambient = process.env[apiKeyEnv]
  if (ambient !== undefined && ambient.length > 0) return ambient
  return undefined
}

/** 拼接基地址与 Anthropic 的 `v1/messages` 后缀，不重复尾部 `/v1`。 */
function upstreamMessagesUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, '')
  return /\/v1$/.test(base) ? `${base}/messages` : `${base}/v1/messages`
}

/** 网关可调用的 pi 流式面；生产默认走 profile.piProvider.streamSimple，测试注入替身。 */
export type GatewayStream = (
  profile: ResolvedPiAiProviderProfile,
  model: Model<Api>,
  context: PiContext,
  options: SimpleStreamOptions,
) => AsyncIterable<AssistantMessageEvent>

/** 网关的可注入依赖：仅测试使用；缺省全部走生产路径。 */
export interface GatewayDeps {
  stream?: GatewayStream
  warn?: (message: string) => void
}

/**
 * 构建处理 `POST /api/v1/messages` 的 fetch 处理器：解析路由、替换真实
 * 凭据。anthropic-messages 路由以流式请求体与流式响应透传；其余协议经
 * pi-ai 运行时做请求/响应双向转换（见 convert/request、convert/respond）。
 * @param ctx - 携带 `settings` 与可选 `credentials` 的宿主上下文。
 * @param deps - 测试注入面；缺省走 piProvider.streamSimple 与 ctx.logger。
 * @returns 绑定到该上下文的 WHATWG fetch 处理器。
 */
export function createMessagesGateway(ctx: Context, deps?: GatewayDeps): (request: Request) => Promise<Response> {
  const stream: GatewayStream = deps?.stream ?? ((profile, model, context, options) => profile.piProvider.streamSimple(model, context, options))
  const logger = ctx.logger('gateway')
  const warn = deps?.warn ?? ((message: string) => { logger.warn(message) })
  return async (request) => {
    if (request.method !== 'POST') {
      logger.debug('rejected %s request; only POST is served', request.method)
      return new Response('method not allowed', { status: 405 })
    }
    const provider = request.headers.get(PROVIDER_HEADER)
    if (provider === null || provider.length === 0) {
      logger.debug('rejected request without %s header', PROVIDER_HEADER)
      return new Response(`missing ${PROVIDER_HEADER} header`, { status: 400 })
    }
    // 从 settings 读取 llm-pi-ai 的合并配置（composition entry + settings 覆盖），
    // 用 `resolveProfiles` 解析出各 provider 路由的连接事实。catalog route 的
    // baseURL 继承自 pi-ai 内置 catalog，凭据引用经 credentials seam 在 DSH 侧解析。
    const settings = ctx.get('settings')
    const raw = settings?.get(settingsNamespace('llm-pi-ai')) as
      { providers?: Record<string, PiAiProviderProfile> } | undefined
    const profiles = raw === undefined ? undefined : resolveProfiles(raw.providers)
    // 模型位于请求体（Anthropic Messages API）中；读取一次以解析路由，
    // 再为上游重建请求体——Anthropic Messages 是单次 JSON POST，不是流式请求体。
    let body: unknown
    try {
      body = await request.json()
    } catch {
      logger.debug('rejected malformed JSON body')
      return new Response('invalid JSON body', { status: 400 })
    }
    const model = (body as { model?: unknown } | null)?.model
    if (typeof model !== 'string' || model.length === 0) {
      logger.debug('rejected body without a model field')
      return new Response('missing model in request body', { status: 400 })
    }
    // 请求入口：provider 与 model 唯一标识这条路由（stream 分支由请求体决定）。
    logger.info('serving request: provider=%s model=%s stream=%s', provider, model, String((body as { stream?: boolean }).stream !== false))
    const connection = profiles === undefined ? undefined : resolveConnection(profiles, provider, model)
    if (connection === undefined) {
      // 配置缺失：所选 provider/model 解析不出路由，无法转发。
      logger.warn('no connection facts for provider=%s model=%s; the claude-code kernel needs a resolvable llm-pi-ai route', provider, model)
      return new Response(
        `no connection facts for provider "${provider}" model "${model}"; the claude-code kernel needs an anthropic-messages route`,
        { status: 404 },
      )
    }
    const apiKey = await resolveApiKey(ctx, connection.apiKeyEnv)
    if (connection.apiKeyEnv !== undefined && apiKey === undefined) {
      // 配置缺失：路由命名了凭据引用但解析不到值——响亮失败而非无凭据转发。
      logger.warn('no API key for provider=%s (ref=%s); store it through the credentials service or export it in the launching environment', provider, connection.apiKeyEnv)
      return new Response(
        `no API key for provider "${provider}"; store ${connection.apiKeyEnv} through the credentials service or export it in the launching environment`,
        { status: 401 },
      )
    }
    if (connection.api !== ANTHROPIC_MESSAGES_API) {
      // 关键分支：非 anthropic 线协议，走 pi-ai 双向转换而非透传。
      logger.debug('route api=%s; converting through pi-ai', connection.api)
      return convertUpstream(request, body, connection, apiKey, model, stream, warn, logger)
    }
    // 关键分支：anthropic-messages 路由，请求原样透传到 provider 自身端点。
    logger.debug('route api=%s; forwarding untouched', connection.api)
    // 为上游 provider 重建请求：保留调用方的头（Anthropic 请求元数据、
    // betas），丢弃 harness 路由头，并替换凭据使真实密钥不进入 SDK 子进程。
    // 未命名凭据引用的路由保留调用方自身的 auth 头。
    const headers = new Headers(request.headers)
    headers.delete(PROVIDER_HEADER)
    if (apiKey !== undefined) {
      headers.set('authorization', `Bearer ${apiKey}`)
    }
    headers.set('user-agent', attributionHeaders()['user-agent'] ?? 'deepseek-harness')
    const upstream = new Request(upstreamMessagesUrl(connection.baseURL), {
      method: request.method,
      headers,
      body: JSON.stringify(body),
    })
    // 外部调用：透传分支的上游 fetch；耗时按响应头到达计（响应体随后流回）。
    const startedAt = Date.now()
    const upstreamResponse = await fetch(upstream, { signal: request.signal })
    logger.info('upstream %s responded %s in %dms', upstream.url, upstreamResponse.status, Date.now() - startedAt)
    // 响应体是 ReadableStream；webserver bridge 逐块流回，SSE 因此原样透传。
    // request.signal 在客户端断开时 abort（bridge 接线），顺带取消上游 fetch。
    return upstreamResponse
  }
}

/** 网关适配分支共享的连接事实。 */
type ConvertConnection = NonNullable<ReturnType<typeof resolveConnection>>

/**
 * 透传包装 pi 事件流并记录终态耗时：流到达终态、异常或被取消时打一条
 * INFO（外部调用耗时点位）；流中异常额外打 ERROR（堆栈 + 上下文）后原样
 * 上抛，交由 toAnthropicSse 收敛为 error 帧——事件内容逐条透传不变。
 */
function withStreamTiming(
  events: AsyncIterable<AssistantMessageEvent>,
  logger: Logger,
  provider: string,
  model: string,
): AsyncIterable<AssistantMessageEvent> {
  const startedAt = Date.now()
  return (async function* (): AsyncIterable<AssistantMessageEvent> {
    try {
      for await (const event of events) yield event
    } catch (error) {
      logger.error('%s/%s stream failed: %s', provider, model, error instanceof Error ? (error.stack ?? error.message) : String(error))
      throw error
    } finally {
      logger.info('%s/%s stream settled in %dms', provider, model, Date.now() - startedAt)
    }
  })()
}

/**
 * 非 anthropic-messages 路由的协议适配：请求体经 convert/request 转 pi 输入，
 * 事件流经 convert/respond 转 Anthropic SSE；stream:false 时缓冲组装成单个
 * Message JSON。转换失败 400，流式 setup 失败 502，流中失败收敛为 SSE error 帧。
 */
async function convertUpstream(
  request: Request,
  body: unknown,
  connection: ConvertConnection,
  apiKey: string | undefined,
  model: string,
  stream: GatewayStream,
  warn: (message: string) => void,
  logger: Logger,
): Promise<Response> {
  let piRequest
  try {
    piRequest = toPiRequest(body as Parameters<typeof toPiRequest>[0], connection.model)
  } catch (error) {
    if (error instanceof ConversionError) {
      // 请求体形状不被 pi 转换面支持：响亮拒绝并留痕。
      logger.warn('cannot convert request for %s: %s', connection.model.api, error.message)
      return new Response(`cannot convert request for ${connection.model.api}: ${error.message}`, { status: 400 })
    }
    throw error
  }
  // anthropic-beta 头对非 anthropic 上游不可用，并入降级字段清单；
  // 没有其它降级但带 betas 头时同样聚合为每请求一条警告
  const fields = piRequest.degrade.map(item => item.field)
  const betas = request.headers.get('anthropic-beta')
  if (betas !== null && betas.length > 0) fields.push('anthropic-beta')
  if (fields.length > 0) {
    warn(`protocol conversion for ${connection.model.provider}/${model} degraded: ${fields.join(', ')}`)
  }
  const options: SimpleStreamOptions = {
    ...piRequest.options,
    ...apiKey === undefined ? {} : { apiKey },
    signal: request.signal,
  }
  let events: AsyncIterable<AssistantMessageEvent>
  try {
    events = stream(connection.profile, connection.model, piRequest.context, options)
  } catch (error) {
    // 外部调用失败：pi 流在 setup 阶段即抛错（如该 api 无实现）。
    logger.error('upstream stream setup failed for %s/%s: %s', connection.model.provider, model, error instanceof Error ? (error.stack ?? error.message) : String(error))
    return new Response(`upstream stream setup failed: ${error instanceof Error ? error.message : String(error)}`, { status: 502 })
  }
  if ((body as { stream?: boolean }).stream === false) {
    // 非流式：迭代到终态组装单条 Message；外部调用耗时在此完整可得。
    const startedAt = Date.now()
    try {
      const message = await collectMessage(events)
      logger.info('%s/%s non-stream response assembled in %dms', connection.model.provider, model, Date.now() - startedAt)
      return Response.json(toAnthropicMessage(message, model))
    } catch (error) {
      if (error instanceof UpstreamError) {
        // 外部调用失败：上游在流中报告 error 或无终态结束。
        logger.error('%s/%s upstream failed: %s', connection.model.provider, model, error.message)
        return new Response(`upstream failed: ${error.message}`, { status: 502 })
      }
      throw error
    }
  }
  return new Response(toAnthropicSse(withStreamTiming(events, logger, connection.model.provider, model), model), {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}
