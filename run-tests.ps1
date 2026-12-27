# Runs test/run-tests.mjs on the DSH Electron runtime in Node mode (asar-aware).
# Writes only fixtures under this package; never touches the profile or user files.
#
# Set these two environment variables to the running DSH installation first, e.g.:
#   $env:DSH_NODE_EXECUTABLE = 'C:\path\to\DeepSeek Harness.exe'
#   $env:DSH_INSTALL_DIR = 'C:\path\to\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
param(
    [string[]]$TestArgs = @()
)
$ErrorActionPreference = 'Stop'

$node = $env:DSH_NODE_EXECUTABLE
$install = $env:DSH_INSTALL_DIR
if (-not $node -or -not (Test-Path -LiteralPath $node)) {
    Write-Error "Set DSH_NODE_EXECUTABLE to the DSH Electron executable (e.g. DeepSeek Harness.exe)."
    exit 2
}
if (-not $install) {
    Write-Error "Set DSH_INSTALL_DIR to the @deepseek-ai/dsh package directory inside the DSH installation."
    exit 2
}

$script = Join-Path $PSScriptRoot 'test\run-tests.mjs'
$quoted = @('"' + $script + '"') + ($TestArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' })

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $node
$start.Arguments = ($quoted -join ' ')
$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$start.EnvironmentVariables['DSH_INSTALL_DIR'] = $install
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
