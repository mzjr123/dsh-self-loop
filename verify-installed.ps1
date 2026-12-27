# Read-only post-install acceptance probe for dsh-self-loop.
# Runs tools/verify-installed.mjs on the DSH Electron runtime (Node mode).
# Never changes the profile, Sessions, prompt files, or installation.
#
# Requires DSH_NODE_EXECUTABLE (the DSH Electron executable). Optional args:
#   -VerifyArgs '--since','2026-12-24T00:30:00Z'
#   -VerifyArgs '--session','<id>','--json'
param(
    [string[]]$VerifyArgs = @()
)
$ErrorActionPreference = 'Stop'

$node = $env:DSH_NODE_EXECUTABLE
if (-not $node -or -not (Test-Path -LiteralPath $node)) {
    Write-Error "Set DSH_NODE_EXECUTABLE to the DSH Electron executable."
    exit 2
}

$script = Join-Path $PSScriptRoot 'tools\verify-installed.mjs'
$quoted = @('"' + $script + '"') + ($VerifyArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' })

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $node
$start.Arguments = ($quoted -join ' ')
$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
[Console]::Error.Write($stderr.Result)
exit $process.ExitCode
