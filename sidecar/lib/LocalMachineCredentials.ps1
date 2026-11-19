# Optional local-machine administrator credential (this Mac / this PC).
# Stored as PSCredential via Export-Clixml - same DPAPI / user-only semantics as infrastructure-ssh.
#
# Host-side: macOS sudo elevation (TFTP port 69, sharing -a/-r, routes) without re-prompting.
# Client-side: when Site Build (or similar) exports an SMB share, Windows/Linux clients often need
# this machine's local admin username + password - the login name is surfaced on share status;
# password stays in vault (same entry technicians save here).
# Windows host elevation: stored for future workflows; SMB share creation uses current token when admin.

# Canonical data-root resolvers (no-op when the sidecar already dot-sourced AppPaths.ps1;
# needed when dev/test scripts dot-source this lib standalone).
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

if (-not (Get-Command Get-AppDataRoot -ErrorAction SilentlyContinue)) {
    . (Join-Path $PSScriptRoot 'AppPaths.ps1')
}

$script:AppLocalMachineCredentialId = 'local-admin'

function Get-AppLocalMachineCredentialStoreRoot {
    Get-AppPluginDir -Plugin 'local-machine'
}

function Get-AppLocalMachineCredentialMetaPath {
    Join-Path (Get-AppLocalMachineCredentialStoreRoot) 'meta.json'
}

function Get-AppLocalMachineCredentialClixmlPath {
    Join-Path (Get-AppLocalMachineCredentialStoreRoot) "$($script:AppLocalMachineCredentialId).xml"
}

function Read-AppLocalMachineCredentialMeta {
    $path = Get-AppLocalMachineCredentialMetaPath
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return $raw | ConvertFrom-Json
    } catch {
        Write-SidecarLog "Local machine credential meta read failed: $($_.Exception.Message)"
        return $null
    }
}

function Write-AppLocalMachineCredentialMeta {
    param(
        [Parameter(Mandatory)][string]$LoginName,
        [switch]$ClearPassword
    )
    $platform = if ($IsMacOS -or $IsDarwin) { 'macos' } elseif ($IsWindows -or ($env:OS -eq 'Windows_NT')) { 'windows' } else { 'unknown' }
    $now = (Get-Date).ToUniversalTime().ToString('o')
    $meta = [ordered]@{
        id        = $script:AppLocalMachineCredentialId
        loginName = $LoginName.Trim()
        updatedAt = $now
        platform  = $platform
        configured = -not $ClearPassword
    }
    ($meta | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Get-AppLocalMachineCredentialMetaPath) -Encoding UTF8 -Force
}

function Test-AppLocalMachineCredentialConfigured {
    # Vault is authoritative; the legacy file is the fallback for one release.
    if (Test-AppVaultSecret -Name (Get-AppVaultLocalMachineAdminName)) { return $true }
    $clixml = Get-AppLocalMachineCredentialClixmlPath
    if (-not (Test-Path -LiteralPath $clixml)) { return $false }
    $meta = Read-AppLocalMachineCredentialMeta
    if (-not $meta) { return $true }
    if ($meta.PSObject.Properties['configured'] -and -not [bool]$meta.configured) { return $false }
    return $true
}

function Get-AppLocalMachineCredentialLoginName {
    # Contract section 3 / USM 2026-08-21: for local-machine/admin the PSCredential
    # UserName IS the login (e.g. st00447), not a tag. Prefer it over local metadata
    # so a credential USM wrote is described correctly here.
    $vaultCred = Get-AppVaultLocalMachineAdmin
    if ($vaultCred -and -not [string]::IsNullOrWhiteSpace($vaultCred.UserName) -and $vaultCred.UserName.Trim() -ne ' ') {
        return $vaultCred.UserName.Trim()
    }
    $meta = Read-AppLocalMachineCredentialMeta
    if ($meta -and $meta.loginName) {
        return [string]$meta.loginName
    }
    if (Test-AppSidecarCommand Get-AppMacOsAdminUserName) {
        return Get-AppMacOsAdminUserName
    }
    return [string]$env:USER
}

function Get-AppLocalMachineCredentialSecure {
    if (-not (Test-AppLocalMachineCredentialConfigured)) { return $null }
    $vaultCred = Get-AppVaultLocalMachineAdmin
    if ($vaultCred -and $vaultCred.Password) {
        return @{
            LoginName      = Get-AppLocalMachineCredentialLoginName
            SecurePassword = $vaultCred.Password
        }
    }
    $path = Get-AppLocalMachineCredentialClixmlPath
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    Write-AppSharedSecretVaultFallbackOnce -Store 'local machine credential'
    try {
        $cred = Import-Clixml -LiteralPath $path
        if (-not $cred -or -not $cred.Password) { return $null }
        return @{
            LoginName      = Get-AppLocalMachineCredentialLoginName
            SecurePassword = $cred.Password
        }
    } catch {
        Write-SidecarLog "Local machine credential read failed: $($_.Exception.Message)"
        return $null
    }
}

function Get-AppLocalMachineCredentialStatus {
    $configured = Test-AppLocalMachineCredentialConfigured
    $meta = Read-AppLocalMachineCredentialMeta
    $sessionCached = $false
    if (Test-AppSidecarCommand Get-AppMacOsAdminCredentialCacheStatus) {
        $sessionCached = [bool](Get-AppMacOsAdminCredentialCacheStatus).cached
    }
    $platformMeta = if ($IsMacOS -or $IsDarwin) { 'macos' } elseif ($IsWindows -or ($env:OS -eq 'Windows_NT')) { 'windows' } else { 'unknown' }
    @{
        id             = $script:AppLocalMachineCredentialId
        label          = 'Local administrator (this computer)'
        loginName      = if ($meta -and $meta.loginName) { [string]$meta.loginName } else { Get-AppLocalMachineCredentialLoginName }
        configured     = [bool]$configured
        storePath      = Get-AppLocalMachineCredentialStoreRoot
        updatedAt      = if ($meta -and $meta.updatedAt) { [string]$meta.updatedAt } else { $null }
        platform       = if ($meta -and $meta.platform) { [string]$meta.platform } else { $platformMeta }
        sessionCached  = $sessionCached
        wiredForMacOs  = ($IsMacOS -or $IsDarwin)
        wiredForWindows = ($IsWindows -or ($env:OS -eq 'Windows_NT'))
    }
}

function Save-AppLocalMachineCredential {
    param(
        [Parameter(Mandatory)][string]$LoginName,
        [string]$PlainPassword
    )
    $loginTrim = $LoginName.Trim()
    if ([string]::IsNullOrWhiteSpace($loginTrim)) {
        throw 'Local machine credential: login name is required.'
    }

    $path = Get-AppLocalMachineCredentialClixmlPath
    if (-not [string]::IsNullOrWhiteSpace($PlainPassword)) {
        $secure = ConvertTo-SecureString -String $PlainPassword -AsPlainText -Force
        # UserName IS the login for this contract name - USM reads it that way.
        $cred = [PSCredential]::new($loginTrim, $secure)
        $wroteVault = Set-AppVaultSecret -Name 'local-machine/admin' -Secret $cred -Metadata @{ loginName = $loginTrim }
        if (-not $wroteVault) {
            Write-AppSharedSecretVaultFallbackOnce -Store 'local machine credential'
            $cred | Export-Clixml -LiteralPath $path -Force -ErrorAction Stop
        } elseif (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        }
        Write-AppLocalMachineCredentialMeta -LoginName $loginTrim
    } elseif (-not (Test-Path -LiteralPath $path) -and -not (Test-AppVaultSecret -Name 'local-machine/admin')) {
        throw 'Local machine credential: password is required on first save.'
    } else {
        Write-AppLocalMachineCredentialMeta -LoginName $loginTrim
    }

    Import-AppLocalMachineCredentialToMacOsAdminCache | Out-Null
        if (Test-AppSidecarCommand Reset-AppMacOsAdminVaultCredentialRejection) { Reset-AppMacOsAdminVaultCredentialRejection }
Write-SidecarLog "Local machine credential saved for login=$loginTrim"
    Get-AppLocalMachineCredentialStatus
}

function Clear-AppLocalMachineCredentialPassword {
    [void](Remove-AppVaultSecret -Name 'local-machine/admin')
    $path = Get-AppLocalMachineCredentialClixmlPath
    if (Test-Path -LiteralPath $path) {
        Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    }
    $login = Get-AppLocalMachineCredentialLoginName
    Write-AppLocalMachineCredentialMeta -LoginName $login -ClearPassword
    if (Test-AppSidecarCommand Clear-AppMacOsAdminCredentialCache) {
        Clear-AppMacOsAdminCredentialCache
    }
    Write-SidecarLog 'Local machine credential password cleared'
    Get-AppLocalMachineCredentialStatus
}

function Import-AppLocalMachineCredentialToMacOsAdminCache {
    if (-not (Test-AppSidecarCommand Set-AppMacOsAdminCredentialCache)) {
        return $false
    }
    $fromVault = Get-AppLocalMachineCredentialSecure
    if (-not $fromVault) { return $false }
    Set-AppMacOsAdminCredentialCache -SecurePassword $fromVault.SecurePassword -UserName $fromVault.LoginName -Source 'vault'
    Write-SidecarLog 'Local machine credential loaded into macOS admin session cache'
    return $true
}

function Resolve-AppMacOsAdminCredentialFromVaultOrPrompt {
    if (Test-AppSidecarCommand Get-AppMacOsAdminCredentialCacheStatus) {
        if ((Get-AppMacOsAdminCredentialCacheStatus).cached) {
            return $true
        }
    }
    if (Import-AppLocalMachineCredentialToMacOsAdminCache) {
        return $true
    }
    return $false
}
