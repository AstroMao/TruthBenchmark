#requires -Version 5.1
param([switch]$Public, [switch]$Signed)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-BuildStep {
    param(
        [Parameter(Mandatory)][string]$Executable,
        [Parameter(Mandatory)][string[]]$Arguments
    )
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Executable failed with exit code $LASTEXITCODE."
    }
}

function Assert-BuildFile([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required build file missing: $Path"
    }
}

Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    $env:PYTHONUTF8 = '1'
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME '.cargo' }
    $cargoBin = Join-Path $cargoHome 'bin'
    if (-not (Get-Command cargo.exe -ErrorAction SilentlyContinue) -and
        (Test-Path -LiteralPath (Join-Path $cargoBin 'cargo.exe') -PathType Leaf)) {
        $env:Path = "$cargoBin;$env:Path"
    }
    foreach ($tool in @('cargo.exe', 'rustc.exe', 'node.exe', 'npm.cmd')) {
        if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
            throw "$tool is required. See docs/build.md for the Windows x64 toolchain."
        }
    }

    $python = ''
    $pythonArgs = @()
    foreach ($candidate in @('py.exe', 'python.exe')) {
        $command = Get-Command $candidate -ErrorAction SilentlyContinue
        if (-not $command -or $command.Source -like '*\Microsoft\WindowsApps\python.exe') {
            continue
        }
        $options = @('-B')
        if ($candidate -eq 'py.exe') { $options = @('-3', '-B') }
        & $command.Source @options -c 'import sys; sys.exit(sys.version_info < (3, 10))'
        if ($LASTEXITCODE -eq 0) {
            $python = $command.Source
            $pythonArgs = $options
            break
        }
    }
    if (-not $python) { throw 'Install Python 3.10 or newer with py.exe or python.exe on PATH.' }

    $nodeVersion = [version](& node.exe -p 'process.versions.node')
    if (-not (($nodeVersion.Major -eq 20 -and $nodeVersion.Minor -ge 19) -or
              $nodeVersion -ge [version]'22.12.0')) {
        throw "Node.js $nodeVersion is unsupported by Vite. Use Node.js 20.19.x or 22.12.0 and newer."
    }
    $rustInfo = & rustc.exe -vV
    if ($LASTEXITCODE -ne 0 -or $rustInfo -notcontains 'host: x86_64-pc-windows-msvc' -or
        ($env:CARGO_BUILD_TARGET -and $env:CARGO_BUILD_TARGET -ne 'x86_64-pc-windows-msvc')) {
        throw 'Select the stable x86_64-pc-windows-msvc Rust toolchain. This package contains x64 binaries.'
    }

    if ($Public) {
        # Public output is built in a new workspace. Never reuse a personal resource or target tree.
        $env:TRUTH_PACK = $null
        $env:TRUTH_TITLES = $null
        Write-Host '[1/5] Creating a clean public workspace and source archive'
        $name = & $python @pythonArgs 'scripts/prepare_public.py'
        if ($LASTEXITCODE -ne 0 -or $name -notmatch '^public-[a-f0-9]{32}$') {
            throw 'Public staging failed.'
        }
        $stage = Join-Path (Get-Location).Path "artifacts\$name"
        Set-Location -LiteralPath $stage
        $env:CARGO_TARGET_DIR = Join-Path $stage 'src-tauri\target'
        # Cargo prioritizes encoded flags. Retain caller arguments, including paths with spaces.
        $separator = [char]31
        $flags = @()
        if ($env:CARGO_ENCODED_RUSTFLAGS) {
            $flags = @($env:CARGO_ENCODED_RUSTFLAGS.Split($separator))
        } elseif ($env:RUSTFLAGS) {
            $flags = @($env:RUSTFLAGS -split '\s+' | Where-Object { $_ })
        }
        # Later Rust remaps take precedence, so map nested directories last.
        foreach ($pair in @(
            @{ Path = $HOME; Alias = '/home' },
            @{ Path = $cargoHome; Alias = '/cargo' },
            @{ Path = $stage; Alias = '/src' }
        )) {
            $path = [IO.Path]::GetFullPath($pair.Path).TrimEnd('\').Replace('/', '\')
            if ($path.StartsWith('\\?\')) { $path = $path.Substring(4) }
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
            foreach ($variant in @($path, $path.ToLowerInvariant(), $path.ToUpperInvariant(),
                ($path.Substring(0,1).ToLowerInvariant() + $path.Substring(1)),
                ($path.Substring(0,1).ToUpperInvariant() + $path.Substring(1)))) {
                foreach ($prefix in @($variant, ('\\?\' + $variant))) {
                    foreach ($spelling in @($prefix, $prefix.Replace('\', '/'))) {
                        if ($seen.Add($spelling)) { $flags += "--remap-path-prefix=$spelling=$($pair.Alias)" }
                    }
                }
            }
        }
        $flags += '-Clink-arg=/PDBALTPATH:%_PDB%'
        $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $separator
        Write-Host "[2/5] Public source and workspace: $stage"
        Assert-BuildFile 'resources/bootstrap/bootstrap.py'
        Assert-BuildFile 'src-tauri/icons/icon.ico'
        Write-Host '[3/5] Prepared the Truth 200 first-run installer and verified Python runtime'
    } else {
        foreach ($file in @('package-lock.json', 'src-tauri/Cargo.lock', 'scripts/prepare_pack.py',
                            'scripts/prepare_grader.py', 'scripts/prepare_video.py',
                            'grader/worker.py', 'grader/isolate.py', 'grader/wasi_runner.py')) {
            Assert-BuildFile $file
        }

        $pack = 'resources/pack/truth200.json.gz'
        $digest = 'resources/pack/truth200.sha256'
        $icon = 'src-tauri/icons/icon.ico'
        if (Test-Path -LiteralPath 'resources/records') {
            if ($env:GITHUB_ACTIONS -eq 'true') {
                throw 'Use a fresh runner checkout without private resources/records.'
            }
            Write-Warning 'This private build includes resources/records, which can contain full model replies. Do not share it.'
        }
        if ($env:TRUTH_PACK) {
            Assert-BuildFile $env:TRUTH_PACK
            $packArgs = $pythonArgs + @('scripts/prepare_pack.py', $env:TRUTH_PACK)
            if ($env:TRUTH_TITLES) {
                foreach ($lang in @('ko', 'en')) {
                    Assert-BuildFile (Join-Path $env:TRUTH_TITLES "race-topics.$lang.txt")
                }
                $packArgs += @('--titles', $env:TRUTH_TITLES)
            }
            Write-Host '[1/5] Preparing the supplied Truth 200 data and app icon'
            Invoke-BuildStep $python $packArgs
        } else {
            if ($env:TRUTH_TITLES) { throw 'Set TRUTH_PACK with TRUTH_TITLES to rebuild the titles.' }
            if (-not ((Test-Path -LiteralPath $pack -PathType Leaf) -and
                      (Test-Path -LiteralPath $digest -PathType Leaf))) {
                throw 'Set TRUTH_PACK to your approved problems-full.json. No cached question pack was found.'
            }
            Write-Host '[1/5] Reusing the local Truth 200 data'
            if (-not (Test-Path -LiteralPath $icon -PathType Leaf)) {
                Invoke-BuildStep $python ($pythonArgs + 'scripts/prepare_icon.py')
            }
        }
        Assert-BuildFile $icon
        $expected = (Get-Content -LiteralPath $digest -Raw -Encoding Ascii).Trim()
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::OpenRead((Join-Path (Get-Location).Path $pack))
        try {
            $actual = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
        } finally {
            $stream.Dispose()
            $sha.Dispose()
        }
        if ($actual -ne $expected) {
            throw 'Cached Truth 200 checksum failed. Set TRUTH_PACK to rebuild from the approved source file.'
        }

        Write-Host '[2/5] Preparing the Windows and WASI grading runtimes'
        Invoke-BuildStep $python ($pythonArgs + 'scripts/prepare_grader.py')
        Write-Host '[3/5] Preparing the bundled video encoder'
        Invoke-BuildStep $python ($pythonArgs + 'scripts/prepare_video.py')
    }
    Write-Host '[4/5] Restoring locked frontend dependencies'
    Invoke-BuildStep 'npm.cmd' @('ci')
    if ($Public) {
        Invoke-BuildStep $python ($pythonArgs + 'scripts/public_notices.py')
    }
    Write-Host '[5/5] Building the application and NSIS installer'
    Invoke-BuildStep 'npm.cmd' @('run', 'tauri', 'build', '--', '--bundles', 'nsis')
    if ($Public) {
        Write-Host 'Verifying and packaging public Windows x64 release files'
        $packageArgs = $pythonArgs + 'scripts/package_public.py'
        if ($Signed) { $packageArgs += '--sign' }
        Invoke-BuildStep $python $packageArgs
    }
} finally {
    Pop-Location
}