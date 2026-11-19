# Alpine task sequences: the overlay a sequence publishes, and the store around it.
#   pwsh -NoProfile -File scripts/test-alpine-task-sequence.ps1
# The full install is scripts/test-alpine-install-qemu.sh (a VM, the internet, ~3 min).
$Root = Split-Path -Parent $PSScriptRoot
$Lib = Join-Path ([IO.Path]::GetTempPath()) "wdk-alpine-ts-$PID"
New-Item -ItemType Directory -Path $Lib -Force | Out-Null
$script:SidecarRoot = Join-Path $Root 'sidecar'
Get-ChildItem -LiteralPath (Join-Path $script:SidecarRoot 'lib') -Filter '*.ps1' | ForEach-Object { . $_.FullName }
function Get-AppPxeBootTaskSequenceLibraryDir { $Lib }
function Get-AppPxeBootTsScriptsBaseUrl { 'http://10.0.0.1:8080/Scripts' }
function Get-AppPxeBootInstallImageCatalog { @() }
$script:seqs = @([pscustomobject]@{ id = 'alp-one'; name = 'Alpine one'; platform = 'alpine'; enabled = $true; fields = [pscustomobject]@{ hostname = 'a1'; userPasswordCrypted = '$6$x$y' }; steps = @() })
function Read-AppPxeBootTaskSequences { $script:seqs }
$ok = 0; $bad = 0
function Check($name, $cond) { if ($cond) { "  [OK  ] $name"; $script:ok++ } else { "  [FAIL] $name"; $script:bad++ } }
$r = Sync-AppPxeBootTaskSequenceStore
$f = Join-Path $Lib 'alpine/alp-one.apkovl.tar.gz'
Check 'publish writes alpine/<id>.apkovl.tar.gz' (Test-Path $f)
Check 'published count includes it' ($r.published -eq 1)
$t1 = (Get-Item $f).LastWriteTimeUtc; Start-Sleep -Milliseconds 1100
[void](Sync-AppPxeBootTaskSequenceStore)
Check 'an unchanged sequence is not rewritten' ((Get-Item $f).LastWriteTimeUtc -eq $t1)
$idx = Get-Content (Join-Path $Lib 'index.json') -Raw | ConvertFrom-Json
Check 'index.json lists it as alpine' (@($idx.sequences | Where-Object { $_.platform -eq 'alpine' -and $_.file -eq 'alpine/alp-one.apkovl.tar.gz' }).Count -eq 1)
$p = Get-AppPxeBootTaskSequencesPayload
Check 'payload reports alp-one.apkovl as published' (@($p.publishedFiles) -contains 'alp-one.apkovl')
$rec = ConvertTo-AppPxeBootTaskSequenceRecord -Item ([pscustomobject]@{ id = 'x'; name = 'x'; platform = 'alpine'; enabled = $true; fields = [pscustomobject]@{ userPassword = 'pw' } })
Check 'a typed password is hashed, never kept' ((-not $rec.fields.Contains('userPassword')) -and ([string]$rec.fields['userPasswordCrypted']).StartsWith('$6$'))
# The overlay itself.
$full = ConvertTo-AppPxeBootTaskSequenceRecord -Item ([pscustomobject]@{ id = 'full'; name = 'Full'; platform = 'alpine'; enabled = $true
    fields = [pscustomobject]@{ hostname = 'h-{{SERIAL}}'; userPassword = 'pw'; packages = 'curl; rm -rf /'; runScriptFile = 'setup.sh' }
    steps = @([pscustomobject]@{ type = 'cmd'; description = 'it''s quoted'; command = "echo 'a b' > /tmp/x" }) })
$bytes = New-AppPxeBootAlpineApkovl -Sequence $full
Check 'the overlay is deterministic (same sequence, same bytes)' ([Linq.Enumerable]::SequenceEqual([byte[]]$bytes, [byte[]](New-AppPxeBootAlpineApkovl -Sequence $full)))
$tgz = Join-Path $Lib 'full.tar.gz'; [IO.File]::WriteAllBytes($tgz, $bytes)
$names = @(tar -tzf $tgz)
Check 'it carries inittab, the default-services flag and the installer' ((@('etc/inittab', 'etc/.default_boot_services', 'etc/wdk/install.sh') | Where-Object { $names -notcontains $_ }).Count -eq 0)
$inittab = (tar -xzOf $tgz etc/inittab) -join "`n"
Check 'inittab runs the installer once, outside OpenRC' ($inittab -match '(?m)^::once:/bin/sh /etc/wdk/install\.sh$' -and $inittab -match '(?m)^::wait:/sbin/openrc default$')
$sh = (tar -xzOf $tgz etc/wdk/install.sh) -join "`n"
$shFile = Join-Path $Lib 'install.sh'; Set-Content -LiteralPath $shFile -Value $sh -NoNewline
& sh -n $shFile; Check 'the install script parses (sh -n)' ($LASTEXITCODE -eq 0)
Check 'it removes its inittab line before setup-disk copies /etc' ($sh.IndexOf("sed -i '/wdk\/install\.sh/d' /etc/inittab") -ge 0 -and $sh.IndexOf("sed -i '/wdk\/install\.sh/d'") -lt $sh.IndexOf('setup-disk -m sys'))
Check 'package names only - no shell characters, no apk options' ($sh -match "(?m)^PACKAGES='curl rm'$")
Check 'a step command is single-quoted for sh -c' ($sh.Contains("sh -c 'echo '\''a b'\'' > /tmp/x'"))
Check 'a library first-boot script resolves to the Scripts URL' ($sh.Contains("'http://10.0.0.1:8080/Scripts/setup.sh'"))
Check 'only the hash is in the overlay, never the password' ($sh -notmatch "'pw'" -and $sh -match 'PWHASH=''\$6\$')

$script:seqs = @()
[void](Sync-AppPxeBootTaskSequenceStore)
Check 'a removed sequence''s overlay is pruned' (-not (Test-Path $f))
Remove-Item -LiteralPath $Lib -Recurse -Force -ErrorAction SilentlyContinue
"alpine task sequences: $ok ok, $bad failed"
if ($bad -gt 0) { exit 1 }
