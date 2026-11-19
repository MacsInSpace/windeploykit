# Per-boot-image branding (header, colours, background): overrides, inheritance, publish
# and pruning, against a throwaway branding folder. pwsh -File scripts/test-wim-branding.ps1
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [string]$Tmp = (Join-Path ([IO.Path]::GetTempPath()) "wdk-branding-test-$PID")
)
$ErrorActionPreference = 'Stop'
$script:SidecarRoot = Join-Path $Root 'sidecar'
Get-ChildItem -LiteralPath (Join-Path $script:SidecarRoot 'lib') -Filter '*.ps1' | ForEach-Object { . $_.FullName }
Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
$null = New-Item -ItemType Directory -Force (Join-Path $Tmp 'http/deploy')
function Get-AppPxeBootLayoutPaths { @{ brandingDir = (Join-Path $Tmp 'http/branding'); httpRoot = (Join-Path $Tmp 'http') } }
function Get-AppPxeBootStoreRoot { $Tmp }
$fail = 0; function Check($name, $cond) { if ($cond) { "  [OK  ] $name" } else { "  [FAIL] $name"; $script:fail++ } }

$null = Set-AppPxeBootDeployUiTitle -Title 'Global header'
$null = Set-AppPxeBootDeployUiColors -Accent '#112233' -Panel ''
$st = Set-AppPxeBootDeployUiTitle -Title 'Lab WinPE' -WimName 'Boot-x64.wim'
Check 'per-WIM title is its own' ($st.deployTitle -eq 'Lab WinPE' -and $st.overrides.title)
Check 'per-WIM colours inherit global' ($st.uiAccent -eq '112233' -and -not $st.overrides.colors)
Check 'global title untouched' ((Get-AppPxeBootBrandingStatus).deployTitle -eq 'Global header')
$st = Set-AppPxeBootDeployUiColors -Accent 'AABBCC' -Panel '000000' -WimName 'Boot-x64.wim'
Check 'per-WIM colours own' ($st.uiAccent -eq 'AABBCC' -and $st.overrides.colors)

Write-AppPxeBootWimBrandingOverlayFiles -Dir (Join-Path $Tmp 'http/deploy')
Check 'served per-WIM title' (Test-Path (Join-Path $Tmp 'http/deploy/wim/boot-x64.wim/deploy.title'))
Check 'rel for title' ((Get-AppPxeBootWimBrandingServedRel -WimName 'Boot-x64.wim' -ServedName 'deploy.title') -eq 'deploy/wim/boot-x64.wim/deploy.title')
Check 'rel for bg inherits (null)' ($null -eq (Get-AppPxeBootWimBrandingServedRel -WimName 'Boot-x64.wim' -ServedName 'deploy-bg.bmp'))
Check 'other WIM inherits' ($null -eq (Get-AppPxeBootWimBrandingServedRel -WimName 'other.wim' -ServedName 'deploy.title'))

$st = Set-AppPxeBootDeployUiTitle -Title '' -WimName 'Boot-x64.wim'
Check 'cleared title inherits' ($st.deployTitle -eq 'Global header' -and -not $st.overrides.title)
$null = Set-AppPxeBootDeployUiColors -Accent '' -Panel '' -WimName 'Boot-x64.wim'
Check 'empty override dir removed' (-not (Test-Path (Join-Path $Tmp 'http/branding/wim/boot-x64.wim')))
Write-AppPxeBootWimBrandingOverlayFiles -Dir (Join-Path $Tmp 'http/deploy')
Check 'served dir pruned' (-not (Test-Path (Join-Path $Tmp 'http/deploy/wim/boot-x64.wim')))
Check 'global files still there' (Test-Path (Join-Path $Tmp 'http/branding/deploy.title'))
if ($fail) { "branding: $fail FAILED"; exit 1 } else { 'branding: all checks passed' }
