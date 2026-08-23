window.__ModuleLoader__.load({
  id: "dsh-claude-code-agent",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

// src/client/index.ts
var client_exports = {};
__export(client_exports, {
  AGENT_RUN_KIND: () => AGENT_RUN_KIND,
  AgentRunCard: () => AgentRunCard,
  agentRunDefinition: () => agentRunDefinition,
  agentRunNodeKey: () => agentRunNodeKey,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);

// src/client/AgentRunCard.tsx
var import_react = require("react");
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");

// src/client/agent-run-definition.ts
var AGENT_RUN_KIND = "claude-code-agent-run";
function agentRunNodeKey(callId) {
  return `${AGENT_RUN_KIND.length}:${AGENT_RUN_KIND}${callId}`;
}
function parseArguments(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function stringField(args, key) {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
var agentRunDefinition = {
  kind: AGENT_RUN_KIND,
  target: "chat",
  /** 事件匹配：主线 Agent/Task 调用开启节点，agent-* 事件更新同一节点。 */
  match: (event) => {
    if (event.type === "tool/call" && (event.data.name === "Agent" || event.data.name === "Task")) {
      return { id: String(event.data.callId), role: "start" };
    }
    if (event.type === "claude-code/agent-progress" || event.type === "claude-code/agent-text" || event.type === "claude-code/agent-end") {
      return { id: event.data.callId, role: "update" };
    }
    return null;
  },
  /** start：从 Agent/Task 调用参数解析 description/prompt/subagent_type 种子状态。 */
  start: (_context, match) => {
    if (match.event.type !== "tool/call") throw new Error("agent-run start requires tool/call");
    const args = parseArguments(match.event.data.arguments);
    return {
      toolName: match.event.data.name,
      description: stringField(args, "description") ?? "",
      ...stringField(args, "prompt") === void 0 ? {} : { prompt: stringField(args, "prompt") },
      ...stringField(args, "subagent_type") === void 0 ? {} : { subagentType: stringField(args, "subagent_type") },
      status: "running",
      texts: []
    };
  },
  /** update：progress 刷新指标、text 追加叙述、end 落定终态（均 latest-wins）。 */
  update: (context, match) => {
    const state = context.state;
    const event = match.event;
    if (event.type === "claude-code/agent-progress") {
      const data = event.data;
      return {
        ...state,
        progress: {
          totalTokens: data.totalTokens,
          toolUses: data.toolUses,
          durationMs: data.durationMs,
          ...data.lastToolName === void 0 ? {} : { lastToolName: data.lastToolName }
        },
        ...data.summary === void 0 ? {} : { summary: data.summary }
      };
    }
    if (event.type === "claude-code/agent-text") {
      return { ...state, texts: [...state.texts, ...event.data.blocks] };
    }
    if (event.type === "claude-code/agent-end") {
      const data = event.data;
      const totals = data.totalTokens === void 0 || data.toolUses === void 0 || data.durationMs === void 0 ? state.progress : {
        totalTokens: data.totalTokens,
        toolUses: data.toolUses,
        durationMs: data.durationMs
      };
      return {
        ...state,
        status: data.status,
        ...data.summary === void 0 ? {} : { summary: data.summary },
        ...totals === void 0 ? {} : { progress: totals }
      };
    }
    return state;
  },
  /** buildViewNode：产出 hidden Chat 节点（key 即卡片查询用的 agentRunNodeKey）。 */
  buildViewNode: (context) => {
    if (context.start === void 0) return null;
    return {
      key: context.key,
      kind: AGENT_RUN_KIND,
      id: context.id,
      target: "chat",
      anchorSeq: context.start.event.seq,
      location: context.start.location,
      visibility: "hidden",
      data: { callId: context.id, ...context.state }
    };
  }
};

// src/client/styles.ts
var STYLES = `
.dsh-cca-ks-root { position: relative; min-width: 0; }
.dsh-cca-ks-trigger {
  display: flex; align-items: center; gap: 4px;
  min-width: 0; max-width: 160px; height: 28px; padding: 0 8px;
  border: none; border-radius: 24px; outline: none; background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px; line-height: 20px; font-weight: 500; cursor: pointer;
}
.dsh-cca-ks-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-cca-ks-trigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-border-l3); }
.dsh-cca-ks-trigger:disabled { cursor: default; opacity: 0.5; }
.dsh-cca-ks-triggerLabel {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-cca-ks-menu {
  position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 20;
  display: flex; flex-direction: column;
  width: min(200px, calc(100vw - 32px)); padding: 4px;
  border: 1px solid var(--dsw-alias-border-inverted); border-radius: 12px;
  background: var(--dsw-specific-menu); box-shadow: var(--dsw-shadow-lv3);
  color: var(--dsw-alias-label-primary);
}
.dsh-cca-ks-option {
  display: flex; align-items: center; gap: 8px;
  width: 100%; min-height: 32px; padding: 4px 8px;
  border: none; border-radius: 10px; outline: none; background: transparent;
  color: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
}
.dsh-cca-ks-option:hover, .dsh-cca-ks-option:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-cca-ks-option:disabled { cursor: default; opacity: 0.5; }
.dsh-cca-ks-selected { background: transparent; }
.dsh-cca-ks-optionLabel {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-cca-ks-check {
  display: grid; place-items: center; flex: 0 0 18px;
  color: var(--dsw-alias-label-primary);
}

.dsh-cca-kr-row {
  display: flex; align-items: center; gap: 8px;
  padding: 16px 0; border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-cca-kr-rowText {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; padding-right: 48px;
}
.dsh-cca-kr-title {
  font-size: 14px; font-weight: 400; line-height: 22px; color: var(--dsw-alias-label-primary);
}
.dsh-cca-kr-desc {
  font-size: 12px; font-weight: 400; line-height: 18px; color: var(--dsw-alias-label-tertiary);
}
.dsh-cca-kr-selector {
  display: inline-flex; align-items: center; gap: 12px;
  height: 36px; padding: 0 14px;
  border: none; border-radius: 18px; background: var(--dsw-alias-bg-module-platform);
  font: inherit; font-size: 14px; line-height: 22px;
  color: var(--dsw-alias-label-primary); cursor: pointer;
}
.dsh-cca-kr-selector:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-cca-kr-selector:disabled { cursor: default; }
.dsh-cca-kr-chevron { flex: none; }

.dsh-cca-ar-root { display: flex; flex-direction: column; min-width: 0; }
.dsh-cca-ar-head {
  display: flex; align-items: center; gap: 6px;
  width: 100%; min-width: 0; padding: 4px 8px;
  border: none; border-radius: 8px; outline: none; background: transparent;
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px;
  text-align: left; cursor: pointer;
}
.dsh-cca-ar-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-cca-ar-head:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-border-l3); }
.dsh-cca-ar-title { flex: none; font-weight: 500; }
.dsh-cca-ar-summary {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
}
.dsh-cca-ar-status { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dsh-cca-ar-metrics {
  flex: none; margin-left: auto; font-size: 12px;
  color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums;
}
.dsh-cca-ar-chevron { flex: none; transition: transform 0.15s ease; }
.dsh-cca-ar-chevronOpen { flex: none; transform: rotate(180deg); transition: transform 0.15s ease; }
.dsh-cca-ar-body {
  display: flex; flex-direction: column; gap: 8px;
  padding: 4px 8px 8px 28px;
}
.dsh-cca-ar-metaRow {
  display: flex; align-items: center; gap: 8px;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary);
}
.dsh-cca-ar-section { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-cca-ar-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dsh-cca-ar-text {
  margin: 0; white-space: pre-wrap; word-break: break-word;
  font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary);
}
.dsh-cca-ar-reasoning {
  margin: 0; white-space: pre-wrap; word-break: break-word;
  font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary);
}
`;
var kernelSelectCss = {
  root: "dsh-cca-ks-root",
  trigger: "dsh-cca-ks-trigger",
  triggerLabel: "dsh-cca-ks-triggerLabel",
  menu: "dsh-cca-ks-menu",
  option: "dsh-cca-ks-option",
  selected: "dsh-cca-ks-selected",
  optionLabel: "dsh-cca-ks-optionLabel",
  check: "dsh-cca-ks-check"
};
var kernelRowCss = {
  row: "dsh-cca-kr-row",
  rowText: "dsh-cca-kr-rowText",
  title: "dsh-cca-kr-title",
  desc: "dsh-cca-kr-desc",
  selector: "dsh-cca-kr-selector",
  chevron: "dsh-cca-kr-chevron"
};
var agentRunCss = {
  root: "dsh-cca-ar-root",
  head: "dsh-cca-ar-head",
  title: "dsh-cca-ar-title",
  summary: "dsh-cca-ar-summary",
  status: "dsh-cca-ar-status",
  metrics: "dsh-cca-ar-metrics",
  chevron: "dsh-cca-ar-chevron",
  chevronOpen: "dsh-cca-ar-chevronOpen",
  body: "dsh-cca-ar-body",
  metaRow: "dsh-cca-ar-metaRow",
  section: "dsh-cca-ar-section",
  label: "dsh-cca-ar-label",
  text: "dsh-cca-ar-text",
  reasoning: "dsh-cca-ar-reasoning"
};

// src/client/AgentRunCard.tsx
var import_jsx_runtime = require("react/jsx-runtime");
function formatTokens(value) {
  const scaled = (next) => next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10);
  if (value < 1e3) return String(value);
  if (value < 1e6) return `${scaled(value / 1e3)}K`;
  return `${scaled(value / 1e6)}M`;
}
function formatDurationMs(ms) {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1e3);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds % 3600 / 60);
  const seconds = totalSeconds % 60;
  const mmss = `${minutes}:${String(seconds).padStart(2, "0")}`;
  return hours === 0 ? mmss : `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
function parseArguments2(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function resultText(block) {
  return block.content.filter((entry) => entry.type === "text").map((entry) => entry.text).join("\n");
}
function metaProgress(meta) {
  if (meta === void 0 || typeof meta.totalTokens !== "number" || typeof meta.totalToolUseCount !== "number" || typeof meta.totalDurationMs !== "number") return void 0;
  return { totalTokens: meta.totalTokens, toolUses: meta.totalToolUseCount, durationMs: meta.totalDurationMs };
}
var DOT_STATES = {
  running: "ongoing",
  completed: "done",
  failed: "error",
  stopped: "warning"
};
function AgentRunCard({ callId, toolName, block, useSession, t }) {
  const [open, setOpen] = (0, import_react.useState)(false);
  const runNode = useSession((snapshot) => snapshot.chat.nodes.get(agentRunNodeKey(callId)));
  const data = runNode?.data;
  const settled = "kind" in block ? block : void 0;
  const meta = settled?.meta;
  const isAsync = meta?.status === "async_launched" || meta?.status === "remote_launched";
  const argsRaw = "kind" in block ? block.call?.argsRaw ?? "" : block.argsRaw;
  const args = parseArguments2(argsRaw);
  const argDescription = typeof args.description === "string" && args.description.length > 0 ? args.description : void 0;
  const description = data?.description !== void 0 && data.description.length > 0 ? data.description : argDescription ?? toolName;
  const prompt = data?.prompt ?? (typeof args.prompt === "string" && args.prompt.length > 0 ? args.prompt : void 0);
  const subagentType = data?.subagentType ?? (typeof args.subagent_type === "string" && args.subagent_type.length > 0 ? args.subagent_type : void 0);
  const status = data !== void 0 && data.status !== "running" ? data.status : isAsync || settled === void 0 ? "running" : settled.error?.code === "interrupted" ? "stopped" : settled.isError ? "failed" : "completed";
  const progress = data?.progress ?? metaProgress(meta);
  const metrics = progress === void 0 ? void 0 : t("metrics", {
    tokens: formatTokens(progress.totalTokens),
    tools: progress.toolUses,
    duration: formatDurationMs(progress.durationMs)
  });
  const report = isAsync ? data?.summary : settled === void 0 ? void 0 : resultText(settled);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: agentRunCss.root, "data-agent-status": status, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
      "button",
      {
        type: "button",
        className: agentRunCss.head,
        "aria-expanded": open,
        "aria-label": `${t("title")} ${description}`,
        onClick: () => {
          setOpen((value) => !value);
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.StateDot, { state: DOT_STATES[status] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.IconAgentPresetOutline16, { size: 14 }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: agentRunCss.title, children: t("title") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: agentRunCss.summary, children: description }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: agentRunCss.status, children: t(`status.${status}`) }),
          metrics !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: agentRunCss.metrics, children: metrics }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.IconChevronDownOutline14, { className: open ? agentRunCss.chevronOpen : agentRunCss.chevron })
        ]
      }
    ),
    open && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: agentRunCss.body, children: [
      subagentType !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: agentRunCss.metaRow, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: agentRunCss.label, children: t("type") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: subagentType })
      ] }),
      prompt !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: agentRunCss.section, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: agentRunCss.label, children: t("prompt") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: agentRunCss.text, children: prompt })
      ] }),
      data !== void 0 && data.texts.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: agentRunCss.section, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: agentRunCss.label, children: t("narrative") }),
        data.texts.map((entry, index) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "p",
          {
            className: entry.type === "reasoning" ? agentRunCss.reasoning : agentRunCss.text,
            children: entry.type === "text" || entry.type === "reasoning" ? entry.text : ""
          },
          index
        ))
      ] }),
      report !== void 0 && report.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: agentRunCss.section, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: agentRunCss.label, children: t("report") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { className: agentRunCss.text, children: report })
      ] })
    ] })
  ] });
}

// src/client/KernelSelect.tsx
var import_react2 = require("react");
var import_dsh_client_ui_primitives2 = require("@deepseek-ai/dsh-client-ui-primitives");

// src/client/kernel-api.ts
var KernelApiRequestError = class extends Error {
  constructor(code, message) {
    super(message);
    __publicField(this, "code", code);
    this.name = "KernelApiRequestError";
  }
};
async function callKernelApi(url, init) {
  const res = await fetch(url, init);
  const body = await res.json();
  if (!res.ok) {
    throw new KernelApiRequestError(body.error?.code ?? "unknown", body.error?.message ?? `HTTP ${res.status}`);
  }
  return { current: body.current };
}
function getSessionKernel(sessionId) {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`);
}
function putSessionKernel(sessionId, kernel) {
  return callKernelApi(`/api/claude-code/sessions/${encodeURIComponent(sessionId)}/kernel`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kernel })
  });
}

// src/client/KernelSelect.tsx
var import_jsx_runtime2 = require("react/jsx-runtime");
var KERNELS = [
  { id: "deepseek", label: "DeepSeek" },
  { id: "claude-code", label: "Claude Code" }
];
function KernelSelect({ sessionId, useKernel, useSession, load }) {
  const [open, setOpen] = (0, import_react2.useState)(false);
  const [toast, setToast] = (0, import_react2.useState)(null);
  const toastSeq = (0, import_react2.useRef)(0);
  const rootRef = (0, import_react2.useRef)(null);
  const state = useKernel((snapshot) => snapshot);
  const current = state.current;
  const locked = !useSession((snapshot) => snapshot.blank);
  (0, import_react2.useEffect)(() => {
    void load(sessionId);
  }, [load, sessionId]);
  (0, import_react2.useEffect)(() => {
    if (!open) return;
    const closeOutside = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", closeOutside);
    return () => {
      document.removeEventListener("mousedown", closeOutside);
    };
  }, [open]);
  const canSwitch = !locked;
  const choose = (target) => {
    setOpen(false);
    if (target === current) return;
    void putSessionKernel(sessionId, target).then(() => {
      void load(sessionId);
    }).catch((error) => {
      toastSeq.current += 1;
      setToast({ seq: toastSeq.current, text: error instanceof Error ? error.message : String(error) });
    });
  };
  const label = KERNELS.find((k) => k.id === current)?.label ?? "\u5185\u6838";
  const lockHint = locked ? "\u4F1A\u8BDD\u5DF2\u6709\u5BF9\u8BDD\u8BB0\u5F55\uFF0C\u65E0\u6CD5\u5207\u6362\u5185\u6838" : void 0;
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { ref: rootRef, className: kernelSelectCss.root, children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
      "button",
      {
        type: "button",
        className: kernelSelectCss.trigger,
        "aria-haspopup": "menu",
        "aria-expanded": open,
        title: lockHint ?? label,
        disabled: !canSwitch,
        onClick: () => {
          if (!canSwitch) return;
          if (open) {
            setOpen(false);
            return;
          }
          setOpen(true);
          void load(sessionId);
        },
        children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: kernelSelectCss.triggerLabel, children: label })
      }
    ),
    open && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: kernelSelectCss.menu, role: "menu", "aria-label": "\u5185\u6838", children: KERNELS.map((kernel) => {
      const selected = kernel.id === current;
      const disabled = kernel.id !== current && !canSwitch;
      return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
        "button",
        {
          type: "button",
          role: "menuitemradio",
          "aria-checked": selected,
          className: selected ? `${kernelSelectCss.option} ${kernelSelectCss.selected}` : kernelSelectCss.option,
          disabled,
          onClick: () => {
            choose(kernel.id);
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: kernelSelectCss.optionLabel, children: kernel.label }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: kernelSelectCss.check, children: selected ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(import_dsh_client_ui_primitives2.IconCheckOutline16, {}) : null })
          ]
        },
        kernel.id
      );
    }) }),
    toast !== null && /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
      import_dsh_client_ui_primitives2.Toast,
      {
        text: toast.text,
        icon: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(import_dsh_client_ui_primitives2.IconWarningOutline16, {}),
        anchor: rootRef.current?.closest("[data-composer-card]") ?? null,
        onDone: () => {
          setToast(null);
        }
      },
      toast.seq
    )
  ] });
}

// src/client/KernelRow.tsx
var import_react3 = require("react");
var import_dsh_client_ui_primitives3 = require("@deepseek-ai/dsh-client-ui-primitives");
var import_jsx_runtime3 = require("react/jsx-runtime");
var KERNEL_OPTIONS = [
  { id: "deepseek", label: "DeepSeek" },
  { id: "claude-code", label: "Claude Code" }
];
function KernelRow({ load, select, useKernel, t }) {
  const state = useKernel((snapshot) => snapshot);
  const [open, setOpen] = (0, import_react3.useState)(false);
  const [busy, setBusy] = (0, import_react3.useState)(false);
  const [error, setError] = (0, import_react3.useState)(null);
  (0, import_react3.useEffect)(() => {
    void load();
  }, [load]);
  const current = state.current;
  const disabled = busy;
  const label = KERNEL_OPTIONS.find((o) => o.id === current)?.label ?? t("unavailable");
  const description = error ?? t("description");
  const choose = async (kernel) => {
    setOpen(false);
    if (kernel === current || busy) return;
    setBusy(true);
    setError(null);
    const failure = await select(kernel);
    setBusy(false);
    if (failure !== void 0) setError(failure);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: kernelRowCss.row, children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: kernelRowCss.rowText, children: [
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: kernelRowCss.title, children: t("title") }),
      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("div", { className: kernelRowCss.desc, role: error === null ? void 0 : "alert", children: description })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      import_dsh_client_ui_primitives3.Menu,
      {
        open,
        onClose: () => {
          setOpen(false);
        },
        items: KERNEL_OPTIONS.map((option) => ({ id: option.id, label: option.label })),
        selectedId: current,
        onSelect: (id) => {
          void choose(id);
        },
        align: "end",
        portal: true,
        anchor: /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
          "button",
          {
            type: "button",
            className: kernelRowCss.selector,
            "aria-haspopup": "menu",
            "aria-expanded": open,
            disabled,
            onClick: () => {
              setOpen((value) => !value);
            },
            children: [
              busy ? t("loading") : label,
              /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(import_dsh_client_ui_primitives3.IconChevronDownOutline14, { className: kernelRowCss.chevron })
            ]
          }
        )
      }
    )
  ] });
}

// src/client/locales.ts
var zh = {
  "title": "\u5185\u6838",
  "description": "\u9009\u62E9\u65B0\u4F1A\u8BDD\u7684\u9ED8\u8BA4\u5185\u6838",
  "loading": "\u52A0\u8F7D\u4E2D",
  "unavailable": "\u4E0D\u53EF\u7528"
};
var en = {
  "title": "Kernel",
  "description": "Default kernel for new sessions",
  "loading": "Loading\u2026",
  "unavailable": "Unavailable"
};
var zhAgent = {
  "title": "\u5B50\u4EE3\u7406",
  "status.running": "\u8FD0\u884C\u4E2D",
  "status.completed": "\u5DF2\u5B8C\u6210",
  "status.failed": "\u5931\u8D25",
  "status.stopped": "\u5DF2\u505C\u6B62",
  "metrics": "{tokens} tok \xB7 {tools} \u6B21\u8C03\u7528 \xB7 {duration}",
  "prompt": "\u4EFB\u52A1",
  "report": "\u62A5\u544A",
  "narrative": "\u8FC7\u7A0B",
  "type": "\u7C7B\u578B"
};
var enAgent = {
  "title": "Subagent",
  "status.running": "Running",
  "status.completed": "Completed",
  "status.failed": "Failed",
  "status.stopped": "Stopped",
  "metrics": "{tokens} tok \xB7 {tools} calls \xB7 {duration}",
  "prompt": "Task",
  "report": "Report",
  "narrative": "Narrative",
  "type": "Type"
};

// src/client/snapshot-store.ts
function createSnapshotStore(init) {
  let state = init;
  const listeners = /* @__PURE__ */ new Set();
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  return {
    getSnapshot: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    update(mutator) {
      const draft = structuredClone(state);
      mutator(draft);
      state = draft;
      notify();
    },
    set(next) {
      state = next;
      notify();
    }
  };
}

// src/client/kernel-settings-store.ts
function deriveKernelState(current) {
  return { current };
}
function createKernelSettingsStore() {
  return createSnapshotStore({ current: "deepseek" });
}
function accept(store, current) {
  store.set(deriveKernelState(current));
}

// src/client/index.ts
var inject = ["slots", "locale", "connection", "remote", "conversationEvents"];
function apply(ctx) {
  ctx.effect(() => {
    const tag = document.createElement("style");
    tag.setAttribute("data-plugin", "dsh-claude-code-agent");
    tag.textContent = STYLES;
    document.head.appendChild(tag);
    return () => {
      if (tag.parentNode !== null) tag.parentNode.removeChild(tag);
    };
  }, "dsh-claude-code-agent: styles");
  const connection = ctx.get("connection");
  const api = connection.api;
  const seatStore = createKernelSettingsStore();
  const seatLoad = async (sessionId) => {
    try {
      const { current } = await getSessionKernel(sessionId);
      accept(seatStore, current);
    } catch {
    }
  };
  const selectInjected = () => ({
    hooks: { kernel: seatStore },
    load: seatLoad
  });
  ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
    name: "conversation.input.right",
    id: "kernel-select",
    order: 0,
    inject: selectInjected
  }, KernelSelect));
  ctx.effect(() => ctx.locale.register("settings.kernel", { zh, en }), "ui-kernel-selection: settings row dictionaries");
  const settingsStore = createKernelSettingsStore();
  const settingsLoad = async () => {
    const { result } = await api.settings.describe({});
    if (!result.ok) return;
    const view = result.value.namespaces.find((ns) => ns.ns === "agent-default-kernel");
    const current = (view?.value ?? {}).kernel ?? "deepseek";
    accept(settingsStore, current);
  };
  const kernelInjected = () => ({
    hooks: { kernel: settingsStore },
    load: settingsLoad,
    // 默认内核是独立的设置段：写 agent-default-kernel，绝不触碰模型。
    select: async (kernel) => {
      let response;
      try {
        response = await api.settings.update({
          ns: "agent-default-kernel",
          patch: { kernel }
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      if (!response.result.ok) return response.result.error.message;
      await settingsLoad();
      return void 0;
    }
  });
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "kernel",
    order: -19,
    locale: "settings.kernel",
    inject: kernelInjected
  }, KernelRow));
  ctx.conversationEvents.register(agentRunDefinition);
  ctx.effect(() => ctx.locale.register("claude-code-agent", { zh: zhAgent, en: enAgent }), "dsh-claude-code-agent: agent card dictionaries");
  ctx.slots.inject("tool.call.toolview", function* () {
    yield ctx.slots.register({
      name: "tool.call.toolview",
      key: "Agent",
      locale: "claude-code-agent"
    }, AgentRunCard);
    yield ctx.slots.register({
      name: "tool.call.toolview",
      key: "Task",
      locale: "claude-code-agent"
    }, AgentRunCard);
  });
}

    return module.exports;
  },
});

