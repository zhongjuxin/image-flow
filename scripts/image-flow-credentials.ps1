$script:ImageFlowCredentialPath = 'G:\image-flow\凭据\image-flow\providers.dpapi.json'

function Assert-ImageFlowCredentialProviders {
  param([string]$ConfigPath)
  try { $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { throw 'Cannot read the ImageFlow supplier configuration.' }
  if ($config.provider.mode -cne 'https' -or $config.provider.baseUrl -cne 'https://api.zhongjx.xyz/v1' -or $config.reviewProvider.baseUrl -cne 'https://api.deepseek.com/anthropic') {
    throw 'These credentials are reserved for the configured ImageFlow and DeepSeek suppliers.'
  }
}

function Read-ImageFlowKeys {
  $image = Read-Host 'Enter image/planning supplier API key (hidden)' -AsSecureString
  $review = $null
  try {
    if (-not $image -or $image.Length -eq 0) { throw 'Image/planning API key required' }
    $review = Read-Host 'Enter DeepSeek review API key (hidden)' -AsSecureString
    if (-not $review -or $review.Length -eq 0) { throw 'DeepSeek API key required' }
    return @{ Image = $image; Review = $review }
  } catch {
    if ($image) { $image.Dispose() }
    if ($review) { $review.Dispose() }
    throw
  }
}

function Save-ImageFlowKeys {
  param([string]$Path, [hashtable]$Keys)
  if (Test-Path -LiteralPath $Path) { throw 'Credential store already exists; refusing to overwrite it' }
  $parent = Split-Path -Parent $Path
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
  $directory = Get-Item -LiteralPath $parent -Force
  if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Invalid credential directory' }
  # No -Key argument: Windows PowerShell uses DPAPI for the current user.
  $record = @{ version = 1; image = (ConvertFrom-SecureString $Keys.Image); review = (ConvertFrom-SecureString $Keys.Review) } | ConvertTo-Json -Compress
  $temp = Join-Path $parent ([guid]::NewGuid().ToString('N') + '.dpapi.tmp')
  $moved = $false
  try {
    $stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $bytes = [Text.Encoding]::ASCII.GetBytes($record)
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush($true)
    } finally { $stream.Dispose() }
    [IO.File]::Move($temp, $Path)
    $moved = $true
  } finally {
    if (-not $moved -and [IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
  }
}

function Get-ImageFlowStoredKeys {
  param([string]$Path)
  $keys = @{}
  try {
    $file = Get-Item -LiteralPath $Path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 32768) { throw 'Invalid credential file' }
    $record = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
    if ($record.version -ne 1 -or $record.image -isnot [string] -or $record.review -isnot [string]) { throw 'Invalid credential record' }
    $keys.Image = ConvertTo-SecureString $record.image -ErrorAction Stop
    $keys.Review = ConvertTo-SecureString $record.review -ErrorAction Stop
    if ($keys.Image.Length -eq 0 -or $keys.Review.Length -eq 0) { throw 'Empty credential' }
    return $keys
  } catch {
    Clear-ImageFlowKeys $keys
    throw 'Cannot unlock the ImageFlow credential store with this Windows user. Check the G drive and the credential file.'
  }
}

function Open-ImageFlowKeys {
  param([switch]$SaveCredentials)
  if (Test-Path -LiteralPath $script:ImageFlowCredentialPath) { return Get-ImageFlowStoredKeys $script:ImageFlowCredentialPath }
  $keys = Read-ImageFlowKeys
  try {
    if ($SaveCredentials) {
      Save-ImageFlowKeys -Path $script:ImageFlowCredentialPath -Keys $keys
      Write-Host 'Encrypted ImageFlow credentials saved for this Windows user.'
    }
    return $keys
  } catch {
    Clear-ImageFlowKeys $keys
    throw 'Cannot save the encrypted ImageFlow credential store on G.'
  }
}

function Set-ImageFlowProcessKeys {
  param([hashtable]$Keys)
  $image = [IntPtr]::Zero
  $review = [IntPtr]::Zero
  try {
    $image = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Keys.Image)
    $review = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Keys.Review)
    $env:IMAGE_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($image)
    $env:VISION_API_KEY = $env:IMAGE_API_KEY
    $env:REVIEW_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($review)
  } finally {
    if ($image -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($image) }
    if ($review -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($review) }
  }
}

function Clear-ImageFlowKeys {
  param([hashtable]$Keys)
  if ($Keys) {
    foreach ($key in $Keys.Values) { if ($key) { $key.Dispose() } }
  }
}
