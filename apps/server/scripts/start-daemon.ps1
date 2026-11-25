#requires -Version 7.0
param([switch]$Foreground, [switch]$Scheduled)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$entry = Join-Path $repo 'apps/server/dist/index.js'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "缺少服务构建产物 $entry" }
$data = if ($env:PIXEL_NET_CAFE_DATA_DIR) { [IO.Path]::GetFullPath($env:PIXEL_NET_CAFE_DATA_DIR, $repo) } else { Join-Path $repo data }
$null = New-Item -ItemType Directory -Force -Path $data
if (-not $Foreground) {
    $process = Start-Process -FilePath (Join-Path $PSHOME pwsh.exe) -WorkingDirectory $repo -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-File',('"' + $PSCommandPath + '"'),'-Foreground')
    return $process.Id
}
if ($Scheduled -and -not $env:PIXEL_NET_CAFE_WINDOWS_DESKTOP) { $env:PIXEL_NET_CAFE_WINDOWS_DESKTOP = 'inherit' }
Set-Location -LiteralPath $repo
& node $entry *>> (Join-Path $data server.log)
exit $LASTEXITCODE
