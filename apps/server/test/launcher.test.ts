import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.runIf(process.platform === 'win32')('detects nested server and package builds and reuses the live custom port without CIM', () => {
  const script = fileURLToPath(new URL('../../../scripts/start-all.ps1', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'pnc-launcher-'));
  const check = String.raw`
    $ErrorActionPreference = 'Stop'
    $repo = $env:PNC_FIXTURE
    $serverEntry = Join-Path $repo 'apps/server/dist/index.js'
    $serverPidFile = Join-Path $repo 'server.pid'
    $serverPortFile = Join-Path $repo 'server-port.pid'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:PNC_SCRIPT,[ref]$null,[ref]$null)
    foreach ($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $n.Name -in 'Test-ProcessStale','Test-IsRepoProcess','Resolve-BackendPort'},$false)) {
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    function Get-ProcessCommandLine { return '' }
    function Get-ListeningProcessId { param([int]$Port) if ($Port -eq 18001) { return $env:PNC_PID } }
    Set-Content $serverPidFile $env:PNC_PID
    Set-Content $serverPortFile 18001
    if ((Resolve-BackendPort) -ne 18001) { throw 'custom port' }
    $null = New-Item -Type Directory -Path (Join-Path $repo 'packages')
    foreach ($tree in 'apps/server/dist/routes','packages/shared/dist/lib') {
      $dir = New-Item -Type Directory -Force -Path (Join-Path $repo $tree)
      $file = New-Item -Type File -Path (Join-Path $dir.FullName 'test.js')
      if (!(Test-ProcessStale -ProcessId $PID -Backend)) { throw $tree }
      $file.LastWriteTime = (Get-Date).AddDays(-1)
      if (Test-ProcessStale -ProcessId $PID -Backend) { throw 'old build' }
    }
    'ok'
  `;
  expect(execFileSync('pwsh', ['-NoProfile','-NonInteractive','-Command',check], {
    windowsHide:true, encoding:'utf8', env:{...process.env,PNC_SCRIPT:script,PNC_FIXTURE:dir,PNC_PID:String(process.pid)},
  }).trim()).toBe('ok');
});
