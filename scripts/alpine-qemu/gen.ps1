# Helper for test-alpine-install-qemu.sh: fetch the arm64 netboot files and build a test
# sequence's overlay into <Out> (served as http://10.0.2.2:8099 to the VM).
param([string]$Root, [string]$Out, [switch]$Fetch)
$script:SidecarRoot = Join-Path $Root 'sidecar'
Get-ChildItem -LiteralPath (Join-Path $script:SidecarRoot 'lib') -Filter '*.ps1' | ForEach-Object { . $_.FullName }
function Get-AppPxeBootAlpineNetbootRoot { Join-Path $Out 'linux/alpine' }
function Get-AppPxeBootTsScriptsBaseUrl { 'http://10.0.2.2:8099/Scripts' }
if ($Fetch) { Invoke-AppPxeBootAlpineNetbootFetch -Arch arm64 | ConvertTo-Json -Compress; Read-AppPxeBootAlpineNetboot -Arch arm64 | ConvertTo-Json -Compress }
$rec = ConvertTo-AppPxeBootTaskSequenceRecord -Item ([pscustomobject]@{
    id = 'alpine-test'; name = 'Alpine test'; platform = 'alpine'; enabled = $true
    fields = [pscustomobject]@{ hostname = 'wdk-{{SERIAL}}'; username = 'craigtest'; userFullName = 'Craig Test'; userPassword = 'Passw0rd!'; disk = '/dev/vda'; packages = 'curl htop'; timezone = 'Australia/Melbourne' }
    steps = @([pscustomobject]@{ type = 'cmd'; description = 'Write a marker'; command = 'echo first-boot-ran > /root/wdk-marker' })
})
$bytes = New-AppPxeBootAlpineApkovl -Sequence $rec
[IO.File]::WriteAllBytes((Join-Path $Out 'TaskSequences/alpine/alpine-test.apkovl.tar.gz'), $bytes)
"overlay $($bytes.Length) bytes; again identical: $([Linq.Enumerable]::SequenceEqual([byte[]]$bytes, [byte[]](New-AppPxeBootAlpineApkovl -Sequence $rec)))"
