// node_modules/.pnpm/@deepseek-ai+dsh-agent-loop_77ef286797c154090fa1a0b0a21d4ce4/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js
import { Service } from "@deepseek-ai/cordis";
import { randomUUID } from "crypto";
import z from "@deepseek-ai/schemastery";
import { Inbox, agentEvents, assembleContextFor, emitAgentEvent } from "@deepseek-ai/dsh-agent";
import { BlockAssembler, LlmError, assertNever, createAssistantMessage, createToolResultMessage, createUserMessage, deepFreeze, errorChain, markAgentLoopRequest } from "@deepseek-ai/dsh-llm";
import { installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import { SessionId, SessionPreparation, canonicalHeader, headerEquals, isReplacementSurfaceEvent } from "@deepseek-ai/dsh-session";
import { createScope } from "@deepseek-ai/dsh-scope";
import { joinContextSections, renderContextSections, renderPrompt } from "@deepseek-ai/dsh-system-prompt";

// node_modules/.pnpm/@deepseek-ai+dsh-turn-drive_eaebca3e3dd26ff038d133d3b68e726c/node_modules/@deepseek-ai/dsh-turn-driver/lib/index.js
var TURN_DRIVER_EVENT = "agent/turn-driver";

// node_modules/.pnpm/@deepseek-ai+dsh-agent-loop_77ef286797c154090fa1a0b0a21d4ce4/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js
import { TOOL_ABORTED_BEFORE_DISPATCH, TOOL_RUNTIME_SCHEDULER } from "@deepseek-ai/dsh-tools";
var SOURCE = "@deepseek-ai/dsh-system-prompt";
var CLEARED = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
function isOwned(message) {
  return message.source.kind === "plugin" && message.source.plugin === SOURCE;
}
function textOf(message) {
  const [block] = message.content;
  return message.content.length === 1 && block?.type === "text" ? block.text : void 0;
}
var RuntimeContextProjection = class {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  retained;
  /**
  * Restore projection state once, then follow authoritative session events.
  * @param ctx - agent-scoped event context.
  * @param session - session receiving projected messages.
  */
  constructor(ctx, session) {
    const surface = new Set(session.surface.nodes);
    for (let index = session.events.length - 1; index >= 0; index -= 1) {
      const event = session.events[index];
      if (event?.type !== "user/message" || !isOwned(event.data)) continue;
      this.retained ??= null;
      if (surface.has(event.seq)) {
        this.retained = {
          seq: event.seq,
          text: textOf(event.data)
        };
        break;
      }
    }
    ctx.on("session/event", (subject, event) => {
      if (subject !== session) return;
      if (event.type === "user/message" && isOwned(event.data)) this.retained = {
        seq: event.seq,
        text: textOf(event.data)
      };
      else if (this.retained && isReplacementSurfaceEvent(event) && event.sourceEventSeqs?.includes(this.retained.seq) === true) this.retained = null;
    });
  }
  /**
  * Create an uncommitted snapshot only when the retained value differs.
  * @param current - fully rendered dynamic context.
  * @param sections - named contributions that formed the current snapshot.
  * @returns a candidate user message, or `undefined` when no update is needed.
  */
  project(current, sections) {
    if (this.retained === void 0 && current.length === 0) return;
    const snapshot = current.length === 0 ? CLEARED : current;
    if (this.retained?.text === snapshot) return;
    return createUserMessage({
      content: [{
        type: "text",
        text: snapshot
      }],
      source: sections.length === 0 ? {
        kind: "plugin",
        plugin: SOURCE
      } : {
        kind: "plugin",
        plugin: SOURCE,
        form: "snapshot",
        sections
      }
    });
  }
};
async function executeToolCalls(ctx, turn, step, toolCalls, signal, acceptContext) {
  const agent = ctx.agents.requireInitiator();
  const { session } = agent;
  const planned = toolCalls.map((block) => ({
    block,
    exec: {
      callId: block.id,
      name: block.name,
      arguments: parseArguments(block.arguments),
      agent,
      signal
    }
  }));
  let next = 0;
  let concluded = false;
  while (next < planned.length) {
    const first = planned[next];
    const mode = ctx.tools.executionMode(first.exec).kind;
    const outcome = await runGroup(ctx, turn, step, mode === "parallel" ? planned.slice(next) : [first], mode, signal, acceptContext);
    next += outcome.consumed;
    concluded ||= outcome.concluded;
    if (outcome.aborted) {
      for (const call of planned.slice(next)) appendSkippedToolCall(session, turn, step, call.block);
      return { concluded };
    }
  }
  return { concluded };
}
function parseArguments(raw) {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return raw;
  }
}
async function runGroup(ctx, turn, step, group, mode, signal, acceptContext) {
  const { session } = ctx.agents.requireInitiator();
  const { maxParallelToolCalls } = ctx.agentLoop.config;
  const slots = group.map(() => void 0);
  const callSeqs = group.map(() => -1);
  let nextToStart = 0;
  let committed = 0;
  let started = 0;
  let aborted = signal.aborted;
  let concluded = false;
  let schedulerFailure;
  const throwSchedulerFailure = () => {
    if (schedulerFailure !== void 0) throw schedulerFailure.error;
  };
  const commitReady = async () => {
    while (committed < group.length) {
      const slot = slots[committed];
      if (slot === void 0) break;
      const call = group[committed];
      const result = slot.needsPost ? await ctx.tools[TOOL_RUNTIME_SCHEDULER].finalize(slot.exec, slot.result) : ctx.tools[TOOL_RUNTIME_SCHEDULER].finish(slot.exec, slot.result);
      appendToolResult(session, turn, step, call.block, result, callSeqs[committed]);
      for (const context of result.additionalContexts ?? []) acceptContext(context);
      concluded ||= result.concludesTurn === true;
      committed++;
    }
  };
  const inFlight = /* @__PURE__ */ new Map();
  const startCall = async (index) => {
    const call = group[index];
    callSeqs[index] = appendToolCall(session, turn, step, call.block);
    started++;
    const prepared = await ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare(call.exec);
    throwSchedulerFailure();
    switch (prepared.kind) {
      case "dispatch": {
        const promise = ctx.tools[TOOL_RUNTIME_SCHEDULER].dispatch(prepared.exec).then((outcome) => {
          slots[index] = {
            exec: prepared.exec,
            result: outcome.result,
            needsPost: outcome.kind === "post-result"
          };
          return index;
        }, (error) => {
          schedulerFailure ??= { error };
          return index;
        });
        inFlight.set(index, promise);
        break;
      }
      case "post-result":
        slots[index] = {
          exec: prepared.exec,
          result: prepared.result,
          needsPost: true
        };
        break;
      case "final-result":
        slots[index] = {
          exec: prepared.exec,
          result: prepared.result,
          needsPost: false
        };
        break;
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(prepared, "tool-call scheduler prepare result");
    }
  };
  const fillPool = async () => {
    while (!aborted && nextToStart < group.length && inFlight.size < maxParallelToolCalls) {
      const nextCall = group[nextToStart];
      if (nextToStart > 0 && mode === "parallel" && ctx.tools.executionMode(nextCall.exec).kind !== "parallel") break;
      await startCall(nextToStart);
      nextToStart++;
      throwSchedulerFailure();
      await commitReady();
      throwSchedulerFailure();
      if (signal.aborted) aborted = true;
    }
  };
  try {
    await fillPool();
    while (inFlight.size > 0) {
      const settledIndex = await Promise.race(inFlight.values());
      inFlight.delete(settledIndex);
      throwSchedulerFailure();
      await commitReady();
      throwSchedulerFailure();
      if (signal.aborted) aborted = true;
      await fillPool();
    }
  } catch (error) {
    schedulerFailure ??= { error };
    await Promise.allSettled(inFlight.values());
    throw schedulerFailure.error;
  }
  if (aborted) {
    for (const call of group.slice(started)) appendSkippedToolCall(session, turn, step, call.block);
    return {
      consumed: group.length,
      aborted: true,
      concluded
    };
  }
  if (committed !== started) throw new Error("tool-call scheduler: uncommitted settled calls");
  return {
    consumed: started,
    aborted: false,
    concluded
  };
}
function appendSkippedToolCall(session, turn, step, block) {
  const callSeq = appendToolCall(session, turn, step, block);
  appendToolResult(session, turn, step, block, {
    content: [{
      type: "text",
      text: "Error: tool call aborted before dispatch"
    }],
    isError: true,
    error: {
      message: "tool call aborted before dispatch",
      info: {
        name: "AbortError",
        code: TOOL_ABORTED_BEFORE_DISPATCH
      }
    }
  }, callSeq);
}
function appendToolCall(session, turn, step, block) {
  return session.append("tool/call", {
    turn,
    step,
    callId: block.id,
    name: block.name,
    arguments: block.arguments
  }).seq;
}
function appendToolResult(session, turn, step, block, result, callSeq) {
  const message = createToolResultMessage({
    callId: block.id,
    content: result.content,
    isError: result.isError
  });
  session.append("tool/result", {
    turn,
    step,
    message,
    ...result.error?.info ? { error: result.error.info } : {},
    ...result.meta !== void 0 ? { meta: result.meta } : {}
  }, {
    surfaceOp: "append",
    sourceEventSeqs: [callSeq]
  });
}
function requestProposal(header) {
  if (header.adapterDefaults === void 0) return header.config;
  const proposal = { ...header.config };
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort;
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens;
  return proposal;
}
function isLlmError(error) {
  return error instanceof Error && error.name === "LlmError" && "failure" in error;
}
var ReactLoopAgent = class {
  loopCtx;
  id;
  options;
  session;
  inbox;
  phase;
  activityDone = Promise.resolve();
  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  scope;
  ctx;
  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  dispatch;
  /** Whether this loop instance has appended its initial/resume request anchor. */
  requestHeaderLogged = false;
  runtimeContext;
  constructor(loopCtx, id, options, session) {
    this.loopCtx = loopCtx;
    this.id = id;
    this.options = options;
    this.session = session;
    this.dispatch = agentEvents(loopCtx, this);
    this.inbox = new Inbox(session, {
      inserted: (message) => {
        this.dispatch.emit("agent/inbox/inserted", { message });
      },
      discarded: (message) => {
        this.dispatch.emit("agent/inbox/discarded", { message });
      },
      claimed: (message, turn) => {
        this.dispatch.emit("agent/inbox/claimed", {
          message,
          turn
        });
      }
    });
    const lastTurn = session.events.findLast((event) => event.type === "turn/start")?.data.turn ?? 0;
    this.phase = {
      kind: "idle",
      lastTurn
    };
    this.scope = createScope(loopCtx, this);
    this.ctx = this.scope.ctx.extend({ agent: this });
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session);
  }
  get status() {
    return this.phase.kind === "idle" || this.phase.kind === "maintenance" ? "idle" : "running";
  }
  /** Commit a phase and publish its externally visible status transition. */
  setPhase(next) {
    const previousStatus = this.status;
    this.phase = next;
    const status = this.status;
    if (status !== previousStatus) this.dispatch.emit("agent/status", { status });
  }
  send(message, target, wakeup) {
    const wakingAfterAbort = wakeup && this.phase.kind !== "idle" && this.phase.abort.signal.aborted;
    const resolvedTarget = wakingAfterAbort ? "next-turn" : target;
    this.inbox.splice(resolvedTarget, Infinity, 0, [message]);
    if (wakeup) this.wakeDriver(wakingAfterAbort);
  }
  followup(input) {
    this.send(input, "next-turn", true);
  }
  steer(input) {
    this.send(input, "next-step", true);
  }
  inject(input) {
    this.send(input, "next-step", false);
  }
  cancel(cause, options = {}) {
    if (!options.keepInbox) {
      this.inbox.clear();
      if (this.phase.kind !== "idle") this.phase.wakeRequested = false;
    }
    if (this.phase.kind !== "idle") this.phase.abort.abort(cause);
  }
  runMaintenance(job) {
    if (this.phase.kind !== "idle") throw new Error(`agent "${this.id}" already has active work`);
    const done = Promise.withResolvers();
    const maintenance = {
      kind: "maintenance",
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false
    };
    this.setPhase(maintenance);
    this.activityDone = done.promise;
    return (async () => {
      try {
        return await job(maintenance.abort.signal);
      } finally {
        this.setPhase({
          kind: "idle",
          lastTurn: maintenance.lastTurn
        });
        if (maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver();
        done.resolve();
      }
    })();
  }
  /**
  * Start one driver, or latch its wake behind maintenance or an aborted
  * activity. A wake sent while idle always opens its turn boundary, even
  * when its message was cleared; only a latched replay is suppressed when
  * the queue no longer holds the wake.
  * @param wakeAfterAbort - the {@link send} classification, captured before
  *   the inbox insertion so a reentrant cancel cannot reclassify it.
  */
  wakeDriver(wakeAfterAbort = false) {
    if (this.phase.kind !== "idle") {
      if (this.phase.abort.signal.reason?.kind !== "disposed" && (this.phase.kind === "maintenance" || wakeAfterAbort)) this.phase.wakeRequested = true;
      return;
    }
    const driver = Promise.withResolvers();
    this.activityDone = driver.promise;
    this.setPhase({
      kind: "running",
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false
    });
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject);
  }
  async whenIdle() {
    let activity;
    do
      await (activity = this.activityDone);
    while (activity !== this.activityDone);
  }
  /** Report one failure at its live boundary, then preserve it for driver containment. */
  throwError(error) {
    const turn = this.phase.kind === "running" ? this.phase.turn : this.phase.lastTurn;
    const step = this.phase.kind === "running" ? this.phase.step : 0;
    this.dispatch.emit("agent/error", {
      turn,
      step,
      error
    });
    throw error;
  }
  async kick() {
    try {
      while (await this.turn()) ;
    } catch (_error) {
    } finally {
      if (this.phase.kind === "running") {
        const { turn, wakeRequested } = this.phase;
        this.setPhase({
          kind: "idle",
          lastTurn: turn
        });
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver();
      }
    }
  }
  async preStep(target, position) {
    if (this.phase.kind !== "running") throw new Error(`agent "${this.id}": pre-step outside running phase`);
    const signal = this.phase.abort.signal;
    const claimed = this.inbox.claim(target, position.turn);
    const assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal));
    signal.throwIfAborted();
    const sections = renderContextSections(assembly);
    const context = this.runtimeContext.project(joinContextSections(sections), sections);
    const decision = await this.dispatch.waterfall("agent/pre-step", {
      messages: claimed,
      ...position,
      signal
    }, () => Promise.resolve({
      kind: "enter",
      messages: context === void 0 ? claimed : [...claimed, context]
    }));
    signal.throwIfAborted();
    return decision.kind === "reject" ? decision : {
      ...decision,
      claimed,
      assembly
    };
  }
  /** Open one turn before claiming its first proposed step. */
  async turn() {
    if (this.phase.kind !== "running") this.throwError(/* @__PURE__ */ new Error(`agent "${this.id}": turn without driver reservation`));
    const phase = this.phase;
    const { signal } = phase.abort;
    signal.throwIfAborted();
    const turn = phase.turn + 1;
    try {
      this.session.append("turn/start", { turn });
    } catch (error) {
      this.throwError(error);
    }
    phase.turn = turn;
    let turnEnds = null;
    let target = "next-turn";
    try {
      while (true) {
        signal.throwIfAborted();
        const step = phase.step + 1;
        const decision = await this.preStep(target, {
          turn,
          step
        });
        if (decision.kind === "reject") {
          turnEnds = { kind: "blocked" };
          return false;
        }
        if (turnEnds && decision.messages.length === 0) break;
        if (phase.step === 0 && decision.messages.length === 0) {
          turnEnds = { kind: "completed" };
          return false;
        }
        signal.throwIfAborted();
        let proposed;
        let proposalFailure;
        try {
          proposed = await this.proposeRequestConfig(turn, step, signal);
        } catch (error) {
          proposalFailure = error;
        }
        if (proposalFailure === void 0 && phase.step === 0 && proposed !== void 0) {
          const host = {
            agent: this,
            ctx: this.ctx,
            session: this.session,
            setStep: (current) => {
              if (this.phase.kind === "running") this.phase.step = current;
            }
          };
          const driver = await this.dispatch.waterfall(TURN_DRIVER_EVENT, {
            host,
            decision: {
              turn,
              step,
              route: proposed,
              claimed: decision.claimed,
              assembly: decision.assembly,
              signal
            }
          }, () => Promise.resolve(void 0));
          if (driver !== void 0) {
            const outcome = await driver(host, {
              turn,
              step,
              route: proposed,
              claimed: decision.claimed,
              assembly: decision.assembly,
              signal
            });
            turnEnds = outcome.endReason;
            if (outcome.stop) return false;
            break;
          }
        }
        this.session.append("step/start", {
          turn,
          step
        });
        phase.step = step;
        try {
          for (const message of decision.messages) this.session.append("user/message", message, { surfaceOp: "append" });
          if (proposalFailure !== void 0) throw proposalFailure;
          const stepEnd = await this.step(decision.assembly, proposed);
          if (turnEnds === null || turnEnds.kind !== "max-tokens") turnEnds = stepEnd;
        } finally {
          this.session.append("step/end", {
            turn,
            step
          });
        }
        signal.throwIfAborted();
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial("agent/turn-stopping", {
            turn,
            signal
          });
          signal.throwIfAborted();
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break;
        target = "next-step";
      }
    } catch (error) {
      if (signal.aborted) {
        turnEnds = {
          kind: "aborted",
          reason: signal.reason
        };
        throw error;
      }
      turnEnds = {
        kind: "error",
        error: isLlmError(error) ? error.failure : {
          message: errorChain(error),
          code: "UNKNOWN"
        }
      };
      this.throwError(error);
    } finally {
      try {
        this.session.append("turn/end", {
          turn,
          reason: turnEnds
        });
      } catch (error) {
        this.throwError(error);
      }
    }
    if (!this.inbox.hasPending) return false;
    phase.abort = new AbortController();
    phase.wakeRequested = false;
    phase.step = 0;
    return true;
  }
  async step(assembly, firstProposed) {
    if (this.phase.kind !== "running") throw new Error(`agent "${this.id}": step outside running phase`);
    const { turn, step, abort: { signal } } = this.phase;
    signal.throwIfAborted();
    const system = renderPrompt(assembly);
    let currentProposed = firstProposed;
    while (true) {
      const proposedConfig = currentProposed ?? await this.proposeRequestConfig(turn, step, signal);
      currentProposed = void 0;
      const { request, preparedCall } = await this.buildRequest(assembly.tools, system, this.session.deriveMessages(), proposedConfig, signal);
      const assembler = new BlockAssembler();
      const chunkSeqs = [];
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);
        signal.throwIfAborted();
        for await (const chunk of stream) {
          signal.throwIfAborted();
          chunkSeqs.push(this.session.append("assistant/chunk", {
            turn,
            step,
            chunk
          }).seq);
          assembler.push(chunk);
        }
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) {
          const content = assembler.interruptedBlocks();
          if (content.length > 0) this.session.append("assistant/message", {
            turn,
            step,
            message: createAssistantMessage({
              content,
              source: {
                provider: request.provider,
                model: request.model
              }
            }),
            interrupted: true,
            ...assembler.usage === void 0 ? {} : { usage: assembler.usage }
          }, {
            surfaceOp: "append",
            sourceEventSeqs: chunkSeqs
          });
        }
        throw error;
      }
      const finish = assembler.finish;
      if (finish.kind === "error" || finish.kind === "aborted") {
        const action = await this.dispatch.waterfall("agent/request-error", {
          turn,
          step,
          provider: request.provider,
          failure: finish.failure,
          retryPolicy: preparedCall?.retryPolicy,
          signal
        }, () => Promise.resolve(void 0));
        signal.throwIfAborted();
        if (action?.kind !== "retry") throw new LlmError(finish.failure.message, finish.failure.code, finish.failure);
        continue;
      }
      const message = createAssistantMessage({
        content: assembler.blocks(),
        source: {
          provider: request.provider,
          model: request.model,
          ...assembler.replayState !== void 0 ? { replayState: assembler.replayState } : {}
        }
      });
      this.session.append("assistant/message", {
        turn,
        step,
        message,
        ...assembler.usage === void 0 ? {} : { usage: assembler.usage }
      }, {
        surfaceOp: "append",
        sourceEventSeqs: chunkSeqs
      });
      if (finish.kind === "max-tokens") return { kind: "max-tokens" };
      const toolCalls = message.content.filter((block) => block.type === "tool-call");
      if (toolCalls.length === 0) return { kind: "completed" };
      const { concluded } = await executeToolCalls(this.loopCtx, turn, step, toolCalls, signal, (context) => this.inbox.splice("next-step", this.inbox.nextStep.length, 0, [context]));
      return concluded ? { kind: "completed" } : null;
    }
  }
  /**
  * 提出一个步骤的路由与请求控制。种子是此循环声明的路由（仅恢复由精确
  * 持久化模型所拥有的显式推理强度）；`agent/request` 瀑布链随后应咨询会话的
  * 实时选择。每一个被提出的步骤运行一次，在步骤边界提交之前，以便其结果
  * 仍能选定回合的内核。
  * @returns 瀑布链解析后的调用配置。
  */
  async proposeRequestConfig(turn, step, signal) {
    const persistedHeader = this.session.requestHeader();
    const persistedConfig = persistedHeader?.config;
    const route = {
      provider: this.options.provider ?? "",
      model: this.options.model ?? ""
    };
    const reasoningEffort = persistedConfig?.provider === route.provider && persistedConfig.model === route.model && persistedHeader?.adapterDefaults?.reasoningEffort !== true ? persistedConfig.reasoningEffort : void 0;
    const maxTokens = this.options.maxTokens;
    const seedConfig = deepFreeze(structuredClone(this.requestHeaderLogged ? requestProposal(persistedHeader) : {
      ...route,
      ...reasoningEffort === void 0 ? {} : { reasoningEffort },
      ...maxTokens === void 0 ? {} : { maxTokens }
    }));
    const proposedConfig = await this.dispatch.waterfall("agent/request", {
      turn,
      step,
      signal
    }, () => Promise.resolve(seedConfig));
    signal.throwIfAborted();
    return proposedConfig;
  }
  /**
  * Compose one frozen request from a step's proposed call config and bind it
  * to the adapter registration that resolved its exact-model defaults.
  */
  async buildRequest(tools, system, boundaryMessages, proposedConfig, signal) {
    const { session } = this;
    let config;
    let preparedCall;
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal);
      config = preparedCall.config;
    } catch (error) {
      if (!isLlmError(error) || error.code !== "NO_ADAPTER") throw error;
      config = proposedConfig;
    }
    signal.throwIfAborted();
    if (!proposedConfig.provider || !proposedConfig.model) throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`);
    const header = canonicalHeader({
      config,
      ...preparedCall === void 0 ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...system ? { system } : {},
      ...tools.length > 0 ? { tools } : {}
    });
    const baseline = this.session.requestHeader();
    if (!this.requestHeaderLogged) {
      this.session.append("request/header", {
        header,
        reason: baseline === void 0 ? "initial" : "resume"
      });
      this.requestHeaderLogged = true;
    } else if (baseline === void 0 || !headerEquals(baseline, header)) this.session.append("request/header", {
      header,
      reason: "change"
    });
    const contextWindow = preparedCall?.context?.contextWindow;
    const requestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === void 0 ? {} : { contextWindow }
    };
    const previousContext = session.requestContext();
    if (previousContext?.provider !== requestContext.provider || previousContext.model !== requestContext.model || previousContext.contextWindow !== requestContext.contextWindow) session.append("request/context", requestContext);
    signal.throwIfAborted();
    return {
      request: markAgentLoopRequest(deepFreeze({
        ...header.config,
        messages: boundaryMessages,
        ...header.system !== void 0 ? { system: header.system } : {},
        ...header.tools !== void 0 ? { tools: header.tools } : {},
        sessionId: this.session.id,
        signal
      })),
      ...preparedCall === void 0 ? {} : { preparedCall }
    };
  }
};
var __addDisposableResource = function(env, value, async) {
  if (value !== null && value !== void 0) {
    if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
    var dispose, inner;
    if (async) {
      if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
      dispose = value[Symbol.asyncDispose];
    }
    if (dispose === void 0) {
      if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
      dispose = value[Symbol.dispose];
      if (async) inner = dispose;
    }
    if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
    if (inner) dispose = function() {
      try {
        inner.call(this);
      } catch (e) {
        return Promise.reject(e);
      }
    };
    env.stack.push({
      value,
      dispose,
      async
    });
  } else if (async) env.stack.push({ async: true });
  return value;
};
var __disposeResources = /* @__PURE__ */ (function(SuppressedError2) {
  return function(env) {
    function fail(e) {
      env.error = env.hasError ? new SuppressedError2(e, env.error, "An error was suppressed during disposal.") : e;
      env.hasError = true;
    }
    var r, s = 0;
    function next() {
      while (r = env.stack.pop()) try {
        if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
        if (r.dispose) {
          var result = r.dispose.call(r.value);
          if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
            fail(e);
            return next();
          });
        } else s |= 1;
      } catch (e) {
        fail(e);
      }
      if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
      if (env.hasError) throw env.error;
    }
    return next();
  };
})(typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {
  var e = new Error(message);
  return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
var INACTIVE_STATES = /* @__PURE__ */ new Set([
  5,
  4,
  3
]);
var FactoryOwnership = class {
  fiber;
  accepting = true;
  teardown = new AbortController();
  inactive = Promise.withResolvers();
  liveAgents = /* @__PURE__ */ new Set();
  startupTasks = /* @__PURE__ */ new Set();
  constructor(fiber) {
    this.fiber = fiber;
  }
  /** Aborts (reason: `agent loop is not active` error) when factory teardown begins. */
  get signal() {
    return this.teardown.signal;
  }
  isActive() {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state);
  }
  /** Track one live agent's shared teardown until it has run. */
  track(dispose) {
    this.liveAgents.add(dispose);
    return () => {
      this.liveAgents.delete(dispose);
    };
  }
  /** Join config startup work that begins before an agent exists. */
  trackStartup(job) {
    this.startupTasks.add(job);
    const forget = () => {
      this.startupTasks.delete(job);
    };
    job.then(forget, forget);
  }
  /** Join one public create/resume continuation; factory dispose awaits its settlement. */
  trackWrapper(job) {
    this.trackStartup(job.then(() => void 0, () => void 0));
  }
  /** Resolve `task`, or stop waiting when factory teardown begins. */
  async waitWhileActive(job) {
    await Promise.race([job, this.inactive.promise]);
  }
  async dispose() {
    this.accepting = false;
    this.teardown.abort(/* @__PURE__ */ new Error("agent loop is not active"));
    this.inactive.resolve();
    await Promise.all([...[...this.liveAgents].map((dispose) => dispose()), ...this.startupTasks]);
  }
};
async function raceAbort(operation, signal, id) {
  const toAbortError = () => signal.reason instanceof Error ? signal.reason : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  if (signal.aborted) throw toAbortError();
  const aborted = Promise.withResolvers();
  const listener = () => {
    aborted.reject(toAbortError());
  };
  signal.addEventListener("abort", listener, { once: true });
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}
async function raceAbortCall(operation, signal, id, releaseAbandoned) {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  const pending = Promise.resolve().then(operation);
  try {
    return await raceAbort(pending, signal, id);
  } catch (error) {
    if (signal.aborted && releaseAbandoned !== void 0) pending.then(releaseAbandoned, () => void 0);
    throw error;
  }
}
function resolveMaxParallelToolCalls(value) {
  const maxParallelToolCalls = value ?? 10;
  if (!Number.isInteger(maxParallelToolCalls) || maxParallelToolCalls < 1) throw new Error("maxParallelToolCalls must be a positive integer");
  return maxParallelToolCalls;
}
function assertAgentOptions(options) {
  if (options.maxTokens !== void 0 && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) throw new TypeError("agent maxTokens must be a positive safe integer");
}
var CONFIGURED_AGENT_IDENTITIES_KEY = "configuredAgentIdentities";
function applyLauncherIdentities(agents, identities) {
  if (identities === void 0) return agents;
  return agents.map((agent) => {
    const identity = identities[agent.id];
    if (identity === void 0) return agent;
    const { sessionId: _sessionId, resumeSessionId: _resumeSessionId, ...rest } = agent;
    return identity.resume ? {
      ...rest,
      resumeSessionId: identity.id
    } : {
      ...rest,
      sessionId: identity.id
    };
  });
}
var AGENT_LOOP_SETTINGS_NAMESPACE = settingsNamespace("agent-loop");
var AGENT_LOOP_SETTINGS_SCHEMA = z.object({ maxParallelToolCalls: z.number().step(1).min(1).default(10) });
function validateConfiguredAgents(agents) {
  const exactIdentities = /* @__PURE__ */ new Map();
  for (const { id, sessionId, resumeSessionId } of agents) {
    const hasResumeId = resumeSessionId !== void 0 && resumeSessionId !== "";
    if (sessionId !== void 0 && hasResumeId) throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`);
    const exactIdentity = hasResumeId ? resumeSessionId : sessionId;
    if (exactIdentity === void 0) continue;
    const firstId = exactIdentities.get(exactIdentity);
    if (firstId !== void 0) throw new Error(`agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`);
    exactIdentities.set(exactIdentity, id);
  }
}
var AgentLoop = class extends Service {
  static inject = [
    "agents",
    "sessions",
    "llm",
    "tools",
    "systemPrompt"
  ];
  /** Runtime schema for declarative agents. */
  static Config = z.object({
    maxParallelToolCalls: z.number().step(1).min(1).default(10),
    agents: z.array(z.object({
      id: z.string().required(),
      sessionId: z.string().min(1),
      provider: z.string(),
      model: z.string(),
      maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
      cwd: z.string(),
      resumeSessionId: z.string()
    })).default([])
  });
  /** Validated configuration owned by the agent-loop service. */
  config;
  ownership;
  /** Plain holder prevents Cordis from re-tracing the factory's dependency context through a caller shadow. */
  runtime;
  constructor(ctx, config) {
    super(ctx, "agentLoop");
    const entry = { maxParallelToolCalls: resolveMaxParallelToolCalls(config.maxParallelToolCalls) };
    let source = () => entry;
    this.config = {
      ...config,
      agents: applyLauncherIdentities(config.agents, ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),
      get maxParallelToolCalls() {
        return source().maxParallelToolCalls;
      }
    };
    installSettingsSection(ctx, AGENT_LOOP_SETTINGS_NAMESPACE, AGENT_LOOP_SETTINGS_SCHEMA, entry, {
      validate: (value) => void resolveMaxParallelToolCalls(value.maxParallelToolCalls),
      setSource: (current) => {
        source = current;
      },
      onChange: () => {
      }
    });
    validateConfiguredAgents(this.config.agents);
    this.ownership = new FactoryOwnership(ctx.fiber);
    this.runtime = { ctx };
    ctx.effect(() => () => this.ownership.dispose(), "agentLoop.transactions()");
    ctx.effect(() => ctx.agents.setFactory(this), "agentLoop.setFactory()");
    ctx.systemPrompt.variable("provider", (context) => context.agent?.options.provider);
    ctx.systemPrompt.variable("model", (context) => context.agent?.options.model);
    ctx.systemPrompt.variable("cwd", (context) => context.agent?.session.header.cwd);
    for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {
      const meta = cwd === void 0 ? {} : { cwd };
      if (resumeSessionId === void 0 || resumeSessionId === "") {
        const configuredId = sessionId ?? SessionId(`${id}-session-${randomUUID()}`);
        const persistence = sessionId === void 0 ? void 0 : ctx.get("sessionPersistence");
        if (persistence === void 0) this.create(configuredId, options, meta);
        else {
          const startup = this.restoreOrCreateConfigured(ctx, persistence, configuredId, options, meta).catch((error) => {
            this.reportConfiguredStartupFailure(id, "restore", configuredId, error);
          });
          this.ownership.trackStartup(startup);
        }
        continue;
      }
      ctx.effect(() => {
        return ctx.inject(["sessionPersistence"], (childCtx) => {
          this.resumeWith(ctx, childCtx.sessionPersistence, {
            resumeSessionId,
            agentOptions: options
          }).catch((error) => {
            this.reportConfiguredStartupFailure(id, "resume", resumeSessionId, error);
          });
        }).dispose;
      }, `agentLoop.resume(${id})`);
    }
  }
  /** Report a contained declarative-start failure to identity-bound consumers. */
  reportConfiguredStartupFailure(configId, action, sessionId, error) {
    if (!this.ownership.isActive()) return;
    this.ctx.logger.warn(`agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`);
    const args = ["agent-loop/config-start-failed", {
      sessionId,
      error
    }];
    for (const callback of this.ctx.events.dispatch("emit", args)) try {
      const returned = callback(...args);
      Promise.resolve(returned).catch((listenerError) => {
        this.ctx.logger.warn(`agent "${configId}": config-start-failed listener rejected: ${errorChain(listenerError)}`);
      });
    } catch (listenerError) {
      this.ctx.logger.warn(`agent "${configId}": config-start-failed listener threw: ${errorChain(listenerError)}`);
    }
  }
  /** Restore a materialized exact config identity on remount, or create it on first use. */
  async restoreOrCreateConfigured(ownerCtx, persistence, sessionId, agentOptions, meta) {
    await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId);
    if (!this.ownership.isActive()) return;
    try {
      await this.resumeWith(ownerCtx, persistence, {
        resumeSessionId: sessionId,
        agentOptions
      });
      return;
    } catch (error) {
      if (!this.ownership.isActive()) return;
      if ((await persistence.list()).some((header) => header.id === sessionId)) throw error;
    }
    this.create(sessionId, agentOptions, meta);
  }
  /** Wait for a draining same-id lifecycle to finish registry teardown. */
  async waitForDrainingConfiguredIdentity(ownerCtx, sessionId) {
    if (ownerCtx.agents.get(sessionId) === void 0 && ownerCtx.sessions.get(sessionId) === void 0) return;
    const released = Promise.withResolvers();
    const checkReleased = () => {
      if (ownerCtx.agents.get(sessionId) === void 0 && ownerCtx.sessions.get(sessionId) === void 0) released.resolve();
    };
    const disposeAgentListener = ownerCtx.on("agent/disposed", () => {
      checkReleased();
    });
    const disposeSessionListener = ownerCtx.on("session/disposed", checkReleased);
    try {
      checkReleased();
      await this.ownership.waitWhileActive(released.promise);
    } finally {
      disposeAgentListener();
      disposeSessionListener();
    }
  }
  /**
  * Construct the driver, scope, and one memoized reverse teardown for a new
  * agent. The teardown is registered with the factory and the owner fiber
  * BEFORE publication, so a mid-setup unload rolls everything back; `signal`
  * fuses caller cancellation with lifecycle teardown for setup awaits.
  */
  prepare(ownerCtx, id, options, session, callerSignal) {
    assertAgentOptions(options);
    ownerCtx.fiber.assertActive();
    if (!this.ownership.isActive()) throw new Error("agent loop is not active");
    if (callerSignal?.aborted) throw callerSignal.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason });
    const loopCtx = this.runtime.ctx;
    const abort = new AbortController();
    const onCallerAbort = () => {
      abort.abort(callerSignal?.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }));
    };
    const onFactoryTeardown = () => {
      abort.abort(this.ownership.signal.reason);
    };
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    this.ownership.signal.addEventListener("abort", onFactoryTeardown, { once: true });
    let machine;
    let detachSession;
    let detachAgent;
    let disposing;
    const machineReady = Promise.withResolvers();
    const dispose = (ownerTriggered = false) => disposing ??= (async () => {
      abort.abort(/* @__PURE__ */ new Error(`agent "${id}" lifecycle disposed`));
      callerSignal?.removeEventListener("abort", onCallerAbort);
      this.ownership.signal.removeEventListener("abort", onFactoryTeardown);
      try {
        if (machine === void 0) await machineReady.promise;
        if (machine !== void 0) {
          machine.cancel({ kind: "disposed" });
          await machine.whenIdle();
          await machine.scope.dispose();
        }
      } finally {
        try {
          detachAgent?.();
          detachSession?.();
        } finally {
          untrack();
          if (!ownerTriggered) await unfollowOwner();
        }
      }
    })();
    const untrack = this.ownership.track(dispose);
    let unfollowOwner;
    try {
      unfollowOwner = ownerCtx.effect(() => () => {
        if (disposing !== void 0) return;
        abort.abort(/* @__PURE__ */ new Error(`agent "${id}" setup aborted: owner disposed during setup`));
        return dispose(true);
      }, `agentLoop.lifecycle(${id})`);
    } catch (error) {
      untrack();
      callerSignal?.removeEventListener("abort", onCallerAbort);
      this.ownership.signal.removeEventListener("abort", onFactoryTeardown);
      throw error;
    }
    const assertLive = () => {
      if (!abort.signal.aborted) return;
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason));
    };
    try {
      const agent = machine = new ReactLoopAgent(loopCtx, id, options, session);
      machineReady.resolve();
      assertLive();
      return {
        agent,
        signal: abort.signal,
        publish: (source) => {
          assertLive();
          detachSession = agent.ctx.sessions.enter(session);
          detachAgent = loopCtx.agents.enter(agent, ownerCtx.agent);
          agent.ctx.sessions.announce(session);
          assertLive();
          loopCtx.agents.announce(agent);
          assertLive();
          emitAgentEvent(loopCtx, agent, "agent/session-start", { source });
          assertLive();
          return {
            agent,
            dispose
          };
        },
        dispose
      };
    } catch (error) {
      machineReady.resolve();
      dispose();
      throw error;
    }
  }
  /**
  * Create an agent and session under one caller-supplied identity, owned by
  * the accessing fiber. Constructor-driven config calls mint a fresh combined
  * id before entering this boundary.
  * @param id - shared agent/session identity.
  * @param options - concrete loop options.
  * @param meta - optional fresh-session workspace metadata.
  * @returns the published running agent.
  */
  create(id, options = {}, meta = {}) {
    const env_1 = {
      stack: [],
      error: void 0,
      hasError: false
    };
    try {
      const preparation = __addDisposableResource(env_1, SessionPreparation.create(this.runtime.ctx.sessions.prepare(id, { meta })), false);
      const prepared = this.prepare(this.ctx, id, options, preparation.session);
      try {
        return prepared.publish("startup").agent;
      } catch (error) {
        prepared.dispose();
        throw error;
      }
    } catch (e_1) {
      env_1.error = e_1;
      env_1.hasError = true;
    } finally {
      __disposeResources(env_1);
    }
  }
  /**
  * Create an owned agent on a caller-supplied session id.
  * @param ownerCtx - caller context that structurally owns the lifecycle.
  * @param options - identities, session seed/metadata, loop options, setup, and cancellation.
  * @returns the published handle.
  */
  async createAgent(ownerCtx, options) {
    const preparation = SessionPreparation.create(this.runtime.ctx.sessions.prepare(options.sessionId, {
      ...options.seed === void 0 ? {} : { seed: options.seed },
      ...options.meta === void 0 ? {} : { meta: options.meta }
    }));
    const published = this.setupAndPublish(ownerCtx, options.sessionId, preparation, options.agentOptions ?? {}, options.setup, options.signal, "startup");
    this.ownership.trackWrapper(published);
    return published;
  }
  /** Prepare one Agent around an acquired Session, run setup, and publish it. */
  async setupAndPublish(ownerCtx, id, preparation, agentOptions, setup, signal, source) {
    const env_2 = {
      stack: [],
      error: void 0,
      hasError: false
    };
    try {
      const session = __addDisposableResource(env_2, preparation, false).session;
      const prepared = this.prepare(ownerCtx, id, agentOptions, session, signal);
      try {
        (await raceAbort(setup?.(prepared.agent.ctx), prepared.signal, id))?.commit();
        return prepared.publish(source);
      } catch (error) {
        await prepared.dispose();
        throw error;
      }
    } catch (e_2) {
      env_2.error = e_2;
      env_2.hasError = true;
    } finally {
      __disposeResources(env_2);
    }
  }
  /**
  * Resume an owned agent from the configured persistence service.
  * @param ownerCtx - caller context that owns load, setup, and the live lifecycle.
  * @param options - persisted identity, loop options, setup, and cancellation.
  * @returns the published handle.
  */
  async resume(ownerCtx, options) {
    const persistence = this.runtime.ctx.get("sessionPersistence");
    if (persistence === void 0) throw new Error("cannot resume: session persistence is not configured (load a dsh-session-persistence backend)");
    return this.resumeWith(ownerCtx, persistence, options);
  }
  /** Resume through an explicit persistence handle used by the deferred config path. */
  resumeWith(ownerCtx, persistence, options) {
    const id = options.resumeSessionId;
    const published = (async () => {
      const ownerAbort = new AbortController();
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(/* @__PURE__ */ new Error(`agent "${id}" setup aborted: owner disposed during setup`));
      }, `agentLoop.resume-load(${id})`);
      const fused = AbortSignal.any([
        ...options.signal === void 0 ? [] : [options.signal],
        ownerAbort.signal,
        this.ownership.signal
      ]);
      let preparation;
      try {
        try {
          preparation = await raceAbortCall(() => persistence.prepare(id, fused), fused, id, (abandoned) => {
            abandoned[Symbol.dispose]();
          });
        } finally {
          await unfollowOwner();
        }
        ownerCtx.fiber.assertActive();
        if (!this.ownership.isActive()) throw new Error("agent loop is not active");
        return await this.setupAndPublish(ownerCtx, id, preparation, options.agentOptions ?? {}, options.setup, options.signal, "resume");
      } finally {
        preparation?.[Symbol.dispose]();
      }
    })();
    this.ownership.trackWrapper(published);
    return published;
  }
};

// src/host/index.ts
import z3 from "@deepseek-ai/schemastery";

// src/host/default-kernel.ts
import { installSettingsSection as installSettingsSection2, settingsNamespace as settingsNamespace2 } from "@deepseek-ai/dsh-settings";
import z2 from "@deepseek-ai/schemastery";
var DEFAULT_KERNEL = "deepseek";
var AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE = settingsNamespace2("agent-default-kernel");
var AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA = z2.object({
  kernel: z2.union(["deepseek", "claude-code"]).default(DEFAULT_KERNEL)
});
function provideDefaultKernel(ctx, entry) {
  let source = () => ({ kernel: entry ?? DEFAULT_KERNEL });
  installSettingsSection2(
    ctx,
    AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE,
    AGENT_DEFAULT_KERNEL_SETTINGS_SCHEMA,
    { kernel: entry ?? DEFAULT_KERNEL },
    {
      setSource: (current) => {
        source = current;
      },
      onChange: () => {
      }
    }
  );
  const service = {
    currentSelection: () => source().kernel,
    saveSelection: async (next) => {
      await Promise.resolve();
      await ctx.get("settings")?.replace(AGENT_DEFAULT_KERNEL_SETTINGS_NAMESPACE, { kernel: next });
    }
  };
  ctx.provide("agentDefaultKernel", service);
  return service;
}
function resolveSessionKernel(session) {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events.at(i);
    if (event?.type === "kernel/select") return event.data.kernel;
  }
  return void 0;
}

// src/host/driver.ts
import {
  query as claudeQuery,
  forkSession
} from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "os";
import { join } from "path";
import {
  CallId,
  createAssistantMessage as createAssistantMessage2,
  createToolResultMessage as createToolResultMessage2
} from "@deepseek-ai/dsh-llm";
import { canonicalHeader as canonicalHeader2, foldRequestHeader, headerEquals as headerEquals2 } from "@deepseek-ai/dsh-session";
import { renderPrompt as renderPrompt2 } from "@deepseek-ai/dsh-system-prompt";
var SDK_EFFORT_LEVELS = /* @__PURE__ */ new Set(["low", "medium", "high", "xhigh", "max"]);
var DEFAULT_PLUGIN_PATH = join(homedir(), ".dsh");
function stripAmbientAnthropicAuth(env) {
  const stripped = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === void 0) continue;
    if (key === "ANTHROPIC_AUTH_TOKEN" || key === "ANTHROPIC_API_KEY") continue;
    stripped[key] = value;
  }
  return stripped;
}
function permissionModeOf(planActive, mode) {
  if (planActive) {
    return { permissionMode: "plan" };
  }
  switch (mode) {
    case "danger-full-access":
      return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
    case "workspace-write":
      return { permissionMode: "acceptEdits" };
    case "read-only":
      return { permissionMode: "default" };
    // 无策略服务，或出现了此映射之后新增的模式：适用 SDK 自身默认值。
    default:
      return {};
  }
}
function projectOptions(options) {
  if (!Array.isArray(options)) return [];
  const projected = [];
  for (const raw of options) {
    const option = raw;
    if (typeof option.label === "string" && option.label.length > 0) {
      projected.push({
        label: option.label,
        ...typeof option.description === "string" && option.description.length > 0 ? { description: option.description } : {}
      });
    }
  }
  return projected;
}
function projectQuestion(raw, index) {
  const q = raw;
  const question = typeof q.question === "string" && q.question.length > 0 ? q.question : `Question ${index + 1}`;
  const options = projectOptions(q.options);
  return {
    id: `q${index}`,
    question,
    ...typeof q.header === "string" && q.header.length > 0 ? { header: q.header } : {},
    ...options.length > 0 ? { options } : {},
    ...typeof q.multiSelect === "boolean" ? { multiSelect: q.multiSelect } : {}
  };
}
function projectQuestionOutcome(input) {
  if (input === null || typeof input !== "object") return void 0;
  const questions = input.questions;
  if (!Array.isArray(questions)) return void 0;
  return {
    questions,
    projected: questions.map(projectQuestion)
  };
}
async function answerAskUserQuestion(userQuestions, agent, input, signal) {
  const projected = projectQuestionOutcome(input);
  if (projected === void 0 || projected.projected.length === 0) return void 0;
  const answer = await userQuestions.ask({
    questions: projected.projected,
    agent,
    signal
  });
  const answers = {};
  for (const item of answer.answers) {
    const index = item.id.replace(/^q/, "");
    const question = projected.questions[Number(index)];
    if (question === void 0 || typeof question.question !== "string") continue;
    answers[question.question] = item.selected.length > 1 ? item.selected.join(", ") : item.selected[0] ?? "";
  }
  return {
    behavior: "allow",
    updatedInput: {
      questions: projected.questions,
      answers
    }
  };
}
function placeholderTaskId(seq) {
  return `claude-code-task-${seq}`;
}
function parseToolArguments(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function createTodoTracker(tasks = {}) {
  return { tasks: new Map(Object.entries(tasks)), pending: /* @__PURE__ */ new Map(), seq: 0 };
}
function extractCreatedTaskId(content, toolUseResult) {
  if (toolUseResult !== void 0 && toolUseResult !== null && typeof toolUseResult === "object") {
    const result = toolUseResult;
    const taskCreate = result["TaskCreate"];
    if (taskCreate !== void 0 && taskCreate !== null && typeof taskCreate === "object") {
      const output = taskCreate;
      if (typeof output.task?.id === "string" && output.task.id.length > 0) return output.task.id;
    }
  }
  for (const block of content) {
    if (block.type !== "text") continue;
    try {
      const parsed = JSON.parse(block.text);
      if (typeof parsed.task?.id === "string" && parsed.task.id.length > 0) return parsed.task.id;
    } catch {
    }
    const match = /^Task #(\d+)/i.exec(block.text);
    if (match !== null && match[1] !== void 0) return match[1];
  }
  return void 0;
}
function applyTodoToolResult(host, tracker, toolUseId, content, toolUseResult) {
  const placeholder = tracker.pending.get(toolUseId);
  if (placeholder === void 0) return;
  const taskId = extractCreatedTaskId(content, toolUseResult);
  tracker.pending.delete(toolUseId);
  if (taskId === void 0) return;
  const task = tracker.tasks.get(placeholder);
  if (task === void 0) return;
  tracker.tasks.delete(placeholder);
  tracker.tasks.set(taskId, task);
  appendTodoState(host, tracker.tasks);
}
function appendTodoState(host, tasks) {
  const live = {};
  const todos = [];
  for (const [taskId, task] of tasks) {
    if (task.status === "deleted") continue;
    live[taskId] = { content: task.content, status: task.status };
    todos.push({ content: task.content, status: task.status });
  }
  host.session.append("claude-code/tasks", { tasks: live });
  host.session.append("todo/write", { todos });
}
function applyTodoToolUse(host, tracker, toolUseId, name2, input) {
  if (name2 === "TodoWrite") {
    const raw = input;
    const list = Array.isArray(raw.todos) ? raw.todos : [];
    const tasks = /* @__PURE__ */ new Map();
    list.forEach((todo, index) => {
      const entry = todo;
      const content = typeof entry.content === "string" && entry.content.length > 0 ? entry.content : typeof entry.activeForm === "string" && entry.activeForm.length > 0 ? entry.activeForm : `Task ${index + 1}`;
      const status = entry.status === "in_progress" || entry.status === "completed" || entry.status === "pending" ? entry.status : "pending";
      tasks.set(`todo-${index}`, { content, status });
    });
    tracker.tasks = tasks;
    tracker.pending.clear();
    appendTodoState(host, tracker.tasks);
    return true;
  }
  if (name2 === "TaskCreate") {
    const raw = input;
    const content = typeof raw.subject === "string" && raw.subject.length > 0 ? raw.subject : typeof raw.activeForm === "string" && raw.activeForm.length > 0 ? raw.activeForm : `Task ${tracker.seq + 1}`;
    tracker.seq += 1;
    const placeholder = placeholderTaskId(tracker.seq);
    tracker.pending.set(toolUseId, placeholder);
    tracker.tasks.set(placeholder, { content, status: "pending" });
    appendTodoState(host, tracker.tasks);
    return true;
  }
  if (name2 === "TaskUpdate") {
    const raw = input;
    const taskId = raw.taskId ?? raw.id ?? raw.task_id;
    if (typeof taskId !== "string" || taskId.length === 0) return true;
    const current = tracker.tasks.get(taskId);
    if (current === void 0) return true;
    const status = typeof raw.status === "string" && (raw.status === "in_progress" || raw.status === "completed" || raw.status === "pending" || raw.status === "deleted") ? raw.status : current.status;
    const content = typeof raw.subject === "string" && raw.subject.length > 0 ? raw.subject : typeof raw.activeForm === "string" && raw.activeForm.length > 0 ? raw.activeForm : current.content;
    if (status === "deleted") {
      tracker.tasks.delete(taskId);
    } else {
      tracker.tasks.set(taskId, { content, status });
    }
    appendTodoState(host, tracker.tasks);
    return true;
  }
  return false;
}
function projectStreamEvent(event) {
  if (event === null || typeof event !== "object") return [];
  const raw = event;
  if (typeof raw.index !== "number" || raw.index < 0) return [];
  switch (raw.type) {
    case "content_block_start": {
      const block = raw.content_block;
      if (block?.type === "thinking") return [{ type: "block-start", index: raw.index, blockType: "reasoning" }];
      if (block?.type === "text") return [{ type: "block-start", index: raw.index, blockType: "text" }];
      return [];
    }
    case "content_block_delta": {
      const delta = raw.delta;
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        return [{ type: "reasoning-delta", index: raw.index, text: delta.thinking }];
      }
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        return [{ type: "text-delta", index: raw.index, text: delta.text }];
      }
      return [];
    }
    // content_block_stop、message_start/delta/stop 等：由整块消息收敛，跳过。
    default:
      return [];
  }
}
function projectAssistant(content) {
  const blocks = [];
  const toolCalls = [];
  if (!Array.isArray(content)) return { blocks, toolCalls };
  for (const raw of content) {
    const block = raw;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      blocks.push({ type: "reasoning", text: block.thinking });
    } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      const args = block.input === void 0 ? "{}" : JSON.stringify(block.input);
      toolCalls.push({ id: CallId(block.id), name: block.name, arguments: args });
      blocks.push({ type: "tool-call", id: CallId(block.id), name: block.name, arguments: args });
    }
  }
  return { blocks, toolCalls };
}
function toTokenUsage(usage) {
  if (usage === null || typeof usage !== "object") return void 0;
  const u = usage;
  if (typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") return void 0;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    ...typeof u.cache_read_input_tokens === "number" ? { cacheReadTokens: u.cache_read_input_tokens } : {},
    ...typeof u.cache_creation_input_tokens === "number" ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}
  };
}
function projectToolResults(content) {
  const results = [];
  if (!Array.isArray(content)) return results;
  for (const raw of content) {
    const block = raw;
    if (block.type !== "tool_result") continue;
    const inner = [];
    if (typeof block.content === "string") {
      inner.push({ type: "text", text: block.content });
    } else if (Array.isArray(block.content)) {
      for (const rawInner of block.content) {
        const innerBlock = rawInner;
        if (innerBlock.type === "text" && typeof innerBlock.text === "string") {
          inner.push({ type: "text", text: innerBlock.text });
        }
      }
    }
    results.push({ toolUseId: CallId(block.tool_use_id ?? ""), content: inner, isError: block.is_error === true });
  }
  return results;
}
function projectSubagentAssistant(host, subCalls, parentToolUseId, content) {
  if (!Array.isArray(content)) return;
  const rootCallId = subCalls.get(parentToolUseId)?.rootCallId ?? parentToolUseId;
  const narrative = [];
  for (const raw of content) {
    const block = raw;
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      subCalls.set(block.id, {
        rootCallId,
        parentCallId: parentToolUseId,
        name: block.name,
        input: block.input
      });
      host.session.append("tool/code-dispatch-start", {
        rootCallId: CallId(rootCallId),
        parentCallId: CallId(parentToolUseId),
        subCallId: CallId(block.id),
        name: block.name,
        arguments: block.input ?? {}
      });
      continue;
    }
    if (parentToolUseId !== rootCallId) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      narrative.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
      narrative.push({ type: "reasoning", text: block.thinking });
    }
  }
  if (narrative.length > 0) {
    host.session.append("claude-code/agent-text", { callId: rootCallId, blocks: narrative });
  }
}
function projectSubagentUser(host, subCalls, parentToolUseId, content) {
  for (const result of projectToolResults(content)) {
    const registration = subCalls.get(String(result.toolUseId));
    const rootCallId = registration?.rootCallId ?? subCalls.get(parentToolUseId)?.rootCallId ?? parentToolUseId;
    host.session.append("tool/code-dispatch", {
      rootCallId: CallId(rootCallId),
      parentCallId: CallId(registration?.parentCallId ?? parentToolUseId),
      subCallId: result.toolUseId,
      name: registration?.name ?? "",
      arguments: registration?.input ?? {},
      isError: result.isError,
      content: result.content
    });
  }
}
function projectTaskSystemMessage(host, tracker, message) {
  if (message.subtype === "task_started") {
    if (typeof message.task_id === "string" && typeof message.tool_use_id === "string") {
      tracker.calls.set(message.task_id, message.tool_use_id);
      tracker.unsettled.set(message.task_id, message.tool_use_id);
    }
    return;
  }
  if (message.subtype === "task_progress") {
    const callId = message.tool_use_id ?? (message.task_id === void 0 ? void 0 : tracker.calls.get(message.task_id));
    const usage = message.usage;
    if (callId === void 0 || usage === void 0 || typeof usage.total_tokens !== "number" || typeof usage.tool_uses !== "number" || typeof usage.duration_ms !== "number") return;
    host.session.append("claude-code/agent-progress", {
      callId,
      ...message.task_id === void 0 ? {} : { taskId: message.task_id },
      totalTokens: usage.total_tokens,
      toolUses: usage.tool_uses,
      durationMs: usage.duration_ms,
      ...typeof message.last_tool_name === "string" ? { lastToolName: message.last_tool_name } : {},
      ...typeof message.summary === "string" ? { summary: message.summary } : {}
    });
    return;
  }
  if (message.subtype === "task_notification") {
    const callId = message.tool_use_id ?? (message.task_id === void 0 ? void 0 : tracker.calls.get(message.task_id));
    if (callId === void 0) return;
    const usage = message.usage;
    host.session.append("claude-code/agent-end", {
      callId,
      ...message.task_id === void 0 ? {} : { taskId: message.task_id },
      status: message.status === "completed" || message.status === "stopped" ? message.status : "failed",
      ...typeof message.summary === "string" ? { summary: message.summary } : {},
      ...typeof usage?.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {},
      ...typeof usage?.tool_uses === "number" ? { toolUses: usage.tool_uses } : {},
      ...typeof usage?.duration_ms === "number" ? { durationMs: usage.duration_ms } : {}
    });
    if (message.task_id !== void 0) tracker.unsettled.delete(message.task_id);
  }
}
async function runClaudeCodeTurn(host, decision, deps) {
  const turn = decision.turn;
  const route = decision.route;
  const signal = decision.signal;
  const logger = host.ctx.logger("claude-code");
  const turnStartedAt = Date.now();
  if (decision.claimed.length === 0) {
    logger.debug("context-only wake; no Claude Code query consumed (session=%s)", host.session.id);
    return { endReason: { kind: "completed" }, stop: true };
  }
  logger.info("turn start: session=%s provider=%s model=%s", host.session.id, route.provider, route.model);
  const prompt = decision.claimed.flatMap((message) => message.content).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const system = renderPrompt2(decision.assembly);
  const header = canonicalHeader2({ config: route, ...system.length > 0 ? { system } : {} });
  const baseline = foldRequestHeader(host.session.events);
  if (baseline === void 0 || !headerEquals2(baseline, header)) {
    host.session.append("request/header", {
      header,
      reason: baseline === void 0 ? "initial" : "change"
    });
  }
  let claudeSessionId = deps.cache.get(host.agent);
  if (claudeSessionId === void 0) {
    const liveEvent = host.session.events.findLast((event) => event.type === "claude-code/session" && event.seq >= host.session.firstLiveSeq);
    if (liveEvent?.type === "claude-code/session") {
      claudeSessionId = liveEvent.data.sessionId;
    } else {
      const seedEvent = host.session.events.findLast((event) => event.type === "claude-code/session" && event.seq < host.session.firstLiveSeq);
      if (seedEvent?.type === "claude-code/session") {
        const seedLength = host.session.header.seedLength;
        const inheritedFromParent = host.session.header.parentSession !== void 0 && (seedLength === void 0 || seedEvent.seq < seedLength);
        if (inheritedFromParent) {
          try {
            const forked = await forkSession(seedEvent.data.sessionId);
            claudeSessionId = forked.sessionId;
          } catch (error) {
            logger.warn("forkSession(%s) failed; starting a fresh session: %s", seedEvent.data.sessionId, error instanceof Error ? error.message : String(error));
          }
        } else {
          claudeSessionId = seedEvent.data.sessionId;
          logger.debug("resuming restored claude code session: %s", claudeSessionId);
        }
      }
    }
    if (claudeSessionId !== void 0) deps.cache.set(host.agent, claudeSessionId);
  }
  const approval = host.ctx.get("approval");
  const userQuestions = host.ctx.get("userQuestions");
  const seedTasksEvent = host.session.events.findLast((event) => event.type === "claude-code/tasks");
  const seedTasks = seedTasksEvent?.type === "claude-code/tasks" ? seedTasksEvent.data.tasks : void 0;
  const todoTracker = createTodoTracker(seedTasks);
  const envOverlay = {
    ANTHROPIC_BASE_URL: deps.gatewayBaseURL,
    ANTHROPIC_CUSTOM_HEADERS: `x-dsh-provider: ${route.provider}`,
    CLAUDE_CODE_SUBAGENT_MODEL: "inherit"
  };
  const policy = host.ctx.get("sandboxPolicy")?.resolve({ session: host.session });
  const planMode = host.ctx.get("planMode");
  const planActive = planMode?.get(host.agent).active === true;
  const permissionOptions = permissionModeOf(planActive, policy?.mode);
  signal.throwIfAborted();
  const options = {
    persistSession: true,
    // 转发原始流事件（thinking_delta 等），使内核能把 Claude Code 的思考流投影
    // 为 DSH 的 assistant/chunk，UI 的 ReasoningRow 得以进入流式（running）态。
    includePartialMessages: true,
    // 转发子 agent 的完整消息（默认只转发 tool_use/tool_result）：文本与思考块
    // 经 parent_tool_use_id 归属后投影为 claude-code/agent-text，Agent 卡片得以
    // 展示子 agent 的嵌套叙述。
    forwardSubagentText: true,
    // 始终挂载默认本地插件目录（~/.dsh），使内核产物获得一致的扩展面。
    plugins: [{ type: "local", path: DEFAULT_PLUGIN_PATH }],
    ...policy === void 0 ? {} : { cwd: policy.workspaceRoot },
    ...permissionOptions,
    ...system.length === 0 ? {} : {
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: system
      }
    },
    // SDK 不会将 options.env 与 process.env 合并；展开它使 CLI 保留 PATH/HOME
    // 等变量，再用内核已解析的事实覆盖端点/密钥。代理网关持有真实凭据，因此
    // 环境里的 `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 被剥离——任何真实
    // 密钥都不该进入 SDK 子进程。
    env: {
      // Anthropic 客户端上的每个请求超时
      API_TIMEOUT_MS: "3000000",
      // 最大 API 重试次数
      CLAUDE_CODE_MAX_RETRIES: "15",
      // 它无限期重试容量错误
      CLAUDE_CODE_RETRY_WATCHDOG: "1",
      // 使用 run_in_background 启动的子代理的停滞监视程序
      // 在每个流事件上重置；在停滞时中止子代理，将任务标记为失败，并将错误与任何部分结果一起呈现给父级。不适用于同步子代理
      CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS: "3000000",
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: "9000000",
      CLAUDE_ENABLE_STREAM_WATCHDOG: "1",
      ...stripAmbientAnthropicAuth(process.env),
      ...envOverlay
    },
    // 关键防御：端点、路由头与占位 token 同时经 SDK 内联 settings（flag 层）
    // 注入。该层优先级高于用户 `~/.claude/settings.json` 的 `env` 块——cc-switch
    // 之类的工具会在那里改写 `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`，缺少
    // 这层覆盖时子进程会绕过本网关、直连用户本机代理（其占位 token 在上游直接
    // 403）。占位 token 仅满足 CLI"存在某个 token 才发请求"的前置检查；真实
    // 凭据仍只由网关持有，绝不进入子进程。
    settings: {
      env: {
        ...envOverlay,
        ANTHROPIC_AUTH_TOKEN: "dsh-gateway-managed"
      }
    },
    disallowedTools: ["WebSearch"],
    settingSources: ["user", "project", "local"],
    ...approval !== void 0 || userQuestions !== void 0 ? {
      canUseTool: async (toolName, _input, { signal: toolSignal, title, description }) => {
        if (userQuestions !== void 0 && toolName === "AskUserQuestion") {
          const outcome2 = await answerAskUserQuestion(userQuestions, host.agent, _input, toolSignal);
          if (outcome2 !== void 0) return outcome2;
          logger.debug("malformed AskUserQuestion input; denying tool call");
          return { behavior: "deny", message: "malformed AskUserQuestion input" };
        }
        if (approval === void 0) return { behavior: "deny", message: "approval unavailable" };
        const reason = title ?? description;
        const outcome = await approval.request({
          agent: host.agent,
          toolName,
          ...reason === void 0 ? {} : { reason },
          signal: toolSignal
        });
        if (outcome === "allowed-once") {
          logger.debug("tool approved: %s", toolName);
          return { behavior: "allow" };
        }
        if (outcome === "cancelled") {
          logger.debug("tool cancelled by user: %s", toolName);
          return { behavior: "deny", message: "cancelled", interrupt: true };
        }
        logger.debug("tool denied (%s): %s", outcome, toolName);
        return { behavior: "deny", message: outcome === "unavailable" ? "approval unavailable" : "rejected by user" };
      }
    } : {}
  };
  if (claudeSessionId !== void 0) options.resume = claudeSessionId;
  if (route.model.length > 0) options.model = route.model;
  const effort = route.reasoningEffort === void 0 ? void 0 : String(route.reasoningEffort);
  if (effort === "off") {
    options.thinking = { type: "disabled" };
  } else if (effort !== void 0) {
    if (SDK_EFFORT_LEVELS.has(effort)) {
      options.effort = effort;
      options.thinking = { type: "adaptive" };
    } else {
      logger.warn("effort %s is outside the SDK vocabulary; the provider default applies", effort);
    }
  }
  logger.debug("launching sdk query: model=%s resume=%s plan=%s sandbox=%s workspace=%s", options.model ?? "(sdk default)", claudeSessionId ?? "(new session)", String(planActive), policy?.mode ?? "(none)", options.cwd ?? "(inherit)");
  const q = claudeQuery({ prompt, options });
  let step = 1;
  host.setStep(step);
  host.session.append("step/start", { turn, step });
  for (const message of decision.claimed) {
    host.session.append("user/message", message, { surfaceOp: "append" });
  }
  let endReason = { kind: "completed" };
  let stepOpen = true;
  const subCalls = /* @__PURE__ */ new Map();
  const taskTracker = { calls: /* @__PURE__ */ new Map(), unsettled: /* @__PURE__ */ new Map() };
  const mainCallNames = /* @__PURE__ */ new Map();
  try {
    for await (const message of q) {
      signal.throwIfAborted();
      if (message.type === "stream_event") {
        const chunks = projectStreamEvent(message.event);
        if (chunks.length > 0 && !stepOpen) {
          step += 1;
          host.setStep(step);
          host.session.append("step/start", { turn, step });
          stepOpen = true;
        }
        for (const chunk of chunks) {
          host.session.append("assistant/chunk", { turn, step, chunk });
        }
      } else if (message.type === "assistant") {
        const parentToolUseId = message.parent_tool_use_id;
        if (parentToolUseId !== void 0 && parentToolUseId !== null) {
          projectSubagentAssistant(host, subCalls, parentToolUseId, message.message.content);
          continue;
        }
        if (!stepOpen) {
          step += 1;
          host.setStep(step);
          host.session.append("step/start", { turn, step });
          stepOpen = true;
        }
        const { blocks, toolCalls } = projectAssistant(message.message.content);
        const usage = toTokenUsage(message.message.usage);
        host.session.append(
          "assistant/message",
          {
            turn,
            step,
            message: createAssistantMessage2({
              content: blocks,
              source: { provider: route.provider, model: route.model }
            }),
            ...usage === void 0 ? {} : { usage }
          },
          { surfaceOp: "append", sourceEventSeqs: [] }
        );
        for (const call of toolCalls) {
          host.session.append("tool/call", { turn, step, callId: call.id, name: call.name, arguments: call.arguments });
          mainCallNames.set(String(call.id), call.name);
          applyTodoToolUse(host, todoTracker, call.id, call.name, parseToolArguments(call.arguments));
        }
        if (toolCalls.length === 0) {
          host.session.append("step/end", { turn, step });
          stepOpen = false;
        }
      } else if (message.type === "user") {
        const parentToolUseId = message.parent_tool_use_id;
        if (parentToolUseId !== void 0 && parentToolUseId !== null) {
          projectSubagentUser(host, subCalls, parentToolUseId, message.message.content);
          continue;
        }
        for (const result of projectToolResults(message.message.content)) {
          const callName = mainCallNames.get(String(result.toolUseId));
          const meta = (callName === "Agent" || callName === "Task") && message.tool_use_result !== void 0 ? message.tool_use_result : void 0;
          host.session.append(
            "tool/result",
            {
              turn,
              step,
              message: createToolResultMessage2({
                callId: result.toolUseId,
                content: result.content,
                isError: result.isError
              }),
              ...meta === void 0 ? {} : { meta }
            },
            { surfaceOp: "append" }
          );
          applyTodoToolResult(host, todoTracker, result.toolUseId, result.content, message.tool_use_result);
        }
        if (stepOpen) {
          host.session.append("step/end", { turn, step });
          stepOpen = false;
        }
      } else if (message.type === "result") {
        if (claudeSessionId !== message.session_id) {
          claudeSessionId = message.session_id;
          deps.cache.set(host.agent, message.session_id);
          host.session.append("claude-code/session", { sessionId: message.session_id });
          logger.debug("claude code session id recorded: %s", message.session_id);
        }
        endReason = message.subtype === "success" && !message.is_error ? { kind: "completed" } : { kind: "error", error: { message: message.subtype, code: "UNKNOWN" } };
        logger.info("turn finished: session=%s subtype=%s steps=%d durationMs=%d", host.session.id, message.subtype, step, Date.now() - turnStartedAt);
      } else if (message.type === "system") {
        const task = message;
        if (task.subtype === "task_started" || task.subtype === "task_notification") {
          logger.debug("subagent task %s: task=%s", task.subtype, task.task_id);
        }
        projectTaskSystemMessage(host, taskTracker, task);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      logger.debug("turn aborted (session=%s)", host.session.id);
    } else {
      logger.error("sdk query failed: session=%s model=%s\n%s", host.session.id, route.model, error instanceof Error ? error.stack ?? error.message : String(error));
    }
    throw error;
  } finally {
    for (const [taskId, callId] of taskTracker.unsettled) {
      host.session.append("claude-code/agent-end", { callId, taskId, status: "stopped" });
    }
    taskTracker.unsettled.clear();
    if (stepOpen) {
      host.session.append("step/end", { turn, step });
    }
    try {
      q.close();
    } catch {
    }
  }
  return { endReason, stop: false };
}

// src/host/kernel.ts
function applyKernelClaim(ctx, config) {
  const logger = ctx.logger("claude-code");
  const cache = /* @__PURE__ */ new WeakMap();
  ctx.on(TURN_DRIVER_EVENT, async (payload, next) => {
    if (config.mode === "off") {
      logger.debug("mode is off; turn passes to the native loop");
      return next();
    }
    const kernel = resolveSessionKernel(payload.host.session) ?? ctx.agentDefaultKernel.currentSelection();
    if (kernel !== "claude-code") {
      logger.debug("session kernel is %s; turn passes to the native loop", kernel);
      return next();
    }
    const gatewayBaseURL = config.gatewayBaseURL ?? `http://127.0.0.1:${ctx.webServer.port}/api`;
    if (config.gatewayBaseURL === void 0 && !Number.isInteger(ctx.webServer.port)) {
      logger.error("webServer has no listening port (port=%s) and no gatewayBaseURL is configured", String(ctx.webServer.port));
      throw new Error("dsh-claude-code-agent: webServer has no listening port and no gatewayBaseURL is configured");
    }
    logger.debug("claiming turn-driver for session=%s", payload.host.session.id);
    return (host, decision) => runClaudeCodeTurn(host, decision, { ctx, cache, gatewayBaseURL });
  });
}

// src/host/gateway.ts
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { resolveProfiles } from "@deepseek-ai/dsh-llm-pi-ai/config";
import { settingsNamespace as settingsNamespace3 } from "@deepseek-ai/dsh-settings";

// src/host/convert/request.ts
var ConversionError = class extends Error {
};
function replayUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
}
function toSystemPrompt(system, degrade) {
  if (system === void 0) return void 0;
  if (typeof system === "string") return system;
  if (system.some((block) => block.cache_control !== void 0)) {
    degrade.push({ field: "system.cache_control", reason: "\u7F13\u5B58\u65AD\u70B9\u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
  }
  return system.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}
function toImageContent(block, model, degrade) {
  const source = block.source;
  if (source?.type === "base64" && typeof source.data === "string" && model.input.includes("image")) {
    return { type: "image", data: source.data, mimeType: source.media_type ?? "image/png" };
  }
  degrade.push({
    field: "image",
    reason: source?.type === "base64" ? `\u6A21\u578B ${model.id} \u4E0D\u63A5\u53D7\u56FE\u7247\u8F93\u5165\uFF0C\u5DF2\u4E22\u5F03` : "\u4EC5\u652F\u6301 base64 \u56FE\u7247\uFF0C\u5DF2\u4E22\u5F03"
  });
  return void 0;
}
function toToolResult(block, toolNames, model, degrade) {
  const raw = block.content;
  const parts = typeof raw === "string" ? [{ type: "text", text: raw }] : Array.isArray(raw) ? raw : [];
  const content = [];
  for (const part of parts) {
    if (part.type === "text") content.push({ type: "text", text: part.text ?? "" });
    else if (part.type === "image") {
      const image = toImageContent(part, model, degrade);
      if (image !== void 0) content.push(image);
    } else {
      throw new ConversionError(`unsupported tool_result content block type "${part.type}"`);
    }
  }
  return {
    role: "toolResult",
    toolCallId: block.tool_use_id ?? "",
    toolName: toolNames.get(block.tool_use_id ?? "") ?? "",
    content,
    isError: block.is_error === true,
    timestamp: Date.now()
  };
}
function toTools(body, degrade) {
  if (body.tools === void 0) return void 0;
  return body.tools.map((tool) => {
    if (tool.cache_control !== void 0) {
      degrade.push({ field: "tools.cache_control", reason: "\u5DE5\u5177\u5B9A\u4E49\u4E0A\u7684\u7F13\u5B58\u65AD\u70B9\u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
    }
    return {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.input_schema ?? { type: "object", properties: {} }
    };
  });
}
function toPiRequest(body, model) {
  if (!Array.isArray(body.messages)) throw new ConversionError("missing messages array");
  const degrade = [];
  if (body.metadata !== void 0) {
    degrade.push({ field: "metadata", reason: "metadata \u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
  }
  const toolNames = /* @__PURE__ */ new Map();
  const messages = [];
  for (const message of body.messages) {
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (message.role === "user") {
      let parts = [];
      const flushUser = () => {
        if (parts.length === 0) return;
        messages.push({ role: "user", content: parts, timestamp: Date.now() });
        parts = [];
      };
      for (const block of blocks) {
        if (block.cache_control !== void 0) {
          degrade.push({ field: "messages.cache_control", reason: "\u7F13\u5B58\u65AD\u70B9\u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
        }
        switch (block.type) {
          case "text":
            parts.push({ type: "text", text: block.text ?? "" });
            break;
          case "image": {
            const image = toImageContent(block, model, degrade);
            if (image !== void 0) parts.push(image);
            break;
          }
          case "tool_result":
            flushUser();
            messages.push(toToolResult(block, toolNames, model, degrade));
            break;
          default:
            throw new ConversionError(`unsupported user content block type "${block.type}"`);
        }
      }
      flushUser();
    } else if (message.role === "assistant") {
      const content = [];
      for (const block of blocks) {
        if (block.cache_control !== void 0) {
          degrade.push({ field: "messages.cache_control", reason: "\u7F13\u5B58\u65AD\u70B9\u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
        }
        switch (block.type) {
          case "text":
            content.push({ type: "text", text: block.text ?? "" });
            break;
          case "thinking":
            if (typeof block.signature === "string" && block.signature.length > 0) {
              content.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature });
            } else {
              degrade.push({ field: "thinking", reason: "\u65E0\u7B7E\u540D\u7684\u5386\u53F2 thinking \u5757\u5BF9\u975E anthropic \u4E0A\u6E38\u4E0D\u53EF\u7528\uFF0C\u5DF2\u4E22\u5F03" });
            }
            break;
          case "redacted_thinking":
            content.push({ type: "thinking", thinking: "", redacted: true, thinkingSignature: block.data ?? "" });
            break;
          case "tool_use": {
            const name2 = block.name ?? "";
            if (block.id !== void 0) toolNames.set(block.id, name2);
            content.push({ type: "toolCall", id: block.id ?? "", name: name2, arguments: block.input ?? {} });
            break;
          }
          default:
            throw new ConversionError(`unsupported assistant content block type "${block.type}"`);
        }
      }
      const replay = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: replayUsage(),
        stopReason: "stop",
        timestamp: Date.now()
      };
      messages.push(replay);
    } else {
      throw new ConversionError(`unsupported message role "${String(message.role)}"`);
    }
  }
  const systemPrompt = toSystemPrompt(body.system, degrade);
  const tools = toTools(body, degrade);
  return {
    context: {
      ...systemPrompt === void 0 ? {} : { systemPrompt },
      messages,
      ...tools === void 0 ? {} : { tools }
    },
    options: toOptions(body, model, degrade),
    degrade
  };
}
function pickReasoning(map) {
  if (map === void 0) return "high";
  for (const level of ["high", "medium", "low"]) {
    if (map[level] !== null) return level;
  }
  return void 0;
}
function toToolChoice(choice) {
  switch (choice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "any":
      return "required";
    case "tool":
      return { type: "function", function: { name: choice.name ?? "" } };
  }
}
function toOptions(body, model, degrade) {
  const options = {
    maxTokens: body.max_tokens ?? 4096,
    cacheRetention: "short"
  };
  if (body.temperature !== void 0) options.temperature = body.temperature;
  if (body.top_p !== void 0) {
    degrade.push({ field: "top_p", reason: "pi-ai \u4E0D\u900F\u4F20 top_p\uFF0C\u5DF2\u4E22\u5F03" });
  }
  if (body.stop_sequences !== void 0) {
    degrade.push({ field: "stop_sequences", reason: "pi-ai \u4E0D\u900F\u4F20 stop_sequences\uFF0C\u5DF2\u4E22\u5F03" });
  }
  if (body.thinking?.type === "enabled") {
    const reasoning = pickReasoning(model.thinkingLevelMap);
    if (reasoning === void 0) {
      degrade.push({ field: "thinking", reason: "\u8BE5\u8DEF\u7531\u4E0D\u652F\u6301 thinking\uFF0C\u5DF2\u4E22\u5F03" });
    } else {
      options.reasoning = reasoning;
      if (body.thinking.budget_tokens !== void 0) {
        degrade.push({ field: "thinking.budget_tokens", reason: "\u6620\u5C04\u4E3A effort \u6863\u4F4D\uFF0C\u9884\u7B97\u7C92\u5EA6\u4E22\u5931" });
      }
    }
  }
  if (body.tool_choice !== void 0) {
    if (model.api === "openai-completions") {
      ;
      options.toolChoice = toToolChoice(body.tool_choice);
    } else {
      degrade.push({ field: "tool_choice", reason: `\u4EC5 openai-completions \u8DEF\u7531\u652F\u6301\u6620\u5C04\uFF0C${model.api} \u5DF2\u4E22\u5F03` });
    }
  }
  return options;
}

// src/host/convert/respond.ts
function mapStopReason(reason) {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "toolUse":
      return "tool_use";
    default:
      return "end_turn";
  }
}
function mapUsage(usage) {
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    ...usage.cacheRead > 0 ? { cache_read_input_tokens: usage.cacheRead } : {},
    ...usage.cacheWrite > 0 ? { cache_creation_input_tokens: usage.cacheWrite } : {}
  };
}
function frame(name2, data) {
  return `event: ${name2}
data: ${JSON.stringify(data)}

`;
}
async function* toAnthropicSseFrames(events, model) {
  const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
  let started = false;
  const ensureStart = function* () {
    if (started) return;
    started = true;
    yield frame("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    });
  };
  for await (const event of events) {
    yield* ensureStart();
    switch (event.type) {
      case "start":
        break;
      case "text_start":
        yield frame("content_block_start", { type: "content_block_start", index: event.contentIndex, content_block: { type: "text", text: "" } });
        break;
      case "text_delta":
        yield frame("content_block_delta", { type: "content_block_delta", index: event.contentIndex, delta: { type: "text_delta", text: event.delta } });
        break;
      case "text_end":
        yield frame("content_block_stop", { type: "content_block_stop", index: event.contentIndex });
        break;
      case "thinking_start":
        yield frame("content_block_start", { type: "content_block_start", index: event.contentIndex, content_block: { type: "thinking", thinking: "" } });
        break;
      case "thinking_delta":
        yield frame("content_block_delta", { type: "content_block_delta", index: event.contentIndex, delta: { type: "thinking_delta", thinking: event.delta } });
        break;
      case "thinking_end":
        yield frame("content_block_stop", { type: "content_block_stop", index: event.contentIndex });
        break;
      case "toolcall_start": {
        const block = event.partial.content[event.contentIndex];
        const toolCall = block?.type === "toolCall" ? block : void 0;
        yield frame("content_block_start", {
          type: "content_block_start",
          index: event.contentIndex,
          content_block: { type: "tool_use", id: toolCall?.id ?? "", name: toolCall?.name ?? "", input: {} }
        });
        break;
      }
      case "toolcall_delta":
        yield frame("content_block_delta", { type: "content_block_delta", index: event.contentIndex, delta: { type: "input_json_delta", partial_json: event.delta } });
        break;
      case "toolcall_end":
        yield frame("content_block_stop", { type: "content_block_stop", index: event.contentIndex });
        break;
      case "done":
        yield frame("message_delta", {
          type: "message_delta",
          delta: { stop_reason: mapStopReason(event.reason), stop_sequence: null },
          usage: mapUsage(event.message.usage)
        });
        yield frame("message_stop", { type: "message_stop" });
        return;
      case "error":
        yield frame("error", { type: "error", error: { type: "api_error", message: event.error.errorMessage ?? `upstream stream ${event.reason}` } });
        return;
    }
  }
  yield frame("error", { type: "error", error: { type: "api_error", message: "upstream stream ended without a terminal event" } });
}
function toAnthropicSse(events, model) {
  const encoder = new TextEncoder();
  const frames = toAnthropicSseFrames(events, model);
  return new ReadableStream({
    async start(controller) {
      try {
        for await (const item of frames) controller.enqueue(encoder.encode(item));
      } catch (error) {
        controller.enqueue(encoder.encode(frame("error", {
          type: "error",
          error: { type: "api_error", message: error instanceof Error ? error.message : String(error) }
        })));
      } finally {
        controller.close();
      }
    },
    async cancel() {
      await frames.return(void 0);
    }
  });
}
var UpstreamError = class extends Error {
};
async function collectMessage(events) {
  for await (const event of events) {
    if (event.type === "done") return event.message;
    if (event.type === "error") throw new UpstreamError(event.error.errorMessage ?? `upstream stream ${event.reason}`);
  }
  throw new UpstreamError("upstream stream ended without a terminal event");
}
function toAnthropicMessage(message, model) {
  return {
    id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model,
    content: message.content.map((block) => {
      switch (block.type) {
        case "text":
          return { type: "text", text: block.text };
        case "thinking":
          return { type: "thinking", thinking: block.thinking };
        case "toolCall":
          return { type: "tool_use", id: block.id, name: block.name, input: block.arguments };
      }
    }),
    stop_reason: mapStopReason(message.stopReason),
    stop_sequence: null,
    usage: mapUsage(message.usage)
  };
}

// src/host/gateway.ts
var PROVIDER_HEADER = "x-dsh-provider";
var ANTHROPIC_MESSAGES_API = "anthropic-messages";
function resolveConnection(profiles, provider, model) {
  const profile = profiles.get(provider);
  if (profile === void 0) return void 0;
  const resolved = profile.piProvider.getModels().find((entry) => entry.id === model);
  if (resolved === void 0) return void 0;
  const baseURL = resolved.baseUrl;
  if (!baseURL) return void 0;
  return {
    baseURL,
    ...profile.apiKeyEnv === void 0 ? {} : { apiKeyEnv: String(profile.apiKeyEnv) },
    api: resolved.api,
    profile,
    model: resolved
  };
}
async function resolveApiKey(ctx, apiKeyEnv) {
  if (apiKeyEnv === void 0 || apiKeyEnv.length === 0) return void 0;
  const credentials = ctx.get("credentials");
  if (credentials !== void 0) {
    const hit = await credentials.resolve(credentialRef(apiKeyEnv));
    if (hit !== void 0 && hit.value.length > 0) return hit.value;
  }
  const ambient = process.env[apiKeyEnv];
  if (ambient !== void 0 && ambient.length > 0) return ambient;
  return void 0;
}
function upstreamMessagesUrl(baseURL) {
  const base = baseURL.replace(/\/+$/, "");
  return /\/v1$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
}
function createMessagesGateway(ctx, deps) {
  const stream = deps?.stream ?? ((profile, model, context, options) => profile.piProvider.streamSimple(model, context, options));
  const logger = ctx.logger("gateway");
  const warn = deps?.warn ?? ((message) => {
    logger.warn(message);
  });
  return async (request) => {
    if (request.method !== "POST") {
      logger.debug("rejected %s request; only POST is served", request.method);
      return new Response("method not allowed", { status: 405 });
    }
    const provider = request.headers.get(PROVIDER_HEADER);
    if (provider === null || provider.length === 0) {
      logger.debug("rejected request without %s header", PROVIDER_HEADER);
      return new Response(`missing ${PROVIDER_HEADER} header`, { status: 400 });
    }
    const settings = ctx.get("settings");
    const raw = settings?.get(settingsNamespace3("llm-pi-ai"));
    const profiles = raw === void 0 ? void 0 : resolveProfiles(raw.providers);
    let body;
    try {
      body = await request.json();
    } catch {
      logger.debug("rejected malformed JSON body");
      return new Response("invalid JSON body", { status: 400 });
    }
    const model = body?.model;
    if (typeof model !== "string" || model.length === 0) {
      logger.debug("rejected body without a model field");
      return new Response("missing model in request body", { status: 400 });
    }
    logger.info("serving request: provider=%s model=%s stream=%s", provider, model, String(body.stream !== false));
    const connection = profiles === void 0 ? void 0 : resolveConnection(profiles, provider, model);
    if (connection === void 0) {
      logger.warn("no connection facts for provider=%s model=%s; the claude-code kernel needs a resolvable llm-pi-ai route", provider, model);
      return new Response(
        `no connection facts for provider "${provider}" model "${model}"; the claude-code kernel needs an anthropic-messages route`,
        { status: 404 }
      );
    }
    const apiKey = await resolveApiKey(ctx, connection.apiKeyEnv);
    if (connection.apiKeyEnv !== void 0 && apiKey === void 0) {
      logger.warn("no API key for provider=%s (ref=%s); store it through the credentials service or export it in the launching environment", provider, connection.apiKeyEnv);
      return new Response(
        `no API key for provider "${provider}"; store ${connection.apiKeyEnv} through the credentials service or export it in the launching environment`,
        { status: 401 }
      );
    }
    if (connection.api !== ANTHROPIC_MESSAGES_API) {
      logger.debug("route api=%s; converting through pi-ai", connection.api);
      return convertUpstream(request, body, connection, apiKey, model, stream, warn, logger);
    }
    logger.debug("route api=%s; forwarding untouched", connection.api);
    const headers = new Headers(request.headers);
    headers.delete(PROVIDER_HEADER);
    if (apiKey !== void 0) {
      headers.set("authorization", `Bearer ${apiKey}`);
    }
    headers.set("user-agent", attributionHeaders()["user-agent"] ?? "deepseek-harness");
    const upstream = new Request(upstreamMessagesUrl(connection.baseURL), {
      method: request.method,
      headers,
      body: JSON.stringify(body)
    });
    const startedAt = Date.now();
    const upstreamResponse = await fetch(upstream, { signal: request.signal });
    logger.info("upstream %s responded %s in %dms", upstream.url, upstreamResponse.status, Date.now() - startedAt);
    return upstreamResponse;
  };
}
function withStreamTiming(events, logger, provider, model) {
  const startedAt = Date.now();
  return (async function* () {
    try {
      for await (const event of events) yield event;
    } catch (error) {
      logger.error("%s/%s stream failed: %s", provider, model, error instanceof Error ? error.stack ?? error.message : String(error));
      throw error;
    } finally {
      logger.info("%s/%s stream settled in %dms", provider, model, Date.now() - startedAt);
    }
  })();
}
async function convertUpstream(request, body, connection, apiKey, model, stream, warn, logger) {
  let piRequest;
  try {
    piRequest = toPiRequest(body, connection.model);
  } catch (error) {
    if (error instanceof ConversionError) {
      logger.warn("cannot convert request for %s: %s", connection.model.api, error.message);
      return new Response(`cannot convert request for ${connection.model.api}: ${error.message}`, { status: 400 });
    }
    throw error;
  }
  const fields = piRequest.degrade.map((item) => item.field);
  const betas = request.headers.get("anthropic-beta");
  if (betas !== null && betas.length > 0) fields.push("anthropic-beta");
  if (fields.length > 0) {
    warn(`protocol conversion for ${connection.model.provider}/${model} degraded: ${fields.join(", ")}`);
  }
  const options = {
    ...piRequest.options,
    ...apiKey === void 0 ? {} : { apiKey },
    signal: request.signal
  };
  let events;
  try {
    events = stream(connection.profile, connection.model, piRequest.context, options);
  } catch (error) {
    logger.error("upstream stream setup failed for %s/%s: %s", connection.model.provider, model, error instanceof Error ? error.stack ?? error.message : String(error));
    return new Response(`upstream stream setup failed: ${error instanceof Error ? error.message : String(error)}`, { status: 502 });
  }
  if (body.stream === false) {
    const startedAt = Date.now();
    try {
      const message = await collectMessage(events);
      logger.info("%s/%s non-stream response assembled in %dms", connection.model.provider, model, Date.now() - startedAt);
      return Response.json(toAnthropicMessage(message, model));
    } catch (error) {
      if (error instanceof UpstreamError) {
        logger.error("%s/%s upstream failed: %s", connection.model.provider, model, error.message);
        return new Response(`upstream failed: ${error.message}`, { status: 502 });
      }
      throw error;
    }
  }
  return new Response(toAnthropicSse(withStreamTiming(events, logger, connection.model.provider, model), model), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }
  });
}

// src/host/bridge.ts
async function bridge(req, res, handler, maxBodyBytes, logger) {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [name2, value] of Object.entries(req.headers)) {
    if (value === void 0) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name2, item);
    } else {
      headers.append(name2, value);
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk;
    size += buf.length;
    if (size > maxBodyBytes) {
      logger?.warn("request body over limit (%d > %d bytes): %s %s", size, maxBodyBytes, method, url.pathname);
      res.writeHead(413);
      res.end("request body too large");
      return;
    }
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks);
  const canHaveBody = method !== "GET" && method !== "HEAD";
  const abort = new AbortController();
  let bodyReader;
  res.on("close", () => {
    abort.abort();
    void bodyReader?.cancel().catch(() => void 0);
  });
  const request = new Request(url, {
    method,
    headers,
    signal: abort.signal,
    ...canHaveBody && body.length > 0 ? { body } : {}
  });
  let response;
  try {
    response = await handler(request);
  } catch (error) {
    logger?.error("gateway handler failed: %s %s\n%s", method, url.pathname, error instanceof Error ? error.stack ?? error.message : String(error));
    throw error;
  }
  const responseHeaders = {};
  response.headers.forEach((value, name2) => {
    responseHeaders[name2] = value;
  });
  res.writeHead(response.status, responseHeaders);
  if (response.body === null) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  bodyReader = reader;
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    }
  } catch (error) {
    logger?.error("response pump failed: %s %s (status %d)\n%s", method, url.pathname, response.status, error instanceof Error ? error.stack ?? error.message : String(error));
    throw error;
  }
  res.end();
}

// src/host/fence.ts
var LOOPBACK_ADDRESSES = /* @__PURE__ */ new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
function isLoopbackRequest(req) {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? "")) return false;
  const host = req.headers.host;
  if (host === void 0) return false;
  const hostname = host.replace(/:\d+$/, "").replace(/^\[/, "").replace(/\]$/, "");
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

// src/host/session-vocabulary.ts
import { createRequire } from "module";
import { existsSync } from "fs";
import { dirname, join as join2 } from "path";
import { pathToFileURL } from "url";
var PLUGIN_SESSION_EVENT_TYPES = [
  "kernel/select",
  "claude-code/session",
  "claude-code/tasks",
  // subagent 投影（driver：嵌套执行树的进度/终态/叙述；log-only，不进模型上下文）
  "claude-code/agent-progress",
  "claude-code/agent-end",
  "claude-code/agent-text"
];
function registerInto(candidate) {
  const set = candidate?.KNOWN_SESSION_EVENT_TYPES;
  if (typeof set?.add !== "function") return false;
  for (const type of PLUGIN_SESSION_EVENT_TYPES) set.add(type);
  return true;
}
function catalogHrefs(manifest) {
  const dir = dirname(manifest);
  const hrefs = [pathToFileURL(join2(dir, "lib", "index.js")).href];
  const sourceEntry = join2(dir, "src", "index.ts");
  if (existsSync(sourceEntry)) hrefs.push(pathToFileURL(sourceEntry).href);
  return hrefs;
}
function knownTypesHrefs(req) {
  try {
    return catalogHrefs(req.resolve("@deepseek-ai/dsh-session/package.json"));
  } catch {
    return [];
  }
}
async function registerSessionVocabulary(ctx) {
  const logger = ctx.logger("dsh-claude-code-agent");
  const anchors = [createRequire(import.meta.url)];
  const baseUrl = ctx.root.baseUrl ?? ctx.baseUrl;
  if (typeof baseUrl === "string" && baseUrl.length > 0) {
    anchors.push(createRequire(new URL("dsh-claude-code-agent.noop.js", baseUrl)));
  }
  const seen = /* @__PURE__ */ new Set();
  let registered = 0;
  for (const anchor of anchors) {
    for (const href of knownTypesHrefs(anchor)) {
      if (seen.has(href)) continue;
      seen.add(href);
      try {
        if (registerInto(await import(href))) registered += 1;
      } catch {
      }
    }
  }
  if (registered === 0) {
    logger.warn("KNOWN_SESSION_EVENT_TYPES not found; sessions with kernel events may refuse to load after restart");
  } else {
    logger.debug("session event vocabulary registered (%d catalog module(s))", registered);
  }
}

// src/host/kernel-api.ts
var KERNEL_API_PREFIX = "/api/claude-code";
var KERNEL_ROUTE = /^\/sessions\/([^/]+)\/kernel$/;
function sessionHasHistory(session) {
  return session.events.some((event) => event.type === "user/message" || event.type === "turn/start");
}
function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("payload too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function isKernelId(value) {
  return value === "deepseek" || value === "claude-code";
}
function applyKernelApi(ctx) {
  const logger = ctx.logger("kernel-api");
  const handler = async (req, res) => {
    if (!isLoopbackRequest(req)) {
      logger.warn("rejected non-loopback request (remote=%s)", req.socket.remoteAddress ?? "unknown");
      sendJson(res, 403, { error: { code: "forbidden", message: "loopback only" } });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.startsWith(KERNEL_API_PREFIX) ? url.pathname.slice(KERNEL_API_PREFIX.length) : url.pathname;
    const match = KERNEL_ROUTE.exec(path);
    if (match === null) {
      logger.debug("unknown kernel api path: %s", url.pathname);
      sendJson(res, 404, { error: { code: "not-found", message: "unknown kernel api path" } });
      return;
    }
    const sessionId = decodeURIComponent(match[1]);
    const agent = ctx.agents.get(sessionId);
    if (agent === void 0) {
      logger.debug("session %s is not live", sessionId);
      sendJson(res, 404, { error: { code: "session-not-found", message: `session "${sessionId}" is not live` } });
      return;
    }
    logger.info("request: %s session=%s", req.method, sessionId);
    if (req.method === "GET") {
      const current = resolveSessionKernel(agent.session) ?? ctx.agentDefaultKernel.currentSelection();
      sendJson(res, 200, { current });
      return;
    }
    if (req.method === "PUT") {
      let body;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024));
      } catch {
        logger.debug("rejected malformed JSON body (session=%s)", sessionId);
        sendJson(res, 400, { error: { code: "bad-request", message: "invalid JSON body" } });
        return;
      }
      const kernel = body.kernel;
      if (!isKernelId(kernel)) {
        logger.debug("rejected invalid kernel id (session=%s)", sessionId);
        sendJson(res, 400, { error: { code: "bad-request", message: 'kernel must be "deepseek" or "claude-code"' } });
        return;
      }
      if (sessionHasHistory(agent.session)) {
        logger.warn("kernel switch rejected: session=%s has conversation history", sessionId);
        sendJson(res, 409, {
          error: { code: "kernel-switch-unavailable", message: `session "${sessionId}" has conversation history; its kernel is fixed` }
        });
        return;
      }
      agent.session.append("kernel/select", { kernel });
      logger.info("kernel switched: session=%s kernel=%s", sessionId, kernel);
      sendJson(res, 200, { current: kernel });
      return;
    }
    logger.debug("rejected %s; only GET or PUT", req.method);
    sendJson(res, 405, { error: { code: "method-not-allowed", message: "GET or PUT" } });
  };
  ctx.effect(
    () => ctx.webServer.register({ kind: "prefix", path: KERNEL_API_PREFIX, handler }),
    "dsh-claude-code-agent: kernel api route"
  );
}

// src/host/index.ts
var name = "dsh-claude-code-agent";
var inject = ["llm", "webServer", "agents", "sessions", "tools", "systemPrompt"];
var Config = z3.object({
  mode: z3.union(["auto", "off"]).default("auto"),
  gatewayBaseURL: z3.string(),
  gatewayPath: z3.string().default("/api/v1/messages"),
  maxRequestBodyBytes: z3.natural().min(1).default(8 * 1024 * 1024),
  defaultKernel: z3.union(["deepseek", "claude-code"]),
  agentLoop: z3.any()
});
async function apply(ctx, config) {
  await registerSessionVocabulary(ctx);
  provideDefaultKernel(ctx, config.defaultKernel);
  ctx.plugin(AgentLoop, config.agentLoop ?? { agents: [] });
  applyKernelClaim(ctx, { mode: config.mode ?? "auto", gatewayBaseURL: config.gatewayBaseURL });
  applyKernelApi(ctx);
  const path = config.gatewayPath ?? "/api/v1/messages";
  const maxRequestBodyBytes = config.maxRequestBodyBytes ?? 8 * 1024 * 1024;
  const gateway = createMessagesGateway(ctx);
  const handler = async (req, res) => {
    if (!isLoopbackRequest(req)) {
      ctx.logger("gateway").warn("rejected non-loopback request (remote=%s host=%s)", req.socket.remoteAddress ?? "unknown", req.headers.host ?? "none");
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    await bridge(req, res, gateway, maxRequestBodyBytes, ctx.logger("gateway"));
  };
  ctx.effect(
    () => ctx.webServer.register({ kind: "prefix", path, handler }),
    "dsh-claude-code-agent: /api/v1/messages route"
  );
  ctx.logger("dsh-claude-code-agent").info("plugin ready: mode=%s gatewayPath=%s defaultKernel=%s", config.mode ?? "auto", path, config.defaultKernel ?? "deepseek");
}
export {
  Config,
  apply,
  inject,
  name
};
