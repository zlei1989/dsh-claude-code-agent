# Rewrite pnpm-lock.yaml tarball URLs from the dead corporate mirror
# (registry.m.jd.com) to the active npmmirror registry, keeping every pinned
# version and integrity hash byte-identical.
$ErrorActionPreference = 'Stop'
$lock = Join-Path (Split-Path $PSScriptRoot -Parent) 'pnpm-lock.yaml'
$text = [System.IO.File]::ReadAllText($lock)
$pattern = [regex]'http://registry\.m\.jd\.com/((?:@[^/]+/)?[^/]+)/download/((?:@[^/]+/)?[^/]+)\.tgz'
$script:rewritten = 0
$script:skipped = @()
$result = $pattern.Replace($text, {
  param($m)
  $fullname = $m.Groups[1].Value
  $filebase = $m.Groups[2].Value
  $unscoped = $fullname -replace '^@[^/]+/', ''
  if (-not $filebase.StartsWith("$fullname-")) {
    $script:skipped += $m.Value
    return $m.Value
  }
  $version = $filebase.Substring($fullname.Length + 1)
  $script:rewritten += 1
  return "https://registry.npmmirror.com/$fullname/-/$unscoped-$version.tgz"
})
if ($script:skipped.Count -gt 0) {
  $script:skipped | Select-Object -First 10 | ForEach-Object { Write-Host "SKIP: $_" }
  throw "lockfile rewrite skipped $($script:skipped.Count) entr(ies) with unexpected shape"
}
[System.IO.File]::WriteAllText($lock, $result)
Write-Host "rewrote $script:rewritten tarball URL(s) in $lock"
