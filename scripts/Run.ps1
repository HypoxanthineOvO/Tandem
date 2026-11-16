param(
  [Parameter(Mandatory=$true)][ValidateSet('start','stop')][string]$Action,
  [string]$Root = ''
)
$ErrorActionPreference = 'Stop'
$entryDir = $PSScriptRoot
$repo = if (Test-Path (Join-Path $entryDir 'brand.json')) { $entryDir } else { Split-Path $entryDir -Parent }
$brand = Get-Content -Encoding UTF8 -Raw (Join-Path $repo 'brand.json') | ConvertFrom-Json
if (-not $Root) { $Root = if ($env:TANDEM_HOME) { $env:TANDEM_HOME } else { Join-Path $env:LOCALAPPDATA $brand.productName } }
$runtime = Join-Path $Root 'runtime'
$node = Join-Path $runtime 'node.exe'
if (-not (Test-Path $node)) { throw 'Portable Node not found. Run Install.bat first.' }
$env:TANDEM_HOME = $Root
$env:PATH = $runtime + [IO.Path]::PathSeparator + $env:PATH
$manager = Join-Path $repo 'scripts/manager.mjs'
& $node $manager $Action
exit $LASTEXITCODE
