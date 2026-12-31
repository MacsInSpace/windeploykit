<#
.SYNOPSIS
    The ISO & driver root: background jobs inherit it, an unwritable one is refused in
    plain words, the macOS imaging-account script, the empty ISO mount sweep,
    the shim loader at the TFTP root, and a boot menu that keeps its Linux ISOs.
.DESCRIPTION
    Uses scratch folders only. The root script is captured and run under bash with
    every system command replaced by a stub, so no account or share is touched.
#>
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('wdk-root-test-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch
$env:APP_TEST_DATA_ROOT = Join-Path $scratch 'data'
$script:AppSidecarProjectRoot = $projectRoot
$script:SidecarRoot = Join-Path $projectRoot 'sidecar'
$script:AppState = @{ RuntimeConfig = @{} }
Get-ChildItem -LiteralPath (Join-Path $script:SidecarRoot 'lib') -Filter '*.ps1' | ForEach-Object { . $_.FullName }
$script:Log = [System.Collections.Generic.List[string]]::new()
function Write-SidecarLog { param($Message) $script:Log.Add([string]$Message) }
function Write-SidecarLogVerbose { param($Message) }
function Write-SidecarEvent { param($EventName, $Data) }

$script:Failed = 0
function Check {
    param([string]$Name, [bool]$Ok)
    if ($Ok) { Write-Host "ok   $Name" } else { Write-Host "FAIL $Name"; $script:Failed++ }
}

try {
    $root = Join-Path $scratch "it's a library"
    $drivers = Join-Path $root 'Drivers'
    $null = New-Item -ItemType Directory -Path $drivers -Force
    $index = Join-Path $drivers 'index.json'
    Set-Content -LiteralPath $index -Value '{}'
    Set-AppImageLibraryRuntimeRoot -Root $root

    # 1. A background job sees the parent's root.
    $script:JobResult = $null
    $null = Start-AppSidecarJob -Name 'root-test' -FunctionName 'Get-AppImageLibraryRoot' -Arguments @{ NoCreate = $true } -OnComplete {
        param($ok, $result, $err)
        $script:JobResult = if ($ok) { [string]$result } else { "error: $err" }
    }
    $null = $script:AppSidecarJobs['root-test'].process.WaitForExit(60000)
    Sync-AppSidecarJobs
    Check "background job uses the chosen root (got '$script:JobResult')" ($script:JobResult -eq $root)

    # 2. Write check.
    $threw = $null
    try { Assert-AppImageLibraryWritable } catch { $threw = $_.Exception.Message }
    Check "writable root passes ($threw)" ($null -eq $threw)
    Check 'write check leaves nothing behind' (@(Get-ChildItem -LiteralPath $root -Recurse -Force -Filter '.write-test-*').Count -eq 0)
    if (-not $IsWindows) {
        foreach ($case in @(@('read-only root', $root, '555', '755'), @('read-only index.json', $index, '444', '644'))) {
            & chmod $case[2] $case[1]
            $threw = ''
            try { Assert-AppImageLibraryWritable } catch { $threw = $_.Exception.Message }
            & chmod $case[3] $case[1]
            Check "$($case[0]) is refused by name" ($threw.Contains($root) -and $threw.Contains('not writable by'))
        }
    }

    # 3. Empty ISO sweep.
    $threw = $null
    try { Clear-AppPxeBootStaleIsoMountDirs -LiveTokens ([System.Collections.Generic.HashSet[string]]::new()) } catch { $threw = $_.Exception.Message }
    Check "sweep accepts no live ISOs ($threw)" ($null -eq $threw)

    # The shim's second stage at the TFTP root, for firmware that drops the folder.
    $tftp = (Get-AppPxeBootLayoutPaths).tftpRoot
    $null = New-Item -ItemType Directory -Path $tftp -Force
    $firstSync = Sync-AppPxeBootShimRootLoader
    $signed = (Get-FileHash -LiteralPath (Join-Path $script:SidecarRoot 'pxe/x86_64-sb/snponly.efi')).Hash
    Check 'shim loader staged as tftp/ipxe.efi (signed build)' ($firstSync -and (Get-FileHash -LiteralPath (Join-Path $tftp 'ipxe.efi')).Hash -eq $signed)
    Check 'shim loader is not copied again when unchanged' (-not (Sync-AppPxeBootShimRootLoader))

    # The menu keeps its Linux ISOs when a process that mounted nothing writes it. Real
    # tiny ISO, real mount in the scratch library; servers, share and prompt are stubs.
    if ($IsMacOS) {
        function Start-AppMacOsAdminCredentialPrefetch { param($Purpose) $null }
        function Start-AppPxeBootHttpServer { param($HttpRoot, $Port, $InterfaceId, $IngestPort) $true }
        function Start-AppPxeBootTftpServer { param($TftpRoot, $InterfaceId, $Tftpd64Path, $Mode) $true }
        function Get-AppPxeBootImageLibraryShareStatus { @{ tccBlocked = $false; guidance = '' } }
        function Ensure-AppPxeBootImageLibraryShare { $true }
        function Get-AppPxeBootStatus {
            param([switch]$SkipCatalogSync, [switch]$SkipLayoutProbe, [switch]$SkipHeavyChecks, $Layout)
            @{ httpRunning = $true; tftpRunning = $true }
        }
        $tree = Join-Path $scratch 'pve-tree'
        $null = New-Item -ItemType Directory -Path (Join-Path $tree 'boot')
        foreach ($f in 'linux26', 'initrd.img') { Set-Content -LiteralPath (Join-Path $tree "boot/$f") -Value 'x' }
        $paths = Get-AppPxeBootLayoutPaths
        $null = New-Item -ItemType Directory -Path $paths.isoDir -Force
        $iso = Join-Path $paths.isoDir 'proxmox-ve_9.3-1.iso'
        & hdiutil makehybrid -quiet -iso -joliet -o $iso $tree
        $menu = Join-Path $paths.tftpRoot 'boot.ipxe'
        function Test-MenuHasIso { (Test-Path -LiteralPath $menu) -and (Get-Content -LiteralPath $menu -Raw).Contains('Proxmox VE 9.3-1') }
        try {
            $null = Start-AppPxeBootServices -TftpOnly
            Check 'TFTP-only start: menu lists the Linux ISO' (Test-MenuHasIso)

            # Another process mounted it: the ISO is attached, the map here is empty.
            $script:AppPxeBootState.IsoMounts = @{}
            Write-AppPxeBootMenuFiles
            Check 'menu rewrite after a background start keeps the ISO' (Test-MenuHasIso)

            Set-Content -LiteralPath $menu -Value 'untouched'
            $null = Start-AppPxeBootServices -HttpOnly -Minimal
            Check 'minimal start leaves the menu alone' ((Get-Content -LiteralPath $menu -Raw).Trim() -eq 'untouched')
        } finally {
            $detached = Disconnect-AppPxeBootAttachedIso -IsoPath $iso
        }
        Check 'test ISO detached' $detached
        $script:AppPxeBootState.IsoMounts = @{}
        Write-AppPxeBootMenuFiles
        Check 'stopped Netboot: a menu rewrite mounts nothing' ($script:AppPxeBootState.IsoMounts.Count -eq 0 -and @(Get-AppPxeBootAttachedIsoEntities -IsoPath $iso).Count -eq 0)
    }

    # 4. The root script, with every system command stubbed.
    if ($IsMacOS) {
        $script:Captured = ''
        function Get-AppPxeBootSmbThrowawayCredential { [pscustomobject]@{ User = 'smimgtest01'; Pass = 'x' } }
        function Get-AppMacOsTccProtectedBase { param($Path) $null }
        function Invoke-AppMacOsAdminShellCommand {
            param($ShellCommand, $PromptMessage, [switch]$AllowFailure)
            $script:Captured = $ShellCommand
            return $script:FakeOutput
        }
        $marker = Join-Path (Get-AppPxeBootStoreRoot) 'smb-share-verified.json'
        $script:FakeOutput = "SM_SMB_AUTH_BROKEN`nSM_SMB_OK"
        $null = Ensure-AppPxeBootMacOsImageLibraryShare -Root $root
        Check 'broken login is not recorded as verified' (-not (Test-Path -LiteralPath $marker))
        $script:FakeOutput = 'SM_SMB_OK'
        $null = Ensure-AppPxeBootMacOsImageLibraryShare -Root $root
        Check 'good login is recorded as verified' (Test-Path -LiteralPath $marker)

        $stubs = @'
state="$1"; calls="$2"; mode="$3"
id() { [ -f "$state" ]; }
dscl() { echo "dscl $*" >> "$calls"; }
sysadminctl() { echo "sysadminctl $*" >> "$calls"; [ "$mode" = refused ] || touch "$state"; return 0; }
smbutil() { [ "$mode" = good ]; }
pwpolicy() { return 139; }
dseditgroup() { :; }
dsmemberutil() { :; }
launchctl() { :; }
sleep() { :; }
rm() { :; }
sharing_stub() { echo "sharing $*" >> "$calls"; }
'@
        $body = $script:Captured.Replace('/usr/sbin/sharing', 'sharing_stub')
        function Invoke-Stubbed {
            param([string]$Mode)
            $dir = Join-Path $scratch $Mode
            $null = New-Item -ItemType Directory -Path $dir
            $file = Join-Path $dir 'run.sh'
            [IO.File]::WriteAllText($file, $stubs + "`n" + $body)
            $out = (& /bin/bash $file (Join-Path $dir 'user') (Join-Path $dir 'calls') $Mode 2>&1 | Out-String)
            @{ out = $out; calls = (Get-Content -LiteralPath (Join-Path $dir 'calls') -Raw) }
        }
        $good = Invoke-Stubbed 'good'
        Check 'new account: share published' ($good.out -match 'SM_SMB_OK' -and $good.calls -match 'sharing -a')
        Check 'full name is unique per account' ($good.calls -match 'throwaway SMB smimgtest01')
        $refused = Invoke-Stubbed 'refused'
        Check 'refused account is reported, no stub made' ($refused.out -match 'SM_SMB_ACCOUNT_FAILED' -and $refused.calls -notmatch '-create')
        $crash = Invoke-Stubbed 'crash'
        Check 'pwpolicy crash: share still published, password untouched' ($crash.out -match 'SM_SMB_PWPOLICY_FAILED' -and $crash.out -match 'SM_SMB_OK' -and $crash.calls -notmatch '-passwd')
    }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item Env:APP_TEST_DATA_ROOT -ErrorAction SilentlyContinue
}
if ($script:Failed) { Write-Host "$script:Failed check(s) failed"; exit 1 }
Write-Host 'All checks passed.'
