<#
.SYNOPSIS
    Serve app/ and testdata/library/ over HTTP so the web app can play the local test Library.

.DESCRIPTION
    Runs scripts\serve_testlib.py with the repo venv. It serves only app/ and testdata/library/
    (everything else in the repo answers 404), with byte ranges for iOS audio and no-cache headers.
    Build the Library first with .venv\Scripts\python scripts\make-testlib.py. Stop with Ctrl+C.

.PARAMETER Port
    TCP port to listen on (default 8000).

.PARAMETER Lan
    Listen on all interfaces (0.0.0.0) instead of 127.0.0.1, for testing from a phone on the
    same network. Windows Firewall may ask to allow Python the first time.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\serve-testlib.ps1
    powershell -ExecutionPolicy Bypass -File scripts\serve-testlib.ps1 -Port 8080 -Lan
#>
param(
    [int]$Port = 8000,
    [switch]$Lan
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$python = Join-Path $repoRoot '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    Write-Host "Python venv not found at $python. Create it first (see CLAUDE.md)." -ForegroundColor Red
    exit 1
}
if (-not (Test-Path (Join-Path $repoRoot 'testdata\library\index.json'))) {
    Write-Host 'testdata\library\index.json is missing: run .venv\Scripts\python scripts\make-testlib.py first.' -ForegroundColor Yellow
}

$bind = '127.0.0.1'
if ($Lan) { $bind = '0.0.0.0' }

$path = '/app/?lib=../testdata/library/'
Write-Host "Open: http://localhost:$Port$path" -ForegroundColor Green

if ($Lan) {
    # Skip loopback, link-local (169.254.x.x) and virtual adapters with no gateway (WSL, Hyper-V).
    $addresses = @(Get-NetIPConfiguration -ErrorAction SilentlyContinue |
        Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq 'Up' } |
        ForEach-Object { $_.IPv4Address.IPAddress })
    if ($addresses.Count -eq 0) {
        $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
            ForEach-Object { $_.IPAddress })
    }
    foreach ($ip in $addresses) {
        Write-Host "On your phone (same Wi-Fi): http://${ip}:$Port$path" -ForegroundColor Green
    }
    if ($addresses.Count -eq 0) {
        Write-Host 'Could not find a LAN IPv4 address; check ipconfig.' -ForegroundColor Yellow
    }
    Write-Host 'Note: plain http on a LAN IP is not a secure context, so on the phone there is no service worker and no storage.persist().' -ForegroundColor Yellow
}

& $python (Join-Path $PSScriptRoot 'serve_testlib.py') --port $Port --bind $bind
exit $LASTEXITCODE
