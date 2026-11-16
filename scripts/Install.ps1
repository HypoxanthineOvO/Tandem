param(
  [string]$Manifest = '',
  [string]$Prefix = '',
  [string]$DshHome = '',
  [string]$Profile = 'web',
  [string]$LocalArtifacts = '',
  [switch]$Replace
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$entryDir = $PSScriptRoot
$repo = if (Test-Path (Join-Path $entryDir 'brand.json')) { $entryDir } else { Split-Path $entryDir -Parent }
$brand = Get-Content -Encoding UTF8 -Raw (Join-Path $repo 'brand.json') | ConvertFrom-Json
$root = if ($env:TANDEM_HOME) { $env:TANDEM_HOME } else { Join-Path $env:LOCALAPPDATA $brand.productName }
$runtime = Join-Path $root 'runtime'
$node = Join-Path $runtime 'node.exe'
New-Item -ItemType Directory -Force -Path $root, (Join-Path $root 'downloads'), $runtime | Out-Null
if (-not (Test-Path $node)) {
  if (-not ([Environment]::Is64BitOperatingSystem)) { throw 'Only Windows x64 is supported.' }
  $version = [string]$brand.nodeVersion
  $name = "node-v$version-win-x64.zip"
  $base = "https://nodejs.org/dist/v$version"
  $archive = Join-Path $root "downloads/$name"
  $sums = Join-Path $root 'downloads/SHASUMS256.txt'
  Invoke-WebRequest -UseBasicParsing -Uri "$base/$name" -OutFile $archive
  Invoke-WebRequest -UseBasicParsing -Uri "$base/SHASUMS256.txt" -OutFile $sums
  $line = Get-Content -Encoding UTF8 $sums | Where-Object { $_ -match "\s\*?$([regex]::Escape($name))$" } | Select-Object -First 1
  if (-not $line) { throw 'Node archive is missing from SHASUMS256.txt.' }
  $expected = ($line -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "Node SHA256 mismatch: $actual" }
  $stage = Join-Path $root ('.staging-node-' + [guid]::NewGuid().ToString('N'))
  try {
    Expand-Archive -LiteralPath $archive -DestinationPath $stage
    Copy-Item -Recurse -Force (Join-Path $stage "node-v$version-win-x64/*") $runtime
  } finally {
    Remove-Item -Recurse -Force -LiteralPath $stage -ErrorAction SilentlyContinue
  }
}
$env:PATH = $runtime + [IO.Path]::PathSeparator + $env:PATH
$pnpm = Join-Path $runtime 'pnpm.cmd'
if (-not (Test-Path $pnpm)) {
  $npm = Join-Path $runtime 'node_modules/npm/bin/npm-cli.js'
  & $node $npm install --global "pnpm@$($brand.pnpmVersion)" --prefix $runtime
  if ($LASTEXITCODE -ne 0) { throw "pnpm installation failed: $LASTEXITCODE" }
}
$env:TANDEM_HOME = $root
$cliArgs = @('install')
if ($Manifest) { $cliArgs += @('--manifest', $Manifest) }
if ($Prefix) { $cliArgs += @('--prefix', $Prefix) }
if ($DshHome) { $cliArgs += @('--dsh-home', $DshHome) }
if ($Profile -ne 'web') { throw 'The launcher only installs the web profile.' }
if ($LocalArtifacts) { $cliArgs += @('--local-artifacts', $LocalArtifacts) }
if ($Replace) { $cliArgs += '--replace' }
& $node (Join-Path $repo 'scripts/manager.mjs') @cliArgs
exit $LASTEXITCODE
