# Read-only queries on worker threads.
#
# The dispatch loop is single-threaded: one 420 ms status read held every other panel
# behind it, and a refetch bug made that ~85% of the time (trace, 2026-11-19). Craig:
# "My other sibling apps have used multiple threads ... not lining them up 1 by 1".
#
# Shape: a few worker runspaces, each with the whole lib + handler tree loaded and the
# main thread's live state tables shared BY REFERENCE (AppState, AppPxeBootState, the
# PXE memo, the macOS admin cache, the job table, the log writer). An allowlisted query
# that arrives while a worker is free runs there; everything else - and every query
# while all workers are busy or still loading - runs inline on the main thread exactly
# as before. Writes never leave the main thread, so they keep their order.
#
# A command joins the allowlist only when it (a) changes nothing a later command reads
# from memory, and (b) reads no main-thread state that is REPLACED rather than mutated
# (a worker holds the object it was given - e.g. the tracker payload cache is swapped
# wholesale, so GetAria2TrackerCatalog stays inline).
#
# WDK_SIDECAR_WORKERS=0 at launch turns the pool off (everything inline).

$script:AppSidecarParallelCommands = @(
    'GetPxeBootPluginConfig'
    'GetPxeBootPluginStatus'
    'GetPxeBootTaskSequences'
    'GetPxeBootLogTail'
    'GetPxeBootImagingClients'
    'GetPxeBootImagingClientLog'
    'GetPxeBootHttpAccessTail'
    'GetPxeBootBrandingStatus'
    'GetPxeBootWimLibrary'
    'ListPxeBootIsos'
    'ListPxeBootLinuxNetboot'
    'GetEvalIsoCatalog'
    'GetTaskSequenceStepLibrary'
    'GetPathFreeSpace'
)

$script:AppSidecarWorkers = [System.Collections.Generic.List[hashtable]]::new()
$script:AppSidecarWorkersOpen = $false

# Runs once in each worker runspace, at global scope, so the libs' $script: variables
# and functions land where every later command sees them.
$script:AppSidecarWorkerInit = @'
param($SidecarRoot, $LibOrder, $Shared)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:SidecarRoot = $SidecarRoot
$script:AppSidecarProjectRoot = Split-Path -Parent $SidecarRoot
$ProjectRoot = $script:AppSidecarProjectRoot
. (Join-Path $SidecarRoot 'product-identity.ps1')
$script:AppSidecarStartedPxeServices = $false
$script:AppSidecarStartedAria2 = $false
$script:AppState = $Shared.AppState
foreach ($lib in $LibOrder) { . (Join-Path (Join-Path $SidecarRoot 'lib') $lib) }
foreach ($h in (Get-ChildItem -Path (Join-Path $SidecarRoot 'handlers') -Filter '*.ps1' -File | Sort-Object Name)) { . $h.FullName }
# The main thread's live tables, by reference - not the fresh copies the libs just made.
$script:AppState = $Shared.AppState
$script:AppPxeBootState = $Shared.AppPxeBootState
$script:AppPxeBootMemo = $Shared.AppPxeBootMemo
$script:AppMacOsAdminCredentialCache = $Shared.AppMacOsAdminCredentialCache
$script:AppSharedSecretVaultState = $Shared.AppSharedSecretVaultState
$script:AppSidecarJobs = $Shared.AppSidecarJobs
$script:AppSidecarLogWriter = $Shared.LogWriter
$script:AppSidecarLogFilePath = $Shared.LogFilePath
$script:AppSidecarLogFileTried = $true
$script:AppSidecarIsWorker = $true
'@

function Test-AppSidecarParallelCommand {
    param([Parameter(Mandatory)][string]$Cmd)
    return ($script:AppSidecarParallelCommands -contains $Cmd)
}

function Initialize-AppSidecarWorkers {
    <#
        Start the worker runspaces loading in the background (~1 s of dot-sourcing each,
        off the main thread). Until a worker reports ready, its share of the queries
        simply runs inline. Call after the vault is initialised and before the loop.
    #>
    param([int]$Count = 3, [Parameter(Mandatory)][string[]]$LibOrder)
    if ($env:WDK_SIDECAR_WORKERS -eq '0') {
        Write-SidecarLog 'workers: off (WDK_SIDECAR_WORKERS=0) - every command runs inline'
        return
    }
    # Shared tables must be safe for several threads. Re-pointed here, in the main
    # scope, so the main thread and every worker hold the same synchronized object.
    $script:AppState = [hashtable]::Synchronized($script:AppState)
    $script:AppPxeBootState = [hashtable]::Synchronized($script:AppPxeBootState)
    $script:AppPxeBootMemo = [hashtable]::Synchronized($script:AppPxeBootMemo)
    $script:AppMacOsAdminCredentialCache = [hashtable]::Synchronized($script:AppMacOsAdminCredentialCache)
    $script:AppSidecarJobs = [hashtable]::Synchronized($script:AppSidecarJobs)
    if (-not $script:AppState['RuntimeConfig']) { $script:AppState['RuntimeConfig'] = @{} }
    $script:AppState['RuntimeConfig'] = [hashtable]::Synchronized($script:AppState['RuntimeConfig'])
    [void](Get-AppSidecarLogFilePath)
    $shared = @{
        AppState                     = $script:AppState
        AppPxeBootState              = $script:AppPxeBootState
        AppPxeBootMemo               = $script:AppPxeBootMemo
        AppMacOsAdminCredentialCache = $script:AppMacOsAdminCredentialCache
        AppSharedSecretVaultState    = $script:AppSharedSecretVaultState
        AppSidecarJobs               = $script:AppSidecarJobs
        LogWriter                    = $script:AppSidecarLogWriter
        LogFilePath                  = $script:AppSidecarLogFilePath
    }
    for ($i = 1; $i -le $Count; $i++) {
        $rs = [runspacefactory]::CreateRunspace()
        $rs.Name = "wdk-worker-$i"
        $rs.Open()
        $ps = [powershell]::Create()
        $ps.Runspace = $rs
        [void]$ps.AddScript($script:AppSidecarWorkerInit, $false).AddArgument([string]$script:SidecarRoot).AddArgument($LibOrder).AddArgument($shared)
        $handle = $ps.BeginInvoke()
        $script:AppSidecarWorkers.Add(@{
                name      = "worker-$i"
                runspace  = $rs
                ps        = $ps
                handle    = $handle
                state     = 'loading'
                startedAt = Get-Date
                cmd       = $null
                id        = 0
            })
    }
    Write-SidecarLog "workers: $Count loading in the background"
}

function Sync-AppSidecarWorkers {
    # Reap finished work: a loaded worker becomes ready, a finished command frees it.
    foreach ($w in $script:AppSidecarWorkers) {
        if ($w.state -notin @('loading', 'busy')) { continue }
        if (-not $w.handle.IsCompleted) { continue }
        try { [void]$w.ps.EndInvoke($w.handle) } catch {
            Write-SidecarLog "workers: $($w.name) $($w.state) threw - $($_.Exception.Message)"
        }
        $errs = @($w.ps.Streams.Error)
        if ($w.state -eq 'loading') {
            if ($errs.Count -gt 0) {
                $w.state = 'failed'
                Write-SidecarLog "workers: $($w.name) failed to load - $($errs[0].Exception.Message)"
                try { $w.ps.Dispose(); $w.runspace.Dispose() } catch { }
                continue
            }
            $w.state = 'ready'
            Write-SidecarLog "workers: $($w.name) ready (+$([int]((Get-Date) - $w.startedAt).TotalMilliseconds)ms)"
        } else {
            # The handler already answered (or Invoke-SidecarCommand sent the error);
            # stray non-terminating errors are only worth a verbose line.
            if ($errs.Count -gt 0) {
                Write-SidecarLogVerbose "workers: $($w.cmd) ($($w.id)) on $($w.name) - $($errs[0].Exception.Message)"
            }
            $w.state = 'ready'
            $w.cmd = $null
        }
        $w.ps.Streams.ClearStreams()
        $w.ps.Commands.Clear()
    }
}

function Start-AppSidecarWorkerRequest {
    <# Hand a query to a free worker. $false = none free; the caller runs it inline. #>
    param([int]$Id, [Parameter(Mandatory)][string]$Cmd, $Params)
    foreach ($w in $script:AppSidecarWorkers) {
        if ($w.state -ne 'ready') { continue }
        $w.ps.Commands.Clear()
        [void]$w.ps.AddScript('param($Id, $Cmd, $Params) $g = [WinDeployKitSidecar.SidecarHost]::Gate; $g.EnterReadLock(); try { Invoke-SidecarCommand -Id $Id -Cmd $Cmd -Params $Params } finally { $g.ExitReadLock() }', $false).AddArgument($Id).AddArgument($Cmd).AddArgument($Params)
        $w.state = 'busy'
        $w.cmd = $Cmd
        $w.id = $Id
        $w.handle = $w.ps.BeginInvoke()
        return $true
    }
    return $false
}

function Stop-AppSidecarWorkers {
    foreach ($w in $script:AppSidecarWorkers) {
        try { $w.ps.Stop() } catch { }
        try { $w.ps.Dispose() } catch { }
        try { $w.runspace.Dispose() } catch { }
    }
    $script:AppSidecarWorkers.Clear()
}

function Invoke-SidecarCommand {
    # One request, start to finish - on the main thread or a worker. Lives here (not in
    # the entry script) so workers have it too.
    param([int]$Id, [string]$Cmd, $Params)

    Write-SidecarIpcBegin -Cmd $Cmd -Id $Id
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $outcome = 'ok'
    try {
        $handler = "Handle-$Cmd"
        if (-not (Test-AppSidecarCommand $handler)) {
            Write-SidecarLog "IPC: unknown command $Cmd ($Id)"
            Write-SidecarError -Id $Id -Message "Unknown command: $Cmd" -Code 'UNKNOWN'
            return
        }
        try {
            & $handler -Id $Id -Params ($Params ?? @{})
        } catch {
            $outcome = 'error'
            Write-SidecarLog "IPC: $Cmd failed - $($_.Exception.Message)"
            Write-SidecarError -Id $Id -Message $_.Exception.Message -Code 'UNKNOWN'
        }
    } finally {
        $sw.Stop()
        Write-SidecarIpcComplete -Cmd $Cmd -Id $Id -ElapsedMs $sw.ElapsedMilliseconds -Outcome $outcome
    }
}
