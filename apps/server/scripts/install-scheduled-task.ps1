#requires -Version 7.0
#requires -RunAsAdministrator
param([string]$TaskName = 'Pixel Net Cafe Backend')
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$cred = Get-Credential -UserName $user -Message '输入持有本机 CLI 登录信息的 Windows 账号，以便未登录时也能在开机后启动。'
if (-not $cred) { throw '注册已取消' }
$script = Join-Path $PSScriptRoot 'start-daemon.ps1'
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME pwsh.exe) -Argument ('-NoProfile -WindowStyle Hidden -File "' + $script + '" -Foreground -Scheduled')
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User $cred.UserName -Password $cred.GetNetworkCredential().Password -RunLevel Limited
