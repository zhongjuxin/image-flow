param(
  [Parameter(Mandatory = $true)][string]$ConfigPath,
  [Parameter(Mandatory = $true)][string]$SourceDir,
  [Parameter(Mandatory = $true)][string]$OutputDir,
  [string]$LogPath,
  [string]$CompletionPath,
  [string]$RecordsRoot = 'G:\image-flow\生图记录\启动日志',
  [ValidateRange(1, 100)][int]$ImagesPerCategory = 1,
  [switch]$SaveCredentials
)

$ErrorActionPreference = 'Stop'
$exitCode = 1
$keys = $null
. (Join-Path $PSScriptRoot 'image-flow-credentials.ps1')

if (-not $LogPath -or -not $CompletionPath) {
  $launchId = "planning-$(Get-Date -Format 'yyyyMMdd-HHmmss')-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
  $launchDirectory = Join-Path $RecordsRoot $launchId
  if (-not $LogPath) { $LogPath = Join-Path $launchDirectory 'console.log' }
  if (-not $CompletionPath) { $CompletionPath = Join-Path $launchDirectory 'completed.json' }
}

foreach ($directory in @((Split-Path -Parent $LogPath), (Split-Path -Parent $CompletionPath))) {
  if ($directory) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
}
if ((Test-Path -LiteralPath $LogPath) -or (Test-Path -LiteralPath $CompletionPath)) {
  throw 'Log and completion paths must not already exist'
}

try {
  Assert-ImageFlowCredentialProviders -ConfigPath $ConfigPath
  $keys = Open-ImageFlowKeys -SaveCredentials:$SaveCredentials
  Set-ImageFlowProcessKeys $keys

  $acceptanceScript = Join-Path $PSScriptRoot 'real-acceptance.mjs'
  $ErrorActionPreference = 'Continue'
  & node $acceptanceScript prepare `
    --config $ConfigPath `
    --source-dir $SourceDir `
    --output-dir $OutputDir `
    --images-per-category $ImagesPerCategory `
    --confirm-real-planning true 2>&1 | Tee-Object -FilePath $LogPath
  $exitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
}
catch {
  Write-Host $_.Exception.Message
  [IO.File]::AppendAllText($LogPath, $_.Exception.Message + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
  $exitCode = 1
}
finally {
  $env:IMAGE_API_KEY = $null
  $env:VISION_API_KEY = $null
  $env:REVIEW_API_KEY = $null
  Clear-ImageFlowKeys $keys
  $completion = @{
    exit_code = $exitCode
    finished_at = [DateTime]::UtcNow.ToString('o')
    log_path = $LogPath
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($CompletionPath, $completion, [Text.UTF8Encoding]::new($false))
}

exit $exitCode
