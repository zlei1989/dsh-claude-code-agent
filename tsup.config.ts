import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'tsup'

// 从 cwd 读取 manifest，而非 import.meta.url：tsup 会把此配置重新打包进
// 一个临时 .mjs 并从那里运行，因此 import.meta.url 指向临时文件而非此源。
// 在 `npm run build` 下 process.cwd() 是包根目录。
const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))

// 客户端 bundle 包裹层：每个 `dsh.client` 包的 `./client` 导出必须使用
// 的闭包工厂格式。浏览器 loader 从其模块表回答 require 请求（react、
// primitives 等），并把 `module.exports` 作为插件表面读取。
const CLIENT_BANNER = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
`
const CLIENT_FOOTER = `
    return module.exports;
  },
});
`

// 浏览器模块表能回答的唯一标识符（harness web shell 的平台单例）。
// 客户端导入的其余一切都被打包进 bundle。
const PLATFORM_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-web-react',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-schema-form',
]

export default defineConfig([
  // ---- 宿主端：打包 TS -> ESM；harness 包与 Claude Agent SDK 保持
  // external，在运行时从安装处解析。----
  {
    name: 'host',
    entry: { index: 'src/host/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    external: [/^@deepseek-ai\//, '@anthropic-ai/claude-agent-sdk'],
    noExternal: ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-turn-driver'],
    outExtension: () => ({ js: '.js' }),
    clean: true,
    sourcemap: false,
    dts: false,
  },
  // ---- 客户端端：打包 TS -> CJS，包裹在 loader 交接格式中 -------
  {
    name: 'client',
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    target: 'es2020',
    external: PLATFORM_EXTERNALS,
    outExtension: () => ({ js: '.js' }),
    clean: false,
    sourcemap: false,
    dts: false,
    banner: { js: CLIENT_BANNER },
    footer: { js: CLIENT_FOOTER },
    esbuildOptions: (options) => {
      options.jsx = 'automatic'
      // 包裹层提供局部 `var module`；静默 CJS-in-ESM 警告。
      options.logOverride = { 'commonjs-variable-in-esm': 'silent' }
    },
  },
])
