# 将 dsh-claude-code-agent 注册到 web-cca profile（本地开发）。
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
try {
  dsh plugin --profile web-cca remove dsh-claude-code-agent 2>$null
  dsh plugin --profile web-cca add .
} finally { Pop-Location }
