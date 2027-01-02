#requires -Version 7.0
param(
    [switch]$NoBrowser,
    [switch]$KeepAlive,
    [switch]$Restart,
    [ValidateRange(1,65535)][int]$BackendPort = 4320,
    [int]$FrontendPort = 5173
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dataDir = if ($env:PIXEL_NET_CAFE_DATA_DIR) {
    [IO.Path]::GetFullPath($env:PIXEL_NET_CAFE_DATA_DIR, $repo)
} else {
    Join-Path $repo 'data'
}
$null = New-Item -ItemType Directory -Force -Path $dataDir

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$serverEntry = Join-Path $repo 'apps\server\dist\index.js'
$webDir = Join-Path $repo 'apps\web'
$viteBin = Join-Path $repo 'node_modules\vite\bin\vite.js'
$viteConfig = Join-Path $webDir 'vite.config.ts'

$frontendUrl = "http://127.0.0.1:$FrontendPort"
$frontendHealthUrl = "$frontendUrl/api/health"

$serverPidFile = Join-Path $dataDir 'server.pid'
$serverPortFile = Join-Path $dataDir 'server-port.pid'
$webPidFile = Join-Path $dataDir 'web.pid'
$webProxyPortFile = Join-Path $dataDir 'web-backend-port.pid'

function Invoke-LocalGet {
    param([string]$Url)
    Invoke-WebRequest -Uri $Url -Method Get -NoProxy -TimeoutSec 2 -UseBasicParsing
}

function Test-BackendReady {
    param([string]$Url)
    try {
        $resp = Invoke-LocalGet -Url $Url
        if ($resp.StatusCode -ne 200) { return $false }
        $json = $resp.Content | ConvertFrom-Json -ErrorAction Stop
        return ($json.status -eq 'ok' -and -not [string]::IsNullOrWhiteSpace($json.serverVersion))
    } catch {
        return $false
    }
}

function Test-FrontendReady {
    param([string]$Url)
    try {
        $resp = Invoke-LocalGet -Url $Url
        return ($resp.StatusCode -eq 200 -and $resp.Content -match 'PIXEL NET CAFE')
    } catch {
        return $false
    }
}

function Get-ListeningProcessId {
    param([int]$Port)
    try {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
        if ($null -ne $conn) { return [int]$conn.OwningProcess }
    } catch {}
    try {
        $pattern = "^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):$Port\s+\S+\s+LISTENING\s+(\d+)\s*$"
        foreach ($line in (& netstat.exe -ano -p TCP 2>$null)) {
            if ($line -match $pattern) { return [int]$Matches[1] }
        }
    } catch {}
    return $null
}

function Get-ProcessCommandLine {
    param([int]$ProcessId)
    try {
        $proc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
        if ($proc -and $proc.CommandLine) { return [string]$proc.CommandLine }
    } catch {}
    return ''
}

function Test-IsRepoProcess {
    param([int]$ProcessId, [string]$Marker, [string]$PidFile = '')
    $cmd = Get-ProcessCommandLine -ProcessId $ProcessId
    if ($cmd) {
        return ($cmd.IndexOf($repo, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
                $cmd.IndexOf($Marker, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    }
    if ($PidFile -and (Test-Path -LiteralPath $PidFile -PathType Leaf)) {
        $raw = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($raw -eq "$ProcessId") {
            $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
            return ($null -ne $proc -and $proc.ProcessName -eq 'node')
        }
    }
    return $false
}

function Stop-ProcessSafely {
    param([int]$ProcessId, [string]$Label)
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return }
    Write-Host "[$Label] 正在停止旧进程 (PID: $ProcessId)..."
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        if ($null -eq (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return }
        Start-Sleep -Milliseconds 150
    }
    throw "[$Label] 无法停止旧进程 (PID: $ProcessId)，请确认当前终端有足够权限。"
}

function Stop-TrackedRepoProcesses {
    param([string]$PidFile, [int]$Port, [string]$Marker, [string]$Label)
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    if (Test-Path -LiteralPath $PidFile -PathType Leaf) {
        $raw = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
        $parsed = 0
        if ([int]::TryParse($raw, [ref]$parsed) -and (Test-IsRepoProcess -ProcessId $parsed -Marker $Marker -PidFile $PidFile)) {
            $null = $ids.Add($parsed)
        }
    }
    $listeningPid = Get-ListeningProcessId -Port $Port
    if ($null -ne $listeningPid -and (Test-IsRepoProcess -ProcessId $listeningPid -Marker $Marker -PidFile $PidFile)) {
        $null = $ids.Add($listeningPid)
    }
    foreach ($procId in $ids) {
        Stop-ProcessSafely -ProcessId $procId -Label $Label
    }
}

function Assert-PortNotExcluded {
    param([int]$Port, [string]$Label)
    try {
        $lines = & netsh interface ipv4 show excludedportrange protocol=tcp 2>$null
        foreach ($line in $lines) {
            if ($line -match '^\s*(\d+)\s+(\d+)') {
                $startPort = [int]$Matches[1]
                $endPort = [int]$Matches[2]
                if ($Port -ge $startPort -and $Port -le $endPort) {
                    throw "${Label}端口 $Port 被 Windows 系统动态保留段 ($startPort-$endPort) 占用。请改用未保留的端口。"
                }
            }
        }
    } catch {
        if ($_.Exception.Message -like '*动态保留段*') { throw }
    }
}

function Assert-PortFree {
    param([int]$Port, [string]$Label)
    $ownerPid = Get-ListeningProcessId -Port $Port
    if ($null -ne $ownerPid) {
        $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        $procName = if ($proc) { "$($proc.ProcessName) (PID: $ownerPid)" } else { "PID: $ownerPid" }
        throw "${Label}端口 $Port 已被其他程序占用：$procName。请先停止旧进程，或改用其他端口参数启动。"
    }
    Assert-PortNotExcluded -Port $Port -Label $Label
}

function Wait-Until {
    param(
        [scriptblock]$Check,
        [System.Diagnostics.Process]$Process,
        [int]$Port,
        [string]$ErrLog,
        [int]$TimeoutSeconds = 25,
        [string]$Label,
        [string]$Url
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ($null -ne $Process -and $Process.HasExited) {
            $detail = if ($ErrLog -and (Test-Path -LiteralPath $ErrLog -PathType Leaf)) {
                (Get-Content -LiteralPath $ErrLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
            } else { '' }
            $msg = "$Label 进程已提前退出（退出码 $($Process.ExitCode)）：$Url"
            if ($detail) { $msg += "`n$detail" }
            throw $msg
        }
        $listenerPid = Get-ListeningProcessId -Port $Port
        if (($null -eq $Process -or $listenerPid -eq $Process.Id) -and (& $Check)) {
            if ($null -eq $Process -or -not $Process.HasExited) { return $true }
        }
        Start-Sleep -Milliseconds 300
    }
    throw "$Label 在 ${TimeoutSeconds} 秒内未就绪：$Url"
}

function Test-ProcessStale {
    param([int]$ProcessId, [string[]]$Files, [switch]$Backend)
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return $true }
    if ($Backend) {
        $dirs = @((Split-Path -Parent $serverEntry)) + @(
            Get-ChildItem -LiteralPath (Join-Path $repo 'packages') -Directory |
                ForEach-Object { Join-Path $_.FullName 'dist' }
        )
        foreach ($dir in $dirs) {
            if (!(Test-Path -LiteralPath $dir -PathType Container)) { continue }
            if (Get-ChildItem -LiteralPath $dir -Recurse -File -Filter '*.js' |
                Where-Object { $_.LastWriteTimeUtc -gt $proc.StartTime.ToUniversalTime() } |
                Select-Object -First 1) { return $true }
        }
    }
    foreach ($file in $Files) {
        if ((Test-Path -LiteralPath $file -PathType Leaf) -and
            (Get-Item -LiteralPath $file).LastWriteTime -gt $proc.StartTime) {
            return $true
        }
    }
    return $false
}

function Resolve-BackendPort {
    $candidates = @(4320) + (14320..14329)
    $tracked = Get-Content -LiteralPath $serverPidFile -First 1 -ErrorAction SilentlyContinue
    if ($tracked -match '^\d+$' -and (Test-IsRepoProcess -ProcessId $tracked -Marker 'apps\server\dist\index.js' -PidFile $serverPidFile)) {
        $saved = Get-Content -LiteralPath $serverPortFile -First 1 -ErrorAction SilentlyContinue
        if ($saved -match '^\d{1,5}$' -and [int]$saved -gt 0 -and [int]$saved -le 65535 -and
            (Get-ListeningProcessId -Port $saved) -eq $tracked) { return [int]$saved }
        foreach ($port in $candidates) {
            if ((Get-ListeningProcessId -Port $port) -eq $tracked) { return $port }
        }
    }
    foreach ($port in $candidates) {
        if ($port -eq $FrontendPort) { continue }
        $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
        try {
            $probe.ExclusiveAddressUse = $true
            $probe.Start()
            return $port
        } catch [Net.Sockets.SocketException] {
            continue
        } finally {
            $probe.Stop()
        }
    }
    throw '后端默认端口及备用端口均不可用，请用 -BackendPort 指定可用端口。'
}

if (-not $PSBoundParameters.ContainsKey('BackendPort')) {
    $BackendPort = Resolve-BackendPort
    if ($BackendPort -ne 4320) { Write-Host "[后端] 使用备用端口 $BackendPort" }
}
$backendUrl = "http://127.0.0.1:$BackendPort"
$backendHealthUrl = "$backendUrl/api/health"

$spawned = @()
$backendRestarted = $false

# 1. 启动或更新后端服务
if ($Restart) {
    Stop-TrackedRepoProcesses -PidFile $serverPidFile -Port $BackendPort -Marker 'apps\server\dist\index.js' -Label '后端'
}

$existingBackendPid = Get-ListeningProcessId -Port $BackendPort
$backendNeedsStart = $true
if (Test-BackendReady -Url $backendHealthUrl) {
    if ($null -ne $existingBackendPid -and
        (Test-IsRepoProcess -ProcessId $existingBackendPid -Marker 'apps\server\dist\index.js' -PidFile $serverPidFile) -and
        (Test-ProcessStale -ProcessId $existingBackendPid -Backend -Files @($serverEntry))) {
        Write-Host "[后端] 检测到新构建产物，准备重启旧后端 (PID: $existingBackendPid)..."
        Stop-ProcessSafely -ProcessId $existingBackendPid -Label '后端'
    } else {
        $pidNote = if ($null -ne $existingBackendPid) { " (PID: $existingBackendPid)" } else { '' }
        Write-Host "[后端] 已在运行：$backendUrl$pidNote"
        $backendNeedsStart = $false
        if ($null -ne $existingBackendPid -and
            (Test-IsRepoProcess -ProcessId $existingBackendPid -Marker 'apps\server\dist\index.js' -PidFile $serverPidFile)) {
            Set-Content -LiteralPath $serverPortFile -Value $BackendPort -Encoding ascii
            Set-Content -LiteralPath $serverPidFile -Value $existingBackendPid -Encoding ascii
        }
    }
}

if ($backendNeedsStart) {
    Assert-PortFree -Port $BackendPort -Label '后端'
    if (-not (Test-Path -LiteralPath $serverEntry -PathType Leaf)) {
        Write-Host '[后端] 未检测到构建产物，正在执行构建...'
        Push-Location -LiteralPath $repo
        try {
            & npm run build:packages
            if ($LASTEXITCODE -ne 0) { throw '共享包构建失败' }
            & npm run build:server
            if ($LASTEXITCODE -ne 0) { throw '后端构建失败' }
        } finally {
            Pop-Location
        }
    }

    $serverOut = Join-Path $dataDir 'server.log'
    $serverErr = Join-Path $dataDir 'server.err.log'
    $env:PIXEL_NET_CAFE_PORT = "$BackendPort"
    $serverProc = Start-Process -FilePath $nodeExe `
        -ArgumentList @("`"$serverEntry`"") `
        -WorkingDirectory $repo `
        -WindowStyle Hidden `
        -RedirectStandardOutput $serverOut `
        -RedirectStandardError $serverErr `
        -PassThru
    $spawned += $serverProc
    $backendRestarted = $true
    $null = Wait-Until -Check { Test-BackendReady -Url $backendHealthUrl } -Process $serverProc -Port $BackendPort -ErrLog $serverErr -TimeoutSeconds 25 -Label '后端服务' -Url $backendHealthUrl
    Set-Content -LiteralPath $serverPortFile -Value $BackendPort -Encoding ascii
    Set-Content -LiteralPath $serverPidFile -Value $serverProc.Id -Encoding ascii
    Write-Host "[后端] 启动成功：$backendUrl (PID: $($serverProc.Id))"
}

# 2. 启动或更新前端服务
if ($Restart) {
    Stop-TrackedRepoProcesses -PidFile $webPidFile -Port $FrontendPort -Marker 'vite.js' -Label '前端'
}

$existingWebPid = Get-ListeningProcessId -Port $FrontendPort
$frontendNeedsStart = $true
if (Test-FrontendReady -Url $frontendUrl) {
    $isRepoVite = ($null -ne $existingWebPid) -and (Test-IsRepoProcess -ProcessId $existingWebPid -Marker 'vite.js' -PidFile $webPidFile)
    $recordedBackendPort = if (Test-Path -LiteralPath $webProxyPortFile -PathType Leaf) {
        (Get-Content -LiteralPath $webProxyPortFile -Raw -ErrorAction SilentlyContinue).Trim()
    } else { '' }
    $proxyMismatch = ($recordedBackendPort -ne "$BackendPort") -or (-not (Test-BackendReady -Url $frontendHealthUrl))
    $configStale = ($null -ne $existingWebPid) -and (Test-ProcessStale -ProcessId $existingWebPid -Files @($viteConfig))

    if ($isRepoVite -and ($proxyMismatch -or $configStale -or $backendRestarted)) {
        Write-Host "[前端] 检测到代理目标或配置变更，准备重启前端 (PID: $existingWebPid)..."
        Stop-ProcessSafely -ProcessId $existingWebPid -Label '前端'
    } else {
        $pidNote = if ($null -ne $existingWebPid) { " (PID: $existingWebPid)" } else { '' }
        Write-Host "[前端] 已在运行：$frontendUrl$pidNote"
        $frontendNeedsStart = $false
    }
}

if ($frontendNeedsStart) {
    Assert-PortFree -Port $FrontendPort -Label '前端'
    if (-not (Test-Path -LiteralPath $viteBin -PathType Leaf)) {
        throw "未找到 Vite 入口：$viteBin，请先在仓库目录执行 npm install。"
    }

    $webOut = Join-Path $dataDir 'web.log'
    $webErr = Join-Path $dataDir 'web.err.log'
    $env:PIXEL_NET_CAFE_PORT = "$BackendPort"
    $webProc = Start-Process -FilePath $nodeExe `
        -ArgumentList @("`"$viteBin`"", '--host', '127.0.0.1', '--port', "$FrontendPort", '--strictPort') `
        -WorkingDirectory $webDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $webOut `
        -RedirectStandardError $webErr `
        -PassThru
    $spawned += $webProc
    Set-Content -LiteralPath $webPidFile -Value $webProc.Id -Encoding ascii
    Set-Content -LiteralPath $webProxyPortFile -Value "$BackendPort" -Encoding ascii
    $null = Wait-Until -Check { (Test-FrontendReady -Url $frontendUrl) -and (Test-BackendReady -Url $frontendHealthUrl) } -Process $webProc -Port $FrontendPort -ErrLog $webErr -TimeoutSeconds 25 -Label '前端服务' -Url $frontendUrl
    Write-Host "[前端] 启动成功：$frontendUrl (PID: $($webProc.Id))"
}

Write-Host "Pixel Net Cafe 已就绪：前端 $frontendUrl | 后端 $backendUrl"
Write-Host "日志目录：$dataDir"

if (-not $NoBrowser) {
    Start-Process $frontendUrl
}

if ($KeepAlive -and $spawned.Count -gt 0) {
    Wait-Process -Id ($spawned | ForEach-Object { $_.Id })
}
