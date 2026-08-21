/**
 * 内核座位 + 设置行样式。CSS Modules 无法搭载单文件客户端 bundle，
 * 因此两个模块以一整张样式表存在于此处，经客户端 apply 中的
 * `<style data-plugin>` 标签注入；下面的映射保持组件的 `css.xxx`
 * 查找不变。规则是 fork 的 KernelSelect.module.css / KernelRow.module.css
 * 的逐字移植（类名已改）。
 */

/** 注入的样式表文本（两个组件共用）。 */
export const STYLES = `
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
`

/** KernelSelect 类名映射（替代 `./KernelSelect.module.css`）。 */
export const kernelSelectCss = {
  root: 'dsh-cca-ks-root',
  trigger: 'dsh-cca-ks-trigger',
  triggerLabel: 'dsh-cca-ks-triggerLabel',
  menu: 'dsh-cca-ks-menu',
  option: 'dsh-cca-ks-option',
  selected: 'dsh-cca-ks-selected',
  optionLabel: 'dsh-cca-ks-optionLabel',
  check: 'dsh-cca-ks-check',
} as const

/** KernelRow 类名映射（替代 `./KernelRow.module.css`）。 */
export const kernelRowCss = {
  row: 'dsh-cca-kr-row',
  rowText: 'dsh-cca-kr-rowText',
  title: 'dsh-cca-kr-title',
  desc: 'dsh-cca-kr-desc',
  selector: 'dsh-cca-kr-selector',
  chevron: 'dsh-cca-kr-chevron',
} as const

/** AgentRunCard 类名映射（替代 `./AgentRunCard.module.css`）。 */
export const agentRunCss = {
  root: 'dsh-cca-ar-root',
  head: 'dsh-cca-ar-head',
  title: 'dsh-cca-ar-title',
  summary: 'dsh-cca-ar-summary',
  status: 'dsh-cca-ar-status',
  metrics: 'dsh-cca-ar-metrics',
  chevron: 'dsh-cca-ar-chevron',
  chevronOpen: 'dsh-cca-ar-chevronOpen',
  body: 'dsh-cca-ar-body',
  metaRow: 'dsh-cca-ar-metaRow',
  section: 'dsh-cca-ar-section',
  label: 'dsh-cca-ar-label',
  text: 'dsh-cca-ar-text',
  reasoning: 'dsh-cca-ar-reasoning',
} as const
