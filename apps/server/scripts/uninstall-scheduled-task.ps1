#requires -Version 7.0
#requires -RunAsAdministrator
param([string]$TaskName = 'Pixel Net Cafe Backend')
$ErrorActionPreference = 'Stop'
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
}
