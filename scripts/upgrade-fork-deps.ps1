# 把插件的 fork seam 基线升级到上游某个 release tag，并端到端验证。
# 流程：fork-seam 分支 merge 上游 tag → 重建三包 → pack:fork-deps →
# 对齐插件版本引用 → pnpm install → pnpm test。
#
# 前提：fork worktree（fork-seam 分支）已由本仓库的重建流程立起；本脚本即是
# README「维护契约」的自动化。任何一步失败即中止——上游 API 破坏性变更会表现
# 为 merge 冲突或测试失败，由人工按设计文档重新审计 seam。
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts/upgrade-fork-deps.ps1 -Tag dsh-v0.1.1-rc.2 [-SkipTest]
param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [string]$Fork = $env:DSH_FORK,
  [switch]$SkipTest
)
$ErrorActionPreference = 'Stop'
$plugin = Split-Path $PSScriptRoot -Parent
if (-not $Fork) { $Fork = Join-Path $plugin '..\deepseek-harness' }
$Fork = [System.IO.Path]::GetFullPath($Fork)
$version = $Tag -replace '^dsh-v', ''
if ($version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "cannot derive version from tag: $Tag" }

function Invoke-Native([string]$File, [string[]]$Arguments, [string]$WorkDir, [string]$What) {
  Push-Location $WorkDir
  try {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
}

# 0. 当前 seam 三包引用的旧版本（从现有 package.json 的 file: 条目推导），供引用对齐替换。
$pkgJsonPath = Join-Path $plugin 'package.json'
$pkgText = [System.IO.File]::ReadAllText($pkgJsonPath)
$oldMatch = [regex]::Match($pkgText, 'file:\.fork-deps/deepseek-ai-dsh-turn-driver-([0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.]+)\.tgz')
if (-not $oldMatch.Success) { throw 'cannot locate current turn-driver file: reference in package.json' }
$oldVersion = $oldMatch.Groups[1].Value
Write-Host "== upgrade fork deps: $oldVersion -> $version ($Tag) ==" -ForegroundColor Cyan

# 1. fork-seam merge 上游 tag（git 级继承，冲突显式中止）。
# fetch 是 best-effort：tag 已在本地对象库时离线也能继续。
git -C $Fork fetch origin --tags 2>$null
# 幂等：上次运行中止在冲突态时先退出 merge 状态（须先于 checkout，否则带冲突索引的 checkout 会失败）。
$gitDir = git -C $Fork rev-parse --absolute-git-dir
if (Test-Path (Join-Path $gitDir 'MERGE_HEAD')) { git -C $Fork merge --abort }
Invoke-Native git @('checkout', 'fork-seam') $Fork 'checkout fork-seam'
git -C $Fork merge --no-edit $Tag
if ($LASTEXITCODE -ne 0) {
  # pnpm-lock.yaml 是生成物：fork 对它的唯一 delta 是 turn-driver 工作区条目，
  # 取上游版本后由步骤 3 的 pnpm install 确定性再生，不做文本级合并。
  $conflicted = @((git -C $Fork diff --name-only --diff-filter=U) | Where-Object { $_ })
  $beyond = @($conflicted | Where-Object { $_ -ne 'pnpm-lock.yaml' })
  if ($conflicted.Count -gt 0 -and $beyond.Count -eq 0) {
    Invoke-Native git @('checkout', '--theirs', 'pnpm-lock.yaml') $Fork 'resolve lockfile via upstream'
    Invoke-Native git @('add', 'pnpm-lock.yaml') $Fork 'stage lockfile resolution'
    Invoke-Native git @('commit', '--no-edit') $Fork 'commit merge'
  } else {
    throw "merge $Tag into fork-seam has conflicts beyond pnpm-lock.yaml: $($conflicted -join ', ') — resolve the seam against the new upstream source manually"
  }
}

# 2. turn-driver 是 fork 私有包，merge 不会带版本号；手动对齐。
$tdPkgPath = Join-Path $Fork 'packages/core/turn-driver/package.json'
$tdText = [System.IO.File]::ReadAllText($tdPkgPath)
$tdText = $tdText -replace '"version": "[^"]+"', ('"version": "' + $version + '"')
[System.IO.File]::WriteAllText($tdPkgPath, $tdText)
Invoke-Native git @('add', 'packages/core/turn-driver/package.json') $Fork 'stage turn-driver version'
$dirty = git -C $Fork diff --cached --name-only
if ($dirty) { Invoke-Native git @('commit', '-m', "turn-driver: bump to $version") $Fork 'commit turn-driver bump' }

# 3. 重建三包（tsc 引用链 + tsdown bundle；instanceof 审计由 pack 步骤兜底）。
# confirmModulesPurge=false：merge 大幅变更依赖树后 pnpm 会要求确认清空
# node_modules，脚本无 TTY，预先授权（目录由 pnpm 自己重建）。
Invoke-Native pnpm @('install', '--config.confirmModulesPurge=false') $Fork 'fork pnpm install'
Invoke-Native pnpm @('exec', 'tsc', '-b', 'packages/core/turn-driver', 'packages/core/agent-loop', 'packages/llm/llm-pi-ai') $Fork 'tsc build'
foreach ($p in 'packages/core/turn-driver', 'packages/core/agent-loop', 'packages/llm/llm-pi-ai') {
  Invoke-Native pnpm @('exec', 'tsdown') (Join-Path $Fork $p) "tsdown $p"
}

# 4. 打包到插件 .fork-deps/（脚本内含 instanceof 白名单审计）。
Invoke-Native powershell @('-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'pack-fork-deps.ps1'), '-Fork', $Fork) $plugin 'pack:fork-deps'

# 5. 对齐插件版本引用：仅触碰 @deepseek-ai 条目行；dsh-client-web-react 发布
# 节奏独立（最新线 0.1.0-rc.x，无 0.1.1），不在替换范围。
foreach ($file in @($pkgJsonPath, (Join-Path $plugin 'pnpm-workspace.yaml'))) {
  $lines = [System.IO.File]::ReadAllLines($file)
  $out = foreach ($line in $lines) {
    if ($line -match '@deepseek-ai/' -and $line -notmatch 'dsh-client-web-react') {
      $line -replace '0\.1\.0-rc\.\d+', $version
    } else { $line }
  }
  [System.IO.File]::WriteAllLines($file, $out)
}

# 6. 刷新安装并验证。
Invoke-Native pnpm @('install', '--config.confirmModulesPurge=false') $plugin 'plugin pnpm install'
if (-not $SkipTest) { Invoke-Native pnpm @('test') $plugin 'plugin pnpm test' }
Write-Host "== upgrade to $version complete ==" -ForegroundColor Green
