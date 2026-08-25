# 打包 fork 的 seam 包并作为 GitHub Release 资产发布到远程仓库，
# 使消费者以 https tarball URL（package.json devDependencies）固定版本，
# 而非本地 checkout 的 .fork-deps/ 文件。
#
# 前提：
#   - fork 已 clone 并构建（agent-loop/turn-driver/llm-pi-ai 各自有 lib/）；
#     默认路径相对本仓库解析：..\deepseek-harness（deepseek-ai/deepseek-harness.git）
#   - gh CLI 已安装并认证（`gh auth login`），对目标仓库有 Release 权限
#
# 用法：  pwsh scripts/publish-fork-deps.ps1 [-Tag fork-deps-0.1.0-rc.8]
# 发布成功后，把 package.json devDependencies 里的三个 https URL 更新为
# 打印的资产 URL，再 `pnpm install` 重新锁版本。
param(
  [string]$ForkPath = '',
  [string]$Repo = 'deepseek-ai/deepseek-harness',
  [string]$Tag = 'fork-deps-0.1.0-rc.8'
)
$ErrorActionPreference = 'Stop'
$plugin = Split-Path $PSScriptRoot -Parent
if (-not $ForkPath) { $ForkPath = [System.IO.Path]::GetFullPath((Join-Path $plugin '..\deepseek-harness')) }

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw '未找到 gh CLI。请安装 https://cli.github.com/ 并运行 `gh auth login`，或在发布页面手动上传 .fork-deps/*.tgz 资产。'
}

# 复用规范的打包步骤（含 instanceof 白名单审计）；把解析好的 fork 路径传下去。
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'pack-fork-deps.ps1') -Fork $ForkPath
$out = Join-Path $plugin '.fork-deps'
$assets = Get-ChildItem $out -Filter *.tgz
if ($assets.Count -ne 3) { throw "预期 .fork-deps 下有 3 个 tgz，实际 $($assets.Count)" }

$title = "Fork seam 包 ($Tag)"
$notes = @"
fork-only seam 包的预构建 tarball，从 $Repo 打包。
在 dsh-claude-code-agent 的 package.json devDependencies 中固定这些 URL：
- dsh-agent-loop (rc.8 + turn-driver seam)
- dsh-turn-driver
- dsh-llm-pi-ai (回退：在 npm rc 发布 ./config 前提供该导出)
每个上游 rc 重建：fork merge 上游 -> fork 构建 -> 打包 -> 用 --clobber 重新上传。
"@

$exists = $false
try { gh release view $Tag --repo $Repo | Out-Null; $exists = $true } catch { $exists = $false }
if ($exists) {
  gh release upload $Tag --repo $Repo --clobber ($assets.FullName -join ' ')
} else {
  gh release create $Tag --repo $Repo --title $title --notes $notes ($assets.FullName -join ' ')
}

""
"已发布。package.json devDependencies 的资产 URL："
$assets | ForEach-Object {
  "  https://github.com/$Repo/releases/download/$Tag/$($_.Name)"
}
