# Sidecar IPC handlers -- Plugin.PxeBoot
# Mechanically extracted from the sidecar entry script (2026-08 handler split).
# Functions only -- no top-level code. Dispatch resolves Handle-$Cmd by name at call time.

# Standalone-load shim: scripts dot-source lib subsets in any order, and this lib
# calls Test-AppSidecarCommand (the fast Get-Command). Full version in AppPaths.ps1;
# this fallback is plain Get-Command, correct just slower. Same pattern as the
# Write-SidecarLog no-op shims.
if (-not (Get-Command Test-AppSidecarCommand -ErrorAction SilentlyContinue)) {
    function Test-AppSidecarCommand {
        param([Parameter(Mandatory)][string]$Name)
        [bool](Get-Command -Name $Name -ErrorAction SilentlyContinue)
    }
}

function Handle-GetPathFreeSpace {
    param([int]$Id, $Params)
    # Free/total bytes on the volume backing a path (image library root by
    # default). Used for download pre-flight checks. Read-only, best-effort.
    $path = Get-AppSidecarParam -Params $Params -Name 'path'
    if (-not $path) {
        Set-AppImageLibraryRuntimeRootFromParams -Params $Params
        $path = Get-AppImageLibraryRoot -NoCreate
    }
    $path = [string]$path
    $free = $null; $total = $null; $ok = $false
    try {
        $probe = $path
        # Walk up to an existing ancestor so DriveInfo resolves even before the
        # target folder is created.
        while ($probe -and -not (Test-Path -LiteralPath $probe)) {
            $parent = Split-Path -Parent $probe
            if (-not $parent -or $parent -eq $probe) { break }
            $probe = $parent
        }
        $rootPath = [System.IO.Path]::GetPathRoot((Resolve-Path -LiteralPath $probe -ErrorAction Stop).Path)
        $drive = [System.IO.DriveInfo]::new($rootPath)
        $free = [long]$drive.AvailableFreeSpace
        $total = [long]$drive.TotalSize
        $ok = $true
    } catch {
        Write-SidecarLog "GetPathFreeSpace: $($_.Exception.Message)"
    }
    Write-SidecarResponse -Id $Id -Data @{ ok = $ok; path = $path; freeBytes = $free; totalBytes = $total }
}

function Handle-SetImageLibraryRoot {
    param([int]$Id, $Params)
    # Persist the user-chosen ISO & driver root into runtime config so promote,
    # import, Caddy routes, and the SMB share all agree with the UI.
    $root = Get-AppSidecarParam -Params $Params -Name 'imageLibraryRoot'
    if (-not $root) {
        $root = Get-AppSidecarParam -Params $Params -Name 'root'
    }
    if ($root) {
        Set-AppImageLibraryRuntimeRoot -Root ([string]$root)
    }
    $effective = Get-AppImageLibraryRoot -NoCreate
    Write-SidecarResponse -Id $Id -Data @{ ok = $true; imageLibraryRoot = $effective }
}

function Handle-GetPxeBootPluginConfig {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $data = Get-AppPxeBootPluginConfig
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-SetPxeBootPluginConfig {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $httpPort = Get-AppSidecarParam -Params $Params -Name 'httpPort'
    $interfaceId = Get-AppSidecarParam -Params $Params -Name 'interfaceId'
    $deployMenuUrl = Get-AppSidecarParam -Params $Params -Name 'deployMenuUrl'
    $tftpd64Path = Get-AppSidecarParam -Params $Params -Name 'tftpd64Path'
    $tftpMode = Get-AppSidecarParam -Params $Params -Name 'tftpMode'
    $tftpBootFile = Get-AppSidecarParam -Params $Params -Name 'tftpBootFile'
    $autoBootDefault = Get-AppSidecarParam -Params $Params -Name 'autoBootDefault'
    $smbShareEnabled = Get-AppSidecarParam -Params $Params -Name 'smbShareEnabled'
    $smbOverlayEnabled = Get-AppSidecarParam -Params $Params -Name 'smbOverlayEnabled'
    $deployOverlayCreds = Get-AppSidecarParam -Params $Params -Name 'deployOverlayCreds'
    $deployOverlayShare = Get-AppSidecarParam -Params $Params -Name 'deployOverlayShare'
    $isoMountServe = Get-AppSidecarParam -Params $Params -Name 'isoMountServe'
    $skipMenuRegen = Get-AppSidecarParam -Params $Params -Name 'skipMenuRegen'
    $setParams = @{
        HttpPort         = $(if ($null -ne $httpPort) { [int]$httpPort } else { 8080 })
        InterfaceId      = $(if ($interfaceId) { [string]$interfaceId } else { $null })
        DeployMenuUrl    = $(if ($deployMenuUrl) { [string]$deployMenuUrl } else { $null })
        Tftpd64Path      = $(if ($tftpd64Path) { [string]$tftpd64Path } else { $null })
        TftpMode         = $(if ($tftpMode) { [string]$tftpMode } else { 'router' })
        SkipMenuRegen    = ([bool]$skipMenuRegen)
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'tftpBootFile') {
        $setParams['TftpBootFile'] = [string]$tftpBootFile
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'autoBootDefault') {
        $setParams['AutoBootDefault'] = [bool]$autoBootDefault
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'smbShareEnabled') {
        $setParams['SmbShareEnabled'] = [bool]$smbShareEnabled
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'smbOverlayEnabled') {
        $setParams['SmbOverlayEnabled'] = [bool]$smbOverlayEnabled
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'deployOverlayCreds') {
        $setParams['DeployOverlayCreds'] = [string]$deployOverlayCreds
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'tftpAdminCreds') {
        $setParams['TftpAdminCreds'] = [string](Get-AppSidecarParam -Params $Params -Name 'tftpAdminCreds')
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'deployClientInject') {
        $setParams['DeployClientInject'] = [bool](Get-AppSidecarParam -Params $Params -Name 'deployClientInject')
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'deployOverlayShare') {
        $setParams['DeployOverlayShare'] = [string]$deployOverlayShare
    }
    if (Test-AppSidecarParamPresent -Params $Params -Name 'isoMountServe') {
        $setParams['IsoMountServe'] = [bool]$isoMountServe
    }
    $data = Set-AppPxeBootPluginConfig @setParams
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootPluginStatus {
    param([int]$Id, $Params)
    $data = Get-AppPxeBootStatus -SkipCatalogSync -SkipLayoutProbe -SkipHeavyChecks
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootLogTail {
    param([int]$Id, $Params)
    $maxLines = Get-AppSidecarParam -Params $Params -Name 'maxLines'
    $n = 200
    if ($maxLines) { [void][int]::TryParse([string]$maxLines, [ref]$n) }
    $data = Get-AppPxeBootLogTail -MaxLines $n
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootImagingClients {
    param([int]$Id, $Params)
    $data = @{ clients = @(Get-AppPxeBootImagingClients) }
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootImagingClientLog {
    param([int]$Id, $Params)
    $serial = Get-AppSidecarParam -Params $Params -Name 'serial'
    $maxLines = Get-AppSidecarParam -Params $Params -Name 'maxLines'
    $n = 300
    if ($maxLines) { [void][int]::TryParse([string]$maxLines, [ref]$n) }
    $data = Get-AppPxeBootImagingClientLog -Serial ([string]$serial) -MaxLines $n
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ClearPxeBootImagingLogs {
    param([int]$Id, $Params)
    $data = Clear-AppPxeBootImagingLogs
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-StartPxeBootServices {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $httpOnly = Get-AppSidecarParam -Params $Params -Name 'httpOnly'
    $tftpOnly = Get-AppSidecarParam -Params $Params -Name 'tftpOnly'
    $minimal = Get-AppSidecarParam -Params $Params -Name 'minimal'
    # Before the admin prompt, and before a job is started.
    if (-not $minimal) { Assert-AppImageLibraryWritable }
    # Off the dispatch thread wherever possible: a start is 5-16s of mounts, daemons
    # and share provisioning, and while it ran every other panel queued behind it.
    # The one case that cannot move is a macOS box with no saved admin password - that
    # dialog has to come from this process (see Test-AppPxeBootServiceStartNeedsPrompt).
    $canBackground = (Test-AppSidecarCommand Start-AppSidecarJob) -and
        -not (Test-AppPxeBootServiceStartNeedsPrompt -HttpOnly:([bool]$httpOnly) -Minimal:([bool]$minimal))
    $data = if ($canBackground) {
        # The ingest listener must outlive the child: start (or reuse) it in THIS
        # process and hand the child the port for the Caddyfile. Without this, every
        # WinPE log push 502'd the moment the start job exited (2026-08-24).
        $parentIngestPort = Start-AppPxeBootImagingLogIngest
        Start-AppSidecarJob -Name 'pxe-services' -FunctionName 'Start-AppPxeBootServices' -TimeoutMinutes 5 `
            -Arguments @{ HttpOnly = [bool]$httpOnly; TftpOnly = [bool]$tftpOnly; Minimal = [bool]$minimal; IngestPort = [int]$parentIngestPort } `
            -OnComplete {
                param($ok, $result, $err)
                # The badges must reflect what the child actually did, not what this
                # process remembered from before it ran.
                if (Test-AppSidecarCommand Clear-AppPxeBootMemo) { Clear-AppPxeBootMemo }
            }
    } else {
        Start-AppPxeBootServices `
            -HttpOnly:([bool]$httpOnly) `
            -TftpOnly:([bool]$tftpOnly) `
            -Minimal:([bool]$minimal)
    }
    # This process owns them now, so it is allowed to stop them on the way out.
    $script:AppSidecarStartedPxeServices = $true
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-StopPxeBootServices {
    param([int]$Id, $Params)
    $httpOnly = Get-AppSidecarParam -Params $Params -Name 'httpOnly'
    $tftpOnly = Get-AppSidecarParam -Params $Params -Name 'tftpOnly'
    $minimal = Get-AppSidecarParam -Params $Params -Name 'minimal'
    Stop-AppPxeBootServices `
        -HttpOnly:([bool]$httpOnly) `
        -TftpOnly:([bool]$tftpOnly) `
        -Minimal:([bool]$minimal) | Out-Null
    $data = Get-AppPxeBootStatus
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-UpdatePxeBootDeploymentShare {
    <#
    .SYNOPSIS
        "Update Deployment Share" - the Action / right-click verb on Netboot and on the
        share root. Everything a Start regenerates, with nothing stopped or started, so
        it is safe while devices are imaging. See Update-AppPxeBootDeploymentShare.
    .NOTES
        Inline on purpose, unlike Start: the macOS share ensure may need the admin dialog
        (this process only), and the ISO mounts it re-asserts must land in THIS process's
        state so housekeeping and the Caddyfile writer see them.
    #>
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    Assert-AppImageLibraryWritable
    Write-SidecarResponse -Id $Id -Data (Update-AppPxeBootDeploymentShare)
}

function Handle-RestartPxeBootServices {
    <#
    .SYNOPSIS
        Stop + Start with a freshly read LAN IP; the Deploy$ share and ISO mounts stay up.
    .NOTES
        Refuses while devices are imaging unless force is set: the panel shows who is
        mid-image, asks, and calls again with force=true. Same backgrounding rule as Start
        (child pwsh unless macOS needs the admin dialog from this process) and the same
        'pxe-services' job name, so the panel's one job-finished path serves both.
    #>
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $force = [bool](Get-AppSidecarParam -Params $Params -Name 'force')
    if (-not $force) {
        $active = @(Get-AppPxeBootImagingClients | Where-Object { $_.active })
        if ($active.Count -gt 0) {
            Write-SidecarLog "PXE boot: restart held - $($active.Count) device(s) imaging right now; asking first"
            Write-SidecarResponse -Id $Id -Data @{
                blocked              = $true
                imagingClientsActive = $active.Count
                clients              = @($active | ForEach-Object {
                        @{ serial = [string]$_.serial; model = [string]$_.model; ip = [string]$_.ip; lastLine = [string]$_.lastLine }
                    })
            }
            return
        }
    }
    # Before the stop half: a restart that cannot start again must not stop anything.
    Assert-AppImageLibraryWritable
    $canBackground = (Test-AppSidecarCommand Start-AppSidecarJob) -and -not (Test-AppPxeBootServiceStartNeedsPrompt)
    $data = if ($canBackground) {
        # As in Start: the ingest listener must outlive the child, so it is started (or
        # reused) here and the child gets the port for the Caddyfile.
        $parentIngestPort = Start-AppPxeBootImagingLogIngest
        Start-AppSidecarJob -Name 'pxe-services' -FunctionName 'Restart-AppPxeBootServices' -TimeoutMinutes 5 `
            -Arguments @{ IngestPort = [int]$parentIngestPort } `
            -OnComplete {
                param($ok, $result, $err)
                if (Test-AppSidecarCommand Clear-AppPxeBootMemo) { Clear-AppPxeBootMemo }
            }
    } else {
        Restart-AppPxeBootServices
    }
    $script:AppSidecarStartedPxeServices = $true
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-OpenPxeBootStoreFolder {
    param([int]$Id, $Params)
    $data = Open-AppPxeBootStoreFolder
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-RevealSmbdForFullDiskAccess {
    param([int]$Id, $Params)
    $data = Reveal-AppPxeBootMacOsSmbd
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootWimLibrary {
    param([int]$Id, $Params)
    $data = Get-AppPxeBootWimLibraryResponse
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ImportPxeBootWimBootAssets {
    param([int]$Id, $Params)
    $wimFileName = Get-AppSidecarParam -Params $Params -Name 'wimFileName'
    $sourceDirectory = Get-AppSidecarParam -Params $Params -Name 'sourceDirectory'
    if (-not $wimFileName) { throw 'ImportPxeBootWimBootAssets: wimFileName required.' }
    if (-not $sourceDirectory) { throw 'ImportPxeBootWimBootAssets: sourceDirectory required.' }
    $data = Import-AppPxeBootWimBootAssets `
        -WimFileName ([string]$wimFileName) `
        -SourceDirectory ([string]$sourceDirectory)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ExportPxeBootWimBootAssets {
    param([int]$Id, $Params)
    $wimFileName = Get-AppSidecarParam -Params $Params -Name 'wimFileName'
    if (-not $wimFileName) { throw 'ExportPxeBootWimBootAssets: wimFileName required.' }
    $data = Export-AppPxeBootWimBootAssets -WimFileName ([string]$wimFileName)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ImportPxeBootWim {
    param([int]$Id, $Params)
    $sourcePath = Get-AppSidecarParam -Params $Params -Name 'sourcePath'
    if (-not $sourcePath) { throw 'ImportPxeBootWim: sourcePath required.' }
    $targetFileName = Get-AppSidecarParam -Params $Params -Name 'targetFileName'
    $replaceExisting = Get-AppSidecarParam -Params $Params -Name 'replaceExisting'
    $data = Import-AppPxeBootWim `
        -SourcePath ([string]$sourcePath) `
        -TargetFileName $(if ($targetFileName) { [string]$targetFileName } else { $null }) `
        -ReplaceExisting:([bool]$replaceExisting)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-RemovePxeBootWim {
    param([int]$Id, $Params)
    $fileName = Get-AppSidecarParam -Params $Params -Name 'fileName'
    if (-not $fileName) { throw 'RemovePxeBootWim: fileName required.' }
    $data = Remove-AppPxeBootWim -FileName ([string]$fileName)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ListPxeBootIsoWims {
    param([int]$Id, $Params)
    $isoPath = Get-AppSidecarParam -Params $Params -Name 'isoPath'
    if (-not $isoPath) { throw 'ListPxeBootIsoWims: isoPath required.' }
    $data = Get-AppPxeBootIsoWimList -IsoPath ([string]$isoPath)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ImportPxeBootWimFromIso {
    param([int]$Id, $Params)
    $isoPath = Get-AppSidecarParam -Params $Params -Name 'isoPath'
    $wimPath = Get-AppSidecarParam -Params $Params -Name 'wimPath'
    if (-not $isoPath) { throw 'ImportPxeBootWimFromIso: isoPath required.' }
    if (-not $wimPath) { throw 'ImportPxeBootWimFromIso: wimPath required.' }
    $targetFileName = Get-AppSidecarParam -Params $Params -Name 'targetFileName'
    $replaceExisting = Get-AppSidecarParam -Params $Params -Name 'replaceExisting'
    $data = Import-AppPxeBootWimFromIso `
        -IsoPath ([string]$isoPath) `
        -WimPath ([string]$wimPath) `
        -TargetFileName $(if ($targetFileName) { [string]$targetFileName } else { $null }) `
        -ReplaceExisting:([bool]$replaceExisting)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ImportPxeBootIso {
    param([int]$Id, $Params)
    $sourcePath = Get-AppSidecarParam -Params $Params -Name 'sourcePath'
    if (-not $sourcePath) { throw 'ImportPxeBootIso: sourcePath required.' }
    $targetFileName = Get-AppSidecarParam -Params $Params -Name 'targetFileName'
    $replaceExisting = Get-AppSidecarParam -Params $Params -Name 'replaceExisting'
    $data = Import-AppPxeBootIso `
        -SourcePath ([string]$sourcePath) `
        -TargetFileName $(if ($targetFileName) { [string]$targetFileName } else { $null }) `
        -ReplaceExisting:([bool]$replaceExisting)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-RemovePxeBootIso {
    param([int]$Id, $Params)
    $fileName = Get-AppSidecarParam -Params $Params -Name 'fileName'
    if (-not $fileName) { throw 'RemovePxeBootIso: fileName required.' }
    $data = Remove-AppPxeBootIso -FileName ([string]$fileName)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-OpenPxeBootWimFolder {
    param([int]$Id, $Params)
    $data = Open-AppPxeBootWimFolder
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-OpenPxeBootIsoFolder {
    param([int]$Id, $Params)
    $data = Open-AppPxeBootIsoFolder
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-OpenPxeBootDriversFolder {
    param([int]$Id, $Params)
    $data = Open-AppPxeBootDriversFolder
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ImportPxeBootTsScript {
    param([int]$Id, $Params)
    $sourcePath = Get-AppSidecarParam -Params $Params -Name 'sourcePath'
    if (-not $sourcePath) { throw 'ImportPxeBootTsScript: sourcePath required.' }
    $targetFileName = Get-AppSidecarParam -Params $Params -Name 'targetFileName'
    $replaceExisting = Get-AppSidecarParam -Params $Params -Name 'replaceExisting'
    $data = Import-AppPxeBootTsScript `
        -SourcePath ([string]$sourcePath) `
        -TargetFileName $(if ($targetFileName) { [string]$targetFileName } else { $null }) `
        -ReplaceExisting:([bool]$replaceExisting)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-RemovePxeBootTsScript {
    param([int]$Id, $Params)
    $fileName = Get-AppSidecarParam -Params $Params -Name 'fileName'
    if (-not $fileName) { throw 'RemovePxeBootTsScript: fileName required.' }
    $data = Remove-AppPxeBootTsScript -FileName ([string]$fileName)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-OpenPxeBootTsScriptsFolder {
    param([int]$Id, $Params)
    $data = Open-AppPxeBootTsScriptsFolder
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootOptionalAssets {
    param([int]$Id, $Params)
    $data = Get-AppPxeBootOptionalAssetsStatus
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-DownloadPxeBootOptionalAsset {
    param([int]$Id, $Params)
    $assetId = Get-AppSidecarParam -Params $Params -Name 'assetId'
    if (-not $assetId) { throw 'DownloadPxeBootOptionalAsset: assetId required.' }
    $replaceExisting = Get-AppSidecarParam -Params $Params -Name 'replaceExisting'
    $data = Download-AppPxeBootOptionalAsset -AssetId ([string]$assetId) -ReplaceExisting:([bool]$replaceExisting)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-EnsurePxeBootCaddy {
    param([int]$Id, $Params)
    if (-not (Test-AppPxeBootPluginEnabled)) {
        Write-SidecarResponse -Id $Id -Data @{ ok = $false; skipped = $true; reason = 'not-enabled' }
        return
    }
    $data = Ensure-AppPxeBootCaddy
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-EnsurePxeBootTftpd64 {
    param([int]$Id, $Params)
    if (-not (Test-AppPxeBootPluginEnabled)) {
        Write-SidecarResponse -Id $Id -Data @{ ok = $false; skipped = $true; reason = 'not-enabled' }
        return
    }
    $data = Ensure-AppPxeBootTftpd64
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-SetPxeBootDefaultWim {
    param([int]$Id, $Params)
    $clear = Get-AppSidecarParam -Params $Params -Name 'clear'
    $fileName = Get-AppSidecarParam -Params $Params -Name 'fileName'
    if ($clear) {
        $data = Set-AppPxeBootDefaultWim -Clear
    } elseif ($fileName) {
        $data = Set-AppPxeBootDefaultWim -FileName ([string]$fileName)
    } else {
        $data = Set-AppPxeBootDefaultWim -Clear
    }
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootTaskSequences {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    Write-SidecarResponse -Id $Id -Data (Get-AppPxeBootTaskSequencesPayload)
}

function Handle-SavePxeBootTaskSequences {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $sequences = Get-AppSidecarParam -Params $Params -Name 'sequences'
    # $null = param missing (malformed call - refuse, never wipe the store).
    # An empty ARRAY is a legitimate "delete them all" save (Craig, 2026-08-20).
    if ($null -eq $sequences) { throw 'SavePxeBootTaskSequences: sequences is required.' }
    $list = @()
    if ($sequences -is [System.Collections.IEnumerable] -and -not ($sequences -is [string])) {
        foreach ($s in $sequences) { if ($s) { $list += , $s } }
    }
    $defaultId = Get-AppSidecarParam -Params $Params -Name 'defaultSequenceId'
    $null = Save-AppPxeBootTaskSequences -Sequences $list -DefaultSequenceId ([string]$defaultId)
    Write-SidecarResponse -Id $Id -Data (Get-AppPxeBootTaskSequencesPayload)
}

function Handle-GetEvalIsoCatalog {
    param([int]$Id, $Params)
    # The catalog reports what is already on disk, so the image library root the UI
    # is showing has to be in effect before we look.
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $data = Get-AppEvalIsoCatalog
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-RefreshEvalIsoCatalog {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $requested = Get-AppSidecarParam -Params $Params -Name 'products'
    $list = @()
    if ($requested) { $list = @($requested | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ }) }
    $data = if ($list.Count -gt 0) {
        Start-AppEvalIsoCatalogRefreshJob -ProductIds $list
    } else {
        Start-AppEvalIsoCatalogRefreshJob
    }
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-StartEvalIsoDownloadAll {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $data = Start-AppEvalIsoDownloadAll
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-StartEvalIsoDownload {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $isoId = Get-AppSidecarParam -Params $Params -Name 'id'
    if ([string]::IsNullOrWhiteSpace([string]$isoId)) { throw 'StartEvalIsoDownload: id required.' }
    $data = Start-AppEvalIsoDownload -Id ([string]$isoId)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ClearPxeBootLogTail {
    param([int]$Id, $Params)
    $data = Clear-AppPxeBootLogTail
    Write-SidecarResponse -Id $Id -Data $data
}

function Update-AppPxeBootBrandingPublish {
    # Republish so a change reaches the next boot without a service restart. A boot
    # image's own branding also moves its menu entry's initrd lines (deploy/wim/<key>/),
    # so that case rewrites the menu too.
    param([string]$WimName)
    try { Write-AppPxeBootWimOverlayRuntimeAssets -LanIp (Get-AppPxeBootLanIp) | Out-Null } catch { }
    if ($WimName) {
        try { Write-AppPxeBootMenuFiles | Out-Null } catch {
            Write-SidecarLog "PXE boot: menu rewrite after branding change failed - $($_.Exception.Message)"
        }
    }
}

function Handle-SetPxeBootBrandingImage {
    <#
    .SYNOPSIS
        Import the WinPE background shown behind the deploy client. Injected as an
        overlay at boot - the imported boot WIM is not modified.
    #>
    param([int]$Id, $Params)
    $sourcePath = [string](Get-AppSidecarParam -Params $Params -Name 'sourcePath')
    if ([string]::IsNullOrWhiteSpace($sourcePath)) { throw 'SetPxeBootBrandingImage: sourcePath required.' }
    $wimName = [string](Get-AppSidecarParam -Params $Params -Name 'wimName')
    $data = Set-AppPxeBootBrandingImage -SourcePath $sourcePath -WimName $wimName
    Update-AppPxeBootBrandingPublish -WimName $wimName
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ClearPxeBootBrandingImage {
    param([int]$Id, $Params)
    $wimName = [string](Get-AppSidecarParam -Params $Params -Name 'wimName')
    $data = Clear-AppPxeBootBrandingImage -WimName $wimName
    Update-AppPxeBootBrandingPublish -WimName $wimName
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-SetPxeBootDeployUiTitle {
    param([int]$Id, $Params)
    $title = [string](Get-AppSidecarParam -Params $Params -Name 'title')
    $wimName = [string](Get-AppSidecarParam -Params $Params -Name 'wimName')
    $data = Set-AppPxeBootDeployUiTitle -Title $title -WimName $wimName
    Update-AppPxeBootBrandingPublish -WimName $wimName
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-SetPxeBootDeployUiColors {
    param([int]$Id, $Params)
    $accent = [string](Get-AppSidecarParam -Params $Params -Name 'accent')
    $panel = [string](Get-AppSidecarParam -Params $Params -Name 'panel')
    $wimName = [string](Get-AppSidecarParam -Params $Params -Name 'wimName')
    $data = Set-AppPxeBootDeployUiColors -Accent $accent -Panel $panel -WimName $wimName
    Update-AppPxeBootBrandingPublish -WimName $wimName
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetPxeBootHttpAccessTail {
    param([int]$Id, $Params)
    Write-SidecarResponse -Id $Id -Data (Get-AppPxeBootHttpAccessTail)
}

function Handle-GetPxeBootBrandingStatus {
    param([int]$Id, $Params)
    $wimName = [string](Get-AppSidecarParam -Params $Params -Name 'wimName')
    Write-SidecarResponse -Id $Id -Data (Get-AppPxeBootBrandingStatus -WimName $wimName)
}

function Handle-ListPxeBootInstallImages {
    <#
    .SYNOPSIS
        Install images a task sequence can deploy (ISOs on the share + WIMs/*.wim).
    .NOTES
        Default is the cheap read: directory listing plus the cached edition lists.
        refresh=true (or a sourceId) mounts what the cache does not cover and reads it
        with wimlib - seconds per ISO, once per ISO, so the panel asks for it behind a
        button rather than on every load.
    #>
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $refresh = [bool](Get-AppSidecarParam -Params $Params -Name 'refresh')
    $sourceId = ([string](Get-AppSidecarParam -Params $Params -Name 'sourceId')).Trim()
    $only = if ($sourceId) { @($sourceId) } else { $null }
    $entries = @(Get-AppPxeBootInstallImageCatalog -Read:($refresh -or [bool]$sourceId) -OnlySourceIds $only)
    $unread = @($entries | Where-Object { -not [bool]$_.imagesKnown })
    Write-SidecarResponse -Id $Id -Data @{
        images = @($entries)
        unread = $unread.Count
    }
}

function Handle-GetTaskSequenceStepLibrary {
    param([int]$Id, $Params)
    # Static catalog, split client/server - the menu caches it against the version.
    $data = Get-AppTaskSequenceStepLibraryLists
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-GetTaskSequenceStepFromLibrary {
    param([int]$Id, $Params)
    $entryId = Get-AppSidecarParam -Params $Params -Name 'entryId'
    if ([string]::IsNullOrWhiteSpace([string]$entryId)) { throw 'GetTaskSequenceStepFromLibrary: entryId required.' }
    $value = Get-AppSidecarParam -Params $Params -Name 'value'
    # Substitution and validation stay server-side so the UI cannot smuggle a command in.
    $data = Get-AppTaskSequenceStepFromLibrary -Id ([string]$entryId) -Value ([string]$value)
    Write-SidecarResponse -Id $Id -Data $data
}

function Handle-ListPxeBootLinuxNetboot {
    <#
    .SYNOPSIS
        Debian releases the app can PXE-install with no ISO: the catalog joined with what
        is in the store. Kernel + initrd come from the Debian mirror; so do drivers and
        packages at install time.
    #>
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    Write-SidecarResponse -Id $Id -Data @{
        entries = @(Get-AppPxeBootDebianNetbootCatalogStatus)
        mirror  = (Get-AppPxeBootDebianMirrorBase)
    }
}

function Handle-AddPxeBootLinuxNetboot {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $installerId = Get-AppSidecarParam -Params $Params -Name 'id'
    if (-not $installerId) {
        $codename = Get-AppSidecarParam -Params $Params -Name 'codename'
        $arch = Get-AppSidecarParam -Params $Params -Name 'arch'
        if (-not $codename -or -not $arch) { throw 'AddPxeBootLinuxNetboot: id (or codename and arch) required.' }
        $installerId = "debian-$codename-$arch"
    }
    $result = Add-AppPxeBootLinuxInstaller -Id ([string]$installerId)
    Write-SidecarResponse -Id $Id -Data @{
        updated  = [bool]$result.updated
        queued   = [bool]$result.queued
        fileName = [string]$result.fileName
        # Alpine: the background job's name - its job-finished event says when it lands.
        job      = if ($result.ContainsKey('job')) { [string]$result.job } else { '' }
        entries  = @(Get-AppPxeBootDebianNetbootCatalogStatus)
        mirror   = (Get-AppPxeBootDebianMirrorBase)
    }
}

function Handle-RemovePxeBootLinuxNetboot {
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    $installerId = Get-AppSidecarParam -Params $Params -Name 'id'
    if (-not $installerId) {
        $codename = Get-AppSidecarParam -Params $Params -Name 'codename'
        $arch = Get-AppSidecarParam -Params $Params -Name 'arch'
        if (-not $codename -or -not $arch) { throw 'RemovePxeBootLinuxNetboot: id (or codename and arch) required.' }
        $installerId = "debian-$codename-$arch"
    }
    Remove-AppPxeBootLinuxInstaller -Id ([string]$installerId) | Out-Null
    Write-SidecarResponse -Id $Id -Data @{
        entries = @(Get-AppPxeBootDebianNetbootCatalogStatus)
        mirror  = (Get-AppPxeBootDebianMirrorBase)
    }
}

function Handle-ListPxeBootIsos {
    <#
    .SYNOPSIS
        Just the ISOs in the store. GetPxeBootPluginStatus also answers this, but it
        costs ~2.6 s (process probes, mounts, adapter enumeration) where the inventory
        alone is ~3 ms - and a content panel only wants the list.
    #>
    param([int]$Id, $Params)
    Set-AppImageLibraryRuntimeRootFromParams -Params $Params
    Write-SidecarResponse -Id $Id -Data @{ isos = @(Get-AppPxeBootIsoInventory) }
}
