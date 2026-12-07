param([string]$ScriptPath = (Join-Path $PSScriptRoot 'runtime.mjs'))
$ErrorActionPreference = 'Stop'
if (-not $env:DSH_NODE_EXECUTABLE) { throw 'Set DSH_NODE_EXECUTABLE to the DSH Node/Electron executable' }
if (-not $env:DSH_INSTALL_DIR) { throw 'Set DSH_INSTALL_DIR to the running DSH CLI package directory' }
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:DSH_NODE_EXECUTABLE
$start.Arguments = '"' + (Resolve-Path -LiteralPath $ScriptPath).Path + '"'
$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
[Console]::Error.Write($stderr.Result)
exit $process.ExitCode
