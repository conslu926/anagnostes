<#
.SYNOPSIS
    Start the Anagnostes worker automatically when you log on to Windows.

.DESCRIPTION
    Registers a Task Scheduler task "Anagnostes Worker" for the current user only. At logon it
    runs <repo>\.venv\Scripts\pythonw.exe -m anagnostes run from the repo folder, with no console
    window. The worker writes logs\worker.log and logs\status.json; check it any time with
        .venv\Scripts\python -m anagnostes status
    Running the script again replaces the task (same name), so it is safe to repeat. Only one
    worker ever runs: a second one (e.g. started by hand) sees the first and exits.

    The task runs only while you are logged on, as you, without administrator rights. It starts
    on battery and keeps running on battery, has no time limit, and is retried up to 3 times,
    1 minute apart, if Windows fails to start it. (Task Scheduler does not restart a worker that
    crashes after starting; `python -m anagnostes status` shows whether it is running.)

.PARAMETER Uninstall
    Stop the worker started by the task (if running) and remove the task.

.PARAMETER Start
    After installing, also start the worker now instead of waiting for the next logon.

.PARAMETER WhatIf
    Dry run: check the prerequisites and show the task that would be registered, change nothing.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Start
    powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -WhatIf
    powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Uninstall
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$Uninstall,
    [switch]$Start
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Anagnostes Worker'
$TaskPath = '\'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pythonw = Join-Path $repoRoot '.venv\Scripts\pythonw.exe'
$token = Join-Path $repoRoot 'secrets\token.json'
$user = "$env:USERDOMAIN\$env:USERNAME"

function Test-AccessDenied([System.Management.Automation.ErrorRecord]$Err) {
    $e = $Err.Exception
    while ($null -ne $e) {
        if ($e.HResult -eq -2147024891) { return $true }  # 0x80070005 E_ACCESSDENIED
        if ($e -is [System.UnauthorizedAccessException]) { return $true }
        $e = $e.InnerException
    }
    return ($Err.ToString() -match 'Access is denied|0x80070005')
}

function Write-AdminNeeded([string]$What) {
    Write-Host ""
    Write-Host "Windows refused to $What without administrator rights." -ForegroundColor Red
    Write-Host "Open PowerShell as administrator (Start menu > right-click Windows PowerShell >"
    Write-Host "Run as administrator) and run the same command again. The task still runs as"
    Write-Host "$user, only while you are logged on, and the worker does not get admin rights."
}

if ($Uninstall -and $Start) {
    Write-Host 'Use either -Uninstall or -Start, not both.' -ForegroundColor Red
    exit 2
}

$existing = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue

# ---- uninstall ---------------------------------------------------------------------------------
if ($Uninstall) {
    if ($null -eq $existing) {
        Write-Host "No task named '$TaskName' is installed. Nothing to do."
        exit 0
    }
    if ($PSCmdlet.ShouldProcess($TaskName, 'Stop the running worker and remove the task')) {
        try {
            if ($existing.State -eq 'Running') {
                # The worker resumes a half-converted item from work\ the next time it runs.
                Stop-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath
            }
            Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false
        } catch {
            if (Test-AccessDenied $_) { Write-AdminNeeded 'remove the task'; exit 1 }
            throw
        }
        Write-Host "Removed the task '$TaskName'. The worker no longer starts at logon."
        Write-Host "A worker you started by hand (if any) keeps running until you close it."
    }
    exit 0
}

# ---- install -----------------------------------------------------------------------------------
$missing = @()
if (-not (Test-Path -LiteralPath $pythonw -PathType Leaf)) {
    $missing += "  - $pythonw`n    The Python venv is missing. Create it first (see README.md and CLAUDE.md):`n" +
        "      py -3.12 -m venv .venv`n" +
        "      .venv\Scripts\python -m pip install -e worker[dev]"
}
if (-not (Test-Path -LiteralPath $token -PathType Leaf)) {
    $missing += "  - $token`n    The worker is not signed in to Google Drive yet. Follow" +
        " docs\google-setup.md, step H:`n" +
        "      .venv\Scripts\python -m anagnostes auth"
}
if ($missing.Count -gt 0) {
    Write-Host 'Cannot install the autostart task; this is missing:' -ForegroundColor Red
    $missing | ForEach-Object { Write-Host $_ }
    exit 1
}

$action = New-ScheduledTaskAction -Execute "`"$pythonw`"" -Argument '-m anagnostes run' `
    -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = 'PT30S'  # let the network and Drive for Desktop come up first
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings `
    -Description 'Anagnostes PC worker: converts Drive Inbox items to audio (python -m anagnostes run). Installed by scripts\install-autostart.ps1.'

$verb = 'Register'
if ($null -ne $existing) { $verb = 'Replace' }
if (-not $PSCmdlet.ShouldProcess($TaskName, "$verb the logon task")) {
    # -WhatIf: show what would be registered.
    Write-Host ""
    Write-Host "Task      : $TaskPath$TaskName ($verb)"
    Write-Host "Runs as   : $user, only while logged on, not elevated"
    Write-Host "Trigger   : at logon of $user, after 30 s"
    Write-Host "Command   : `"$pythonw`" -m anagnostes run"
    Write-Host "Start in  : $repoRoot"
    Write-Host "Settings  : start when available; runs on battery; no time limit;"
    Write-Host "            retry 3 times every 1 minute if it fails to start; one instance only"
    Write-Host "Logs      : $(Join-Path $repoRoot 'logs\worker.log'), status in logs\status.json"
    exit 0
}

try {
    Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -InputObject $task -Force |
        Out-Null
} catch {
    if (Test-AccessDenied $_) { Write-AdminNeeded 'create a logon task'; exit 1 }
    throw
}
Write-Host "Installed the task '$TaskName': the worker starts when $user logs on."

if ($Start) {
    Start-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath
    Write-Host 'Started the worker now.'
}
Write-Host ''
Write-Host 'Check it with:   .venv\Scripts\python -m anagnostes status'
Write-Host "Log file:        $(Join-Path $repoRoot 'logs\worker.log')"
Write-Host 'Remove it with:  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Uninstall'
exit 0
