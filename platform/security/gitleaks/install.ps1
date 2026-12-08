# =============================================================================
# Install the gitleaks pre-commit hook and config into every Ecohomely repo.
#
#   Run from C:\ecohomely:   .\security\gitleaks\install.ps1
#   Preview without writing: .\security\gitleaks\install.ps1 -WhatIf
#
# What it does per repository:
#   1. copies .gitleaks.toml to the repo root
#   2. copies the pre-commit hook into .githooks/
#   3. points core.hooksPath at .githooks
#   4. appends secret-bearing filenames to .gitignore if absent
#
# It does NOT install gitleaks itself, and it does NOT touch git history.
# Purging committed secrets is step 12.1 and is a separate, destructive job.
# =============================================================================

[CmdletBinding(SupportsShouldProcess = $true)]
param()

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent (Split-Path -Parent $here)

$ignoreEntries = @(
    '',
    '# --- secrets (added by security/gitleaks/install.ps1) ---',
    '*.env',
    '.env.*',
    '!.env.example',
    'sdk.json',
    '*service-account*.json',
    '*serviceAccount*.json',
    '.runtimeconfig.json',
    'google-services.json',
    'GoogleService-Info.plist',
    '*.keystore',
    '*.jks',
    '*.p8',
    '*.p12',
    '*.mobileprovision'
)

# Every directory containing a .git folder, excluding node_modules.
$repos = Get-ChildItem -Path $root -Recurse -Force -Directory -Filter '.git' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '\\node_modules\\' } |
    ForEach-Object { $_.Parent.FullName } |
    Sort-Object -Unique

if (-not $repos) {
    Write-Host "No git repositories found under $root"
    exit 1
}

Write-Host "Found $($repos.Count) repositories under $root"
Write-Host ""

foreach ($repo in $repos) {
    $name = $repo.Replace($root, '').TrimStart('\')
    if (-not $name) { $name = '(root)' }
    Write-Host "== $name"

    # 1. config
    $cfgDest = Join-Path $repo '.gitleaks.toml'
    if ($PSCmdlet.ShouldProcess($cfgDest, 'copy gitleaks config')) {
        Copy-Item (Join-Path $here '.gitleaks.toml') $cfgDest -Force
        Write-Host "   .gitleaks.toml"
    }

    # 2. hook
    $hookDir = Join-Path $repo '.githooks'
    $hookDest = Join-Path $hookDir 'pre-commit'
    if ($PSCmdlet.ShouldProcess($hookDest, 'install pre-commit hook')) {
        New-Item -ItemType Directory -Force -Path $hookDir | Out-Null
        Copy-Item (Join-Path $here 'pre-commit') $hookDest -Force
        Write-Host "   .githooks/pre-commit"
    }

    # 3. point git at it
    if ($PSCmdlet.ShouldProcess($repo, 'set core.hooksPath')) {
        git -C $repo config core.hooksPath .githooks
        Write-Host "   core.hooksPath = .githooks"
    }

    # 4. gitignore
    $giPath = Join-Path $repo '.gitignore'
    $existing = if (Test-Path $giPath) { Get-Content $giPath } else { @() }
    $missing = $ignoreEntries | Where-Object { $_ -and ($existing -notcontains $_) }
    if ($missing -and $PSCmdlet.ShouldProcess($giPath, "append $($missing.Count) ignore entries")) {
        Add-Content -Path $giPath -Value $ignoreEntries -Encoding utf8
        Write-Host "   .gitignore (+$($missing.Count) entries)"
    } elseif (-not $missing) {
        Write-Host "   .gitignore already covers these"
    }
}

Write-Host ""
Write-Host "Done."
Write-Host ""
Write-Host "NEXT:"
Write-Host "  1. Install gitleaks:   winget install gitleaks"
Write-Host "  2. Verify the hook blocks a planted secret (step 12.3):"
Write-Host "       cd ecohomely-tolet"
Write-Host "       'const k = \"<stripe-live-key-placeholder>\"' | Out-File canary.js"
Write-Host "       git add canary.js; git commit -m test     # must be BLOCKED"
Write-Host "       git reset canary.js; Remove-Item canary.js"
Write-Host ""
Write-Host "  The hook scans STAGED changes only. It does not find secrets"
Write-Host "  already in history - that is step 12.1, the git-filter-repo purge."
