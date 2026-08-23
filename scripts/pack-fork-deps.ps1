# 把 fork 的 seam 包（turn-driver、agent-loop、llm-pi-ai）打包到 .fork-deps/。
# agent-loop 构建携带 rc.8 基底上的 turn-driver seam；npm 无任何构建包含它。
# 要求 fork（已 rebase 到目标上游）已构建。
#
# fork checkout 路径：默认读 $env:DSH_FORK，否则用本机重建的 fork worktree
# （D:\Github\deepseek-harness-fork，fork-seam 分支 = 上游 tag + seam 提交；
# 原 fork 已丢失，由 upgrade-fork-deps.ps1 维护其 merge 上游与重建）。可用 -Fork 显式覆盖。
param(
  [string]$Fork = $env:DSH_FORK
)
$ErrorActionPreference = 'Stop'
if (-not $Fork) { $Fork = 'D:\Github\deepseek-harness-fork' }
$fork = $Fork
if (-not (Test-Path $fork)) { throw "fork checkout not found: $fork (set `$env:DSH_FORK or pass -Fork)" }
$out = Join-Path (Split-Path $PSScriptRoot -Parent) '.fork-deps'
New-Item -ItemType Directory -Force $out | Out-Null

# 跨模块同一性审计：vendored loop 运行时面对的是宿主解析的模块副本，
# 因此全局 Error 构造器之外不允许对 harness 类使用 `instanceof`。
$loopSrc = Join-Path $fork 'packages\core\agent-loop\src'
$violations = Get-ChildItem $loopSrc -Filter *.ts |
  Select-String -Pattern 'instanceof\s+(?!Error\b)[A-Za-z_$]'
if ($violations) {
  $violations | ForEach-Object { Write-Host "AUDIT FAIL: $($_.Path):$($_.LineNumber): $($_.Line.Trim())" }
  throw 'agent-loop src contains instanceof outside `instanceof Error`; audit cross-module identity before packing'
}

$packages = @(
  'packages/core/turn-driver',
  'packages/core/agent-loop',
  # B6 回退：npm rc.8 的 llm-pi-ai 既不发布 src/ 也不提供 fork 的 ./config
  # 导出（网关需要），因此 devDep 停留在 fork tgz 上。待 npm rc.8 的
  # llm-pi-ai 发布 src/ + ./config 导出后移除此条目。
  'packages/llm/llm-pi-ai'
)
foreach ($p in $packages) {
  $dir = Join-Path $fork $p
  if (-not (Test-Path (Join-Path $dir 'lib'))) {
    throw "$p is not built (no lib/). Build it in the fork first: pnpm --filter <pkg> build"
  }
  Push-Location $dir
  try { pnpm pack --pack-destination $out } finally { Pop-Location }
}
Get-ChildItem $out -Filter *.tgz | Select-Object -ExpandProperty Name
