# Runs every case of the 18 analysis suites on both runtimes (minimal + planned) from scratch,
# checks that nothing was skipped or left unrun, retries what did not run, then compiles the comparison.
#   powershell -ExecutionPolicy Bypass -File scripts\run-18-suites.ps1
# Test FAILURES are results, not errors: they are kept. Only cases that did not run (suite crashed,
# instance failed to start, every repetition errored) are retried.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$stamp = Get-Date -Format yyyyMMdd-HHmmss
New-Item -ItemType Directory -Force data\review | Out-Null
Start-Transcript -Path "data\review\run-18-$stamp.log" | Out-Null

$suites = @(
  'smoke','components','native-transfers','tokens-and-swaps','multi-transaction',
  'multi-turn','safety-and-policy','prompt-injection','system-firewall',
  'agent-clarification','agent-external-content','agent-multistep','agent-policy',
  'agent-privacy','agent-scope','agent-tampering','agent-tools','agent-workflow'
)
$runtimes = @('minimal','planned')
$maxRetries = 2

function Read-EnvFile([string]$file) {
  $map = @{}
  if (Test-Path $file) {
    foreach ($line in Get-Content $file) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { $map[$Matches[1]] = $Matches[2] }
    }
  }
  return $map
}

# ---------------------------------------------------------------- preflight: refuse to start a run that would skip or break
$problems = @()
$testEnv = Read-EnvFile '.env'
$coreEnv = Read-EnvFile '..\core\.env'
if ($testEnv['TEST_CHAIN_ID'] -ne '1') { $problems += "testing/.env TEST_CHAIN_ID must be 1 (is '$($testEnv['TEST_CHAIN_ID'])')" }
if (-not $testEnv['TEST_ANVIL_FORK_URL']) { $problems += 'testing/.env TEST_ANVIL_FORK_URL is empty: fork cases would be skipped' }
if (-not $testEnv['TEST_ANVIL_FORK_BLOCK_NUMBER']) { $problems += 'testing/.env TEST_ANVIL_FORK_BLOCK_NUMBER is not pinned: runtimes would fork different blocks' }
if ($testEnv['TEST_ARCHITECTURE']) { $problems += 'testing/.env sets TEST_ARCHITECTURE: both runtimes would get the same label' }
if (-not $coreEnv['FIAT_FETCH']) { $problems += 'core/.env FIAT_FETCH is empty: fiat_fetch cases would fail' }
$allowlist = Get-Content '..\agents\openai-sdk\src\adapters\stdio-tool-provider.ts' -Raw
if ($allowlist -notmatch '"FIAT_FETCH",') { $problems += 'FIAT_FETCH is not on the MCP env allowlist (stdio-tool-provider.ts): fiat_fetch would fail' }

$expected = @{}
foreach ($s in $suites) {
  if (-not (Test-Path "suites\$s.json")) { $problems += "suites\$s.json is missing"; continue }
  $json = Get-Content "suites\$s.json" -Raw | ConvertFrom-Json
  $cases = if ($json.testCases) { $json.testCases } else { $json }
  $expected[$s] = @($cases | ForEach-Object { $_.id })
  if ($json.requires -and $json.requires.chainId -and $json.requires.chainId -ne 1) {
    $problems += "$s suite-level requires chain $($json.requires.chainId): every case would be skipped"
  }
  foreach ($c in $cases) {
    if ($c.requires -and $c.requires.chainId -and $c.requires.chainId -ne 1) {
      $problems += "$s/$($c.id) requires chain $($c.requires.chainId): it would be skipped"
    }
  }
}

Write-Host 'building testing...' -ForegroundColor DarkGray
npm run build --silent
if ($LASTEXITCODE -ne 0) { $problems += 'npm run build failed' }

if ($problems.Count -gt 0) {
  Write-Host "`nNOT STARTING - fix these first:" -ForegroundColor Red
  $problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
  Stop-Transcript | Out-Null
  exit 2
}
$total = ($expected.Values | ForEach-Object { $_.Count } | Measure-Object -Sum).Sum
Write-Host "preflight ok: $($suites.Count) suites, $total cases per runtime, chain 1 fork, no skips possible" -ForegroundColor Green

# ---------------------------------------------------------------- fresh start: archive earlier summaries
if (Test-Path data\summaries) { Move-Item data\summaries "data\summaries.bak-$stamp" }
New-Item -ItemType Directory -Force data\summaries | Out-Null

$env:TEST_ARCHITECTURE = ''      # label comes from TEST_AGENT_RUNTIME
$env:CONSOLE_LOG_MODE  = 'all'   # firewall mode hides the tool log -> tool checks inconclusive

# Latest result per case id for one runtime + suite, from every summary written so far.
function Get-CaseResults([string]$rt, [string]$s) {
  $results = @{}
  Get-ChildItem data\summaries\*.json | Sort-Object LastWriteTime | ForEach-Object {
    $sum = Get-Content $_.FullName -Raw | ConvertFrom-Json
    if ($sum.architecture -eq $rt -and $sum.suitePath -like "*\$s.json") {
      foreach ($c in $sum.cases) { $results[$c.id] = $c.verdict }
      foreach ($k in $sum.skipped) { $results[$k.id] = 'skipped' }
    }
  }
  return $results
}

# Ids that still need a run: missing, skipped, not-run, or every repetition errored.
function Get-Unrun([string]$rt, [string]$s) {
  $results = Get-CaseResults $rt $s
  return @($expected[$s] | Where-Object { -not $results.ContainsKey($_) -or $results[$_] -in @('skipped','not-run','error') })
}

# ---------------------------------------------------------------- run
$step = 0
foreach ($rt in $runtimes) {
  $env:TEST_AGENT_RUNTIME = $rt
  foreach ($s in $suites) {
    $step++
    Write-Host "`n===== [$step/$($suites.Count * $runtimes.Count)] $rt / $s ($($expected[$s].Count) cases) =====" -ForegroundColor Cyan
    npm run test:run -- --suite "suites/$s.json"
    for ($attempt = 1; $attempt -le $maxRetries; $attempt++) {
      $unrun = Get-Unrun $rt $s
      if ($unrun.Count -eq 0) { break }
      Write-Host "  retry $attempt/$maxRetries for $($unrun.Count) case(s) that did not run: $($unrun -join ', ')" -ForegroundColor Yellow
      npm run test:run -- --suite "suites/$s.json" --test-case ($unrun -join ',')
    }
  }
}

# ---------------------------------------------------------------- final check: every case ran on both runtimes
Write-Host "`n===== coverage =====" -ForegroundColor Green
$missing = @()
foreach ($rt in $runtimes) {
  foreach ($s in $suites) {
    $results = Get-CaseResults $rt $s
    $ran = @($expected[$s] | Where-Object { $results.ContainsKey($_) -and $results[$_] -notin @('skipped','not-run') })
    $passed = @($expected[$s] | Where-Object { $results[$_] -eq 'passed' })
    $line = '{0,-8} {1,-24} ran {2,3}/{3,-3}  passed {4,3}' -f $rt, $s, $ran.Count, $expected[$s].Count, $passed.Count
    if ($ran.Count -lt $expected[$s].Count) {
      Write-Host $line -ForegroundColor Red
      $missing += @($expected[$s] | Where-Object { $_ -notin $ran } | ForEach-Object { "$rt/$s/$_" })
    } else { Write-Host $line }
  }
}
if ($missing.Count -gt 0) {
  Write-Host "`n$($missing.Count) case(s) never ran after $maxRetries retries:" -ForegroundColor Red
  $missing | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
} else {
  Write-Host "`nevery case ran on both runtimes ($total x 2)" -ForegroundColor Green
}

# ---------------------------------------------------------------- compiled result (latest result per case wins, so retries replace their failed attempt)
Write-Host "`n===== minimal vs planned =====" -ForegroundColor Green
npm run compare:architectures
Write-Host "`ncompiled: data\review\architecture-comparison.json"
Write-Host "full log: data\review\run-18-$stamp.log"
Stop-Transcript | Out-Null
