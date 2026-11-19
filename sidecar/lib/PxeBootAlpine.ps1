# Alpine Linux: an ISO-less network installer and its task sequences (Craig, 2026-11-19:
# "Alpine would be a good one to add").
#
# Installer. Like Debian's netboot pair: the mirror's netboot kernel, initramfs and
# modloop for the newest stable release, kept in http/linux/alpine/<arch>/ and served by
# Caddy. The initramfs fetches the modloop (kernel modules) from us and the base system
# from the Alpine mirror (alpine_repo=). Booted with no task sequence it is Alpine's live
# system: log in as root (no password) and run setup-alpine.
#
#   Integrity: Alpine publishes a checksum for the whole netboot bundle (393 MB, every
#   kernel flavour) but not for its files one by one. The three we need are fetched over
#   HTTPS from the mirror and their SHA-256 recorded in the manifest. Packages are
#   signature-checked by apk itself, so the repository is plain http.
#
# Task sequences. Alpine has no preseed or autoinstall. Its answer to "boot and do X" is
# an apkovl: a tar.gz overlaid on the live system before OpenRC starts (apkovl= on the
# kernel line). Ours carries an inittab that runs the install script once; the
# script answers setup-alpine from a file it writes at boot (the network interface and
# DNS server are only known there), creates the user from the sequence, installs to the
# first disk on the sequence's list with setup-disk -m sys, and reboots. Everything under
# /etc is carried onto the disk by setup-disk, which is how the user, doas and the
# first-boot script get there - and why the installer removes its own files first.
#
# Same rule as the preseed: the overlay is served unauthenticated, so the only secret in
# it is the user's crypt(3) hash.

$script:AppPxeBootAlpineMirrorDefault = 'dl-cdn.alpinelinux.org/alpine'

function Get-AppPxeBootAlpineMirrorHostPath {
    # "dl-cdn.alpinelinux.org/alpine" - no scheme; the fetch uses https, clients http.
    if ($env:APP_ALPINE_MIRROR -and -not [string]::IsNullOrWhiteSpace($env:APP_ALPINE_MIRROR)) {
        return (([string]$env:APP_ALPINE_MIRROR).Trim() -replace '^https?://', '').TrimEnd('/')
    }
    return $script:AppPxeBootAlpineMirrorDefault
}

function ConvertTo-AppPxeBootAlpineArch {
    # The catalog speaks Debian's arch names (the panel lists both side by side).
    param([Parameter(Mandatory)][string]$Arch)
    switch ($Arch.Trim().ToLowerInvariant()) {
        'amd64' { return 'x86_64' }
        'arm64' { return 'aarch64' }
        default { throw "PXE boot: '$Arch' is not an architecture the Alpine installer is offered for." }
    }
}

function Get-AppPxeBootAlpineNetbootRoot {
    $paths = Get-AppPxeBootLayoutPaths
    return (Join-Path $paths.httpRoot 'linux/alpine')
}

$script:AppPxeBootAlpineNetbootFiles = @('vmlinuz-lts', 'initramfs-lts', 'modloop-lts')

function Read-AppPxeBootAlpineNetboot {
    # The store copy for one arch as a record, or $null when it is not complete.
    param([Parameter(Mandatory)][ValidateSet('amd64', 'arm64')][string]$Arch)
    $dir = Join-Path (Get-AppPxeBootAlpineNetbootRoot) $Arch
    $manifestPath = Join-Path $dir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { return $null }
    $size = [long]0
    foreach ($name in $script:AppPxeBootAlpineNetbootFiles) {
        $p = Join-Path $dir $name
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return $null }
        $size += [long](Get-Item -LiteralPath $p).Length
    }
    try { $m = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop | ConvertFrom-Json -AsHashtable } catch { return $null }
    $version = if ($m.ContainsKey('version')) { [string]$m['version'] } else { '' }
    $branch = if ($m.ContainsKey('branch')) { [string]$m['branch'] } else { '' }
    if (-not $version -or $branch -notmatch '^v\d+\.\d+$') { return $null }
    @{
        arch       = $Arch
        version    = $version
        branch     = $branch
        fetchedAt  = if ($m.ContainsKey('fetchedAt')) { [string]$m['fetchedAt'] } else { '' }
        sizeBytes  = $size
        httpRelDir = "linux/alpine/$Arch"
    }
}

function Get-AppPxeBootAlpineNetbootPairs {
    $rows = [System.Collections.Generic.List[object]]::new()
    foreach ($arch in @('amd64', 'arm64')) {
        $r = Read-AppPxeBootAlpineNetboot -Arch $arch
        if ($r) { $rows.Add($r) | Out-Null }
    }
    return $rows.ToArray()
}

function Get-AppPxeBootAlpineLatestRelease {
    <#
        The newest stable release for an arch, from the mirror's latest-releases.yaml:
        @{ version = '3.24.4'; branch = 'v3.24' }.
    #>
    param([Parameter(Mandatory)][string]$Arch)
    $alpArch = ConvertTo-AppPxeBootAlpineArch -Arch $Arch
    $url = "https://$(Get-AppPxeBootAlpineMirrorHostPath)/latest-stable/releases/$alpArch/latest-releases.yaml"
    $yaml = Get-AppPxeBootHttpTextContent -Url $url
    # One "-" block per flavour; the netboot block names the version we want.
    foreach ($block in ($yaml -split "(?m)^-\s*$")) {
        if ($block -notmatch '(?m)^\s*flavor:\s*alpine-netboot\s*$') { continue }
        if ($block -match '(?m)^\s*version:\s*"?(\d+\.\d+\.\d+)"?\s*$') {
            $version = [string]$Matches[1]
            $branch = 'v' + (($version -split '\.')[0..1] -join '.')
            return @{ version = $version; branch = $branch }
        }
    }
    throw "PXE boot: $url lists no alpine-netboot release."
}

function Invoke-AppPxeBootAlpineNetbootFetch {
    <#
    .SYNOPSIS
        Job body (child pwsh): fetch or refresh the netboot files for one arch. Already
        on the newest release = nothing downloaded.
    #>
    param([Parameter(Mandatory)][string]$Arch)
    $Arch = $Arch.Trim().ToLowerInvariant()
    $alpArch = ConvertTo-AppPxeBootAlpineArch -Arch $Arch
    $rel = Get-AppPxeBootAlpineLatestRelease -Arch $Arch
    $have = Read-AppPxeBootAlpineNetboot -Arch $Arch
    if ($have -and [string]$have.version -eq [string]$rel.version) {
        Write-SidecarLog "PXE boot: Alpine $($rel.version) $Arch is current"
        return @{ updated = $false; version = [string]$rel.version; arch = $Arch }
    }
    $dir = Join-Path (Get-AppPxeBootAlpineNetbootRoot) $Arch
    if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -Path $dir -ItemType Directory -Force }
    $source = "https://$(Get-AppPxeBootAlpineMirrorHostPath)/$($rel.branch)/releases/$alpArch/netboot-$($rel.version)"
    $sha = [ordered]@{}
    foreach ($name in $script:AppPxeBootAlpineNetbootFiles) {
        $tmp = Join-Path $dir "$name.part"
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Write-SidecarLog "PXE boot: fetching Alpine $($rel.version) $Arch $name from $source/"
        Invoke-WebRequest -Uri "$source/$name" -OutFile $tmp -UseBasicParsing -TimeoutSec 3600 -ErrorAction Stop
        if ((Get-Item -LiteralPath $tmp).Length -lt 1MB) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            throw "PXE boot: Alpine $name from $source is too small to be real."
        }
        $sha[$name] = (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    foreach ($name in $script:AppPxeBootAlpineNetbootFiles) {
        Move-Item -LiteralPath (Join-Path $dir "$name.part") -Destination (Join-Path $dir $name) -Force
    }
    ([ordered]@{
        version   = [string]$rel.version
        branch    = [string]$rel.branch
        arch      = $Arch
        source    = "$source/"
        sha256    = $sha
        verified  = 'https (Alpine publishes no per-file checksums)'
        fetchedAt = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath (Join-Path $dir 'manifest.json') -Encoding UTF8 -Force
    Write-SidecarLog "PXE boot: Alpine $($rel.version) $Arch ready"
    return @{ updated = $true; version = [string]$rel.version; arch = $Arch }
}

function Get-AppPxeBootAlpineFetchJobName {
    param([Parameter(Mandatory)][string]$Arch)
    return "alpine-netboot-$($Arch.Trim().ToLowerInvariant())"
}

function Start-AppPxeBootAlpineNetbootFetch {
    # ~350 MB: a background job, never the dispatch thread. The menu is rebuilt when it lands.
    param([Parameter(Mandatory)][string]$Arch)
    [void](ConvertTo-AppPxeBootAlpineArch -Arch $Arch)
    return (Start-AppSidecarJob -Name (Get-AppPxeBootAlpineFetchJobName -Arch $Arch) `
            -FunctionName 'Invoke-AppPxeBootAlpineNetbootFetch' -Arguments @{ Arch = $Arch } -TimeoutMinutes 90 `
            -OnComplete {
                param($ok, $result, $err)
                if ($ok) { try { Write-AppPxeBootMenuFiles } catch { Write-SidecarLog "PXE boot: menu rebuild after the Alpine fetch failed - $($_.Exception.Message)" } }
            })
}

function Remove-AppPxeBootAlpineNetboot {
    param([Parameter(Mandatory)][ValidateSet('amd64', 'arm64')][string]$Arch)
    $dir = Join-Path (Get-AppPxeBootAlpineNetbootRoot) $Arch
    if (Test-Path -LiteralPath $dir -PathType Container) {
        Remove-Item -LiteralPath $dir -Recurse -Force
        Write-SidecarLog "PXE boot: removed Alpine netboot $Arch"
    }
    Write-AppPxeBootMenuFiles
    return @{ removed = $true }
}

function ConvertTo-AppPxeBootAlpineInventoryRow {
    # One menu inventory row - the same keys as a Debian netboot row.
    param([Parameter(Mandatory)]$Pair)
    $arch = [string]$Pair.arch
    $relDir = [string]$Pair.httpRelDir
    $repo = "http://$(Get-AppPxeBootAlpineMirrorHostPath)/$([string]$Pair.branch)/main"
    $kernelArgs = "ip=dhcp alpine_repo=$repo modloop=`${http_base}/$relDir/modloop-lts modules=loop,squashfs,sd-mod,usb-storage,nvme quiet"
    @{
        id            = Get-AppPxeBootLinuxMenuItemId -FileName "alpine-stable-$arch"
        isoFileName   = "alpine-stable-$arch"
        label         = "Alpine Linux $([string]$Pair.version) $arch installer (network)"
        kernelHttpRel = "$relDir/vmlinuz-lts"
        initrdHttpRel = "$relDir/initramfs-lts"
        kernelArgs    = $kernelArgs
        installMode   = 'alpine'
        note          = "Installer: Alpine $([string]$Pair.version), packages from $(Get-AppPxeBootAlpineMirrorHostPath)"
        codename      = 'stable'
        arch          = $arch
        platform      = 'alpine'
    }
}

function Add-AppPxeBootAlpineApkovlKernelArgs {
    param([string]$KernelArgs, [Parameter(Mandatory)][string]$OverlayHttpRel)
    return ("$([string]$KernelArgs) apkovl=`${http_base}/$OverlayHttpRel").Trim()
}

# --- Task sequence: the overlay --------------------------------------------------------

function Get-AppPxeBootAlpineTsOverlayRel {
    param([Parameter(Mandatory)][string]$Id)
    return "alpine/$Id.apkovl.tar.gz"
}

function Build-AppPxeBootTaskSequenceAlpineInstallScript {
    <#
        The install script for one sequence (/etc/wdk/install.sh in the overlay). ash, no
        bashisms. Values are publish-time literals; the interface, DNS server, repository
        and identity are read at boot.
    #>
    param([Parameter(Mandatory)]$Sequence)
    if ([string]$Sequence.platform -ne 'alpine') { return '' }
    $flds = $Sequence.fields
    $f = {
        param($n, $d = '')
        $v = if ($flds -and $flds.Contains($n)) { ([string]$flds[$n]).Trim() } else { '' }
        if ($v) { $v } else { $d }
    }
    $q = { param($s) ConvertTo-AppPxeBootTsShellSingleQuoted ([string]$s) }
    $username = & $f 'username' 'localadmin'
    $fullName = & $f 'userFullName' 'Local Administrator'
    $pwCrypt = & $f 'userPasswordCrypted'
    if ((& $f 'userSource' 'manual') -eq 'vault') {
        $vaultUser = Resolve-AppPxeBootTsDebianVaultUser -SecretName (& $f 'userVaultSecret')
        if ($vaultUser) {
            $username = [string]$vaultUser.username
            $fullName = [string]$vaultUser.fullName
            $pwCrypt = [string]$vaultUser.crypted
        } else { $pwCrypt = '' }
    }
    $ssh = & $f 'sshDaemon' 'openssh'
    if ($ssh -notin @('openssh', 'dropbear', 'none')) { $ssh = 'openssh' }
    $keymap = & $f 'keymap' 'us'
    if ($keymap -notmatch '^[a-z]{2,8}(-[a-z0-9]+)?$') { $keymap = 'us' }
    # Package names only: anything else becomes a gap, and a word starting with '-' is
    # dropped - the list goes to apk add unquoted, where it would be read as an option.
    $packages = (@(((& $f 'packages' '') -replace '[^A-Za-z0-9 ._+-]', ' ') -split '\s+' | Where-Object { $_ -and -not $_.StartsWith('-') }) -join ' ')

    # First boot: the sequence's steps, then the run script, once. Runs from local.d on
    # the installed system, with the network up.
    $runUrl = & $f 'runScriptUrl' ''
    $runFile = & $f 'runScriptFile' ''
    if ($runFile -and $runFile -ne 'url') {
        $runUrl = if ($runFile -match '^[A-Za-z0-9][A-Za-z0-9._-]*$') { "$(Get-AppPxeBootTsScriptsBaseUrl)/$runFile" } else { '' }
    }
    $fb = [System.Collections.Generic.List[string]]::new()
    $n = 0
    foreach ($step in @($Sequence.steps)) {
        if ([string]$step.type -ne 'cmd') { continue }
        $cmd = ([string]$step.command).Trim()
        if (-not $cmd) { continue }
        $n++
        $desc = if ([string]$step.description) { [string]$step.description } else { "step $n" }
        [void]$fb.Add("report $(& $q "First boot: $desc")")
        [void]$fb.Add("sh -c $(& $q $cmd); rc=`$?; [ `$rc -eq 0 ] || report `"First boot: $($desc -replace '["$`\\]', '') exited `$rc`"")
    }
    if ($runUrl) {
        [void]$fb.Add("report 'First boot: running the sequence script'")
        [void]$fb.Add("if wget -qO /usr/local/sbin/wdk-run $(& $q $runUrl); then chmod 0755 /usr/local/sbin/wdk-run; /usr/local/sbin/wdk-run; report `"First boot: script exited `$?`"; else report 'First boot: FAILED to fetch the sequence script'; fi")
    }

    $out = [System.Collections.Generic.List[string]]::new()
    $add = { param($t) [void]$out.Add($t) }
    & $add '#!/bin/sh'
    & $add "# WinDeployKit task sequence: $($Sequence.name -replace '[\r\n]', ' ')"
    & $add '# Generated - edit the sequence in the app, not this file.'
    & $add "SEQ_NAME=$(& $q $Sequence.name)"
    & $add "HOST=$(& $q (& $f 'hostname' 'alpine'))"
    & $add "DOMAIN=$(& $q (& $f 'domain' 'local'))"
    & $add "KEYMAP=$(& $q $keymap)"
    & $add "TZ_NAME=$(& $q (& $f 'timezone' 'Australia/Melbourne'))"
    & $add "USERNAME=$(& $q $username)"
    & $add "FULLNAME=$(& $q $fullName)"
    & $add "PWHASH=$(& $q $pwCrypt)"
    & $add "DISKS=$(& $q (& $f 'disk' '/dev/nvme0n1 /dev/sda /dev/vda /dev/mmcblk0'))"
    & $add "PACKAGES=$(& $q $packages)"
    & $add "SSHD=$(& $q $ssh)"
    & $add @'

# Once, belt and braces: inittab's ::once: already runs this a single time.
mkdir /tmp/wdk-install.lock 2>/dev/null || exit 0

# Identity and server from the kernel line iPXE built (the same keys the WinPE client
# and the Debian/Ubuntu reporter use, so every line lands on one imaging-clients row).
for w in $(cat /proc/cmdline); do
    case $w in
        wdk_serial=*) WDK_SERIAL=${w#*=} ;;
        wdk_make=*) WDK_MAKE=${w#*=} ;;
        wdk_model=*) WDK_MODEL=${w#*=} ;;
        apkovl=*) u=${w#*=}; WDK_BASE=${u%/TaskSequences/*} ;;
        alpine_repo=*) REPO=${w#*=} ;;
    esac
done
WDK_SESSION=$(tr -d '\n-' < /proc/sys/kernel/random/boot_id 2>/dev/null)
enc() { printf '%s' "$1" | tr '\n\r\t' '   ' | tr -c 'A-Za-z0-9 ._:/=,;()-' '_' | cut -c1-240 | sed 's/ /%20/g'; }
report() {
    echo "[wdk] $1"
    [ -n "$WDK_BASE" ] || return 0
    wget -q -T 10 -O /dev/null "$WDK_BASE/imaging-log/ingest?serial=$WDK_SERIAL&make=$WDK_MAKE&model=$WDK_MODEL&session=$WDK_SESSION&line=$(enc "$1")" 2>/dev/null || true
}
fail() { report "FAILED: $1"; echo "[wdk] The install stopped. Log in as root (no password) to look around."; exit 1; }

case "$HOST" in *'{{SERIAL}}'*)
    s=$(printf '%s' "$WDK_SERIAL" | tr -cd 'A-Za-z0-9-' | cut -c1-40); [ -n "$s" ] || s=alpine
    HOST=$(printf '%s' "$HOST" | sed "s/{{SERIAL}}/$s/g") ;;
esac

report "Installer: Alpine $(cat /etc/alpine-release 2>/dev/null) running task sequence $SEQ_NAME"

# The interface iPXE/initramfs brought up, and a DNS server (ip=dhcp does not always
# leave a resolv.conf behind on the switched root).
IF=$(ip -o -4 addr show 2>/dev/null | awk '$2 != "lo" { print $2; exit }')
[ -n "$IF" ] || IF=eth0
grep -q '^nameserver' /etc/resolv.conf 2>/dev/null || udhcpc -i "$IF" -q -n -t 5 >/dev/null 2>&1
NS=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf 2>/dev/null)
[ -n "$NS" ] || NS=1.1.1.1
# alpine_repo=http://<mirror>/v3.24/main -> the release branch and the mirror.
BRANCH=$(printf '%s' "$REPO" | sed -n 's|.*/\(v[0-9][0-9.]*\)/main/*$|\1|p')
MIRROR=${REPO%/$BRANCH/main*}
[ -n "$BRANCH" ] || fail "no alpine_repo= on the kernel line"

cat > /tmp/wdk-answers <<EOF
KEYMAPOPTS="$KEYMAP $KEYMAP"
HOSTNAMEOPTS="$HOST"
DEVDOPTS=mdev
INTERFACESOPTS="auto lo
iface lo inet loopback

auto $IF
iface $IF inet dhcp
    hostname $HOST
"
DNSOPTS="-d $DOMAIN $NS"
TIMEZONEOPTS="$TZ_NAME"
PROXYOPTS=none
APKREPOSOPTS="$MIRROR/$BRANCH/main $MIRROR/$BRANCH/community"
USEROPTS=none
SSHDOPTS=$SSHD
NTPOPTS=chrony
DISKOPTS=none
LBUOPTS=none
APKCACHEOPTS=none
EOF

report "Setup: keyboard, hostname $HOST, network on $IF, time zone, repositories"
setup-alpine -e -f /tmp/wdk-answers < /dev/null || fail "setup-alpine exited $?"

if [ -n "$USERNAME" ]; then
    report "Setup: user $USERNAME (wheel, doas)"
    adduser -D -g "$FULLNAME" -s /bin/ash "$USERNAME" || fail "adduser exited $?"
    for g in wheel audio video netdev; do addgroup "$USERNAME" "$g" >/dev/null 2>&1; done
    apk add -q doas || fail "apk add doas exited $?"
    mkdir -p /etc/doas.d && echo 'permit persist :wheel' > /etc/doas.d/wdk.conf
    if [ -n "$PWHASH" ]; then
        awk -F: -v u="$USERNAME" -v h="$PWHASH" 'BEGIN { OFS = ":" } $1 == u { $2 = h } { print }' /etc/shadow > /tmp/shadow \
            && cat /tmp/shadow > /etc/shadow && rm -f /tmp/shadow
        # The user is the way in; root keeps no password and no login.
        passwd -l root >/dev/null 2>&1
    else
        report "NOTE: the sequence sets no password - $USERNAME and root have none"
    fi
fi

if [ -n "$PACKAGES" ]; then
    report "Packages: $PACKAGES"
    apk add $PACKAGES || fail "apk add exited $?"
fi
'@
    if ($fb.Count -gt 0) {
        & $add ''
        & $add '# First boot: carried onto the disk with the rest of /etc; removes itself.'
        & $add 'mkdir -p /etc/windeploykit'
        & $add 'printf ''WDK_BASE=%s\nWDK_SERIAL=%s\nWDK_MAKE=%s\nWDK_MODEL=%s\n'' "$WDK_BASE" "$WDK_SERIAL" "$WDK_MAKE" "$WDK_MODEL" > /etc/windeploykit/deploy.conf'
        & $add "cat > /etc/local.d/wdk-firstboot.start <<'WDKFB'"
        & $add '#!/bin/sh'
        & $add '. /etc/windeploykit/deploy.conf'
        & $add 'WDK_SESSION=$(tr -d ''\n-'' < /proc/sys/kernel/random/boot_id 2>/dev/null)'
        & $add 'enc() { printf ''%s'' "$1" | tr ''\n\r\t'' ''   '' | tr -c ''A-Za-z0-9 ._:/=,;()-'' ''_'' | cut -c1-240 | sed ''s/ /%20/g''; }'
        & $add 'report() { echo "[wdk] $1"; [ -n "$WDK_BASE" ] && wget -q -T 10 -O /dev/null "$WDK_BASE/imaging-log/ingest?serial=$WDK_SERIAL&make=$WDK_MAKE&model=$WDK_MODEL&session=$WDK_SESSION&line=$(enc "$1")" 2>/dev/null; true; }'
        & $add 'rm -f /etc/local.d/wdk-firstboot.start'
        & $add '('
        foreach ($fbLine in $fb) { & $add "    $fbLine" }
        & $add "    report 'First boot: done'"
        & $add ') > /var/log/wdk-firstboot.log 2>&1 &'
        & $add 'WDKFB'
        & $add 'chmod 0755 /etc/local.d/wdk-firstboot.start'
        & $add 'rc-update add local default >/dev/null 2>&1'
    }
    & $add @'

DISK=""
for d in $DISKS; do [ -b "$d" ] && { DISK=$d; break; }; done
[ -n "$DISK" ] || fail "none of the disks in the sequence exists ($DISKS)"

# setup-disk copies /etc onto the disk: the installer's own files must not go with it,
# or the installed system would reinstall itself on every boot.
sed -i '/wdk\/install\.sh/d' /etc/inittab
rm -f /etc/.default_boot_services
rm -rf /etc/wdk

report "Disk: installing to $DISK - everything on it is erased"
ERASE_DISKS="$DISK" setup-disk -m sys "$DISK" < /dev/null || fail "setup-disk exited $?"
report "Done: Alpine installed to $DISK, rebooting"
sleep 3
reboot
'@
    ($out -join "`n") + "`n"
}

function New-AppPxeBootAlpineApkovl {
    <#
    .SYNOPSIS
        The overlay for one sequence as tar.gz bytes. Deterministic (fixed times, no gzip
        timestamp), so an unchanged sequence republishes byte for byte and is skipped.
    .NOTES
        etc/.default_boot_services: with an overlay, Alpine's init adds the default
        sysinit/boot services (devfs, modloop, hwdrivers, ...) only when this file is in
        it. etc/inittab is Alpine's own plus one ::once: line: busybox init runs it once
        the default runlevel is up, outside OpenRC. A local.d script was tried first and
        is not safe - setup-alpine restarts networking, OpenRC restarts `local` with it,
        and the installer ran three times over one disk (QEMU, 2026-11-19).
    #>
    param([Parameter(Mandatory)]$Sequence)
    $script = Build-AppPxeBootTaskSequenceAlpineInstallScript -Sequence $Sequence
    if (-not $script) { return $null }
    $inittab = @(
        '# /etc/inittab - Alpine''s, plus the WinDeployKit installer (removed before the disk is written)'
        ''
        '::sysinit:/sbin/openrc sysinit'
        '::sysinit:/sbin/openrc boot'
        '::wait:/sbin/openrc default'
        '::once:/bin/sh /etc/wdk/install.sh'
        ''
        'tty1::respawn:/sbin/getty 38400 tty1'
        'tty2::respawn:/sbin/getty 38400 tty2'
        'tty3::respawn:/sbin/getty 38400 tty3'
        'tty4::respawn:/sbin/getty 38400 tty4'
        'tty5::respawn:/sbin/getty 38400 tty5'
        'tty6::respawn:/sbin/getty 38400 tty6'
        ''
        '::ctrlaltdel:/sbin/reboot'
        '::shutdown:/sbin/openrc shutdown'
    ) -join "`n"
    $inittab += "`n"
    $when = [DateTimeOffset]::new(2024, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
    $ms = [System.IO.MemoryStream]::new()
    $gz = [System.IO.Compression.GZipStream]::new($ms, [System.IO.Compression.CompressionLevel]::Optimal, $true)
    $tw = [System.Formats.Tar.TarWriter]::new($gz, [System.Formats.Tar.TarEntryFormat]::Ustar, $true)
    $utf8 = [System.Text.UTF8Encoding]::new($false)
    $entry = {
        param([string]$Name, [string]$Type, [int]$Mode, [string]$Body, [string]$Link)
        $e = [System.Formats.Tar.UstarTarEntry]::new([System.Formats.Tar.TarEntryType]$Type, $Name)
        $e.Mode = [System.IO.UnixFileMode]$Mode
        $e.ModificationTime = $when
        $e.Uid = 0; $e.Gid = 0; $e.UserName = 'root'; $e.GroupName = 'root'
        if ($Link) { $e.LinkName = $Link }
        if ($null -ne $Body -and $Type -eq 'RegularFile') { $e.DataStream = [System.IO.MemoryStream]::new($utf8.GetBytes($Body)) }
        $tw.WriteEntry($e)
    }
    try {
        foreach ($d in @('etc/', 'etc/wdk/')) { & $entry $d 'Directory' 0x1ED $null $null }
        & $entry 'etc/.default_boot_services' 'RegularFile' 0x1A4 '' $null
        & $entry 'etc/inittab' 'RegularFile' 0x1A4 $inittab $null
        & $entry 'etc/wdk/install.sh' 'RegularFile' 0x1ED $script $null
    } finally {
        $tw.Dispose(); $gz.Dispose()
    }
    return , $ms.ToArray()
}
