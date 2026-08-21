import { defineConfig } from 'vitest/config'

// node_modules 中的 harness 包携带 CSS-module 导入；把它们内联进 vitest 的
// 转换管线，使其默认的 CSS 桩生效，而非 node 的 ESM loader 拒绝 .css 扩展名。
export default defineConfig({
  test: {
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
