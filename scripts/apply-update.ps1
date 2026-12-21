#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][int]$ParentId,
    [Parameter(Mandatory)][string]$Target,
    [Parameter(Mandatory)][string]$Asset,
    [Parameter(Mandatory)][string]$Sha256,
    [Parameter(Mandatory)][string]$Version,
    [switch]$Personal,
    [switch]$NoLaunch
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$appName = 'truth-benchmark.exe'
$resultPath = [IO.Path]::Combine($PSScriptRoot, 'update-result.json')

function Write-UpdateResult([bool]$Succeeded, [string]$Message) {
    $json = ConvertTo-Json -Compress -InputObject ([ordered]@{
        ok = $Succeeded
        message = $Message
        version = $Version
    })
    $temp = $resultPath + '.' + [guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temp, $json, [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($resultPath)) {
        # Windows PowerShell can coerce a null backup filename to an empty path.
        $prior = $temp + '.previous'
        [IO.File]::Replace($temp, $resultPath, $prior)
        try { [IO.File]::Delete($prior) } catch { }
    } else {
        [IO.File]::Move($temp, $resultPath)
    }
}

function Get-LocalUpdatePath([string]$Value) {
    if ($Value.StartsWith('\\?\')) { $Value = $Value.Substring(4) }
    if ($Value -notmatch '^[a-zA-Z]:[\\/]' -or $Value.Substring(2) -match '[:*?"<>|\x00-\x1f]') {
        throw 'Expected an absolute local Windows path.'
    }
    $full = [IO.Path]::GetFullPath($Value).TrimEnd('\')
    if ($full.Length -le 3) { throw 'A drive root cannot be updated.' }
    return $full
}

# Check ancestors too. File.Exists alone misses dangling links.
function Assert-OrdinaryUpdatePath([string]$Path) {
    while ($Path) {
        try {
            if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing a redirected update path: $Path"
            }
        } catch [IO.FileNotFoundException] {
        } catch [IO.DirectoryNotFoundException] {
        }
        $Path = [IO.Path]::GetDirectoryName($Path)
    }
}

function Expand-PortableUpdate([IO.Stream]$Stream, [string]$Work, [string]$Root) {
    Add-Type -AssemblyName System.IO.Compression
    $archive = [IO.Compression.ZipArchive]::new($Stream, [IO.Compression.ZipArchiveMode]::Read, $true)
    $files = @{}
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if ($entry.PSObject.Properties['ExternalAttributes']) {
                $flags = $entry.ExternalAttributes
                if (($flags -band 1024) -or ((($flags -shr 16) -band 61440) -eq 40960)) {
                    throw "Link in update archive: $name"
                }
            }
            if ($name -cin @('resources/', 'resources/bootstrap/') -and $entry.Length -eq 0) { continue }
            # package_public.py emits a flat bootstrap directory of ordinary files.
            if ($name -cnotin @($appName, 'resources/THIRD-PARTY-NOTICES.txt') -and
                $name -cnotmatch '\Aresources/bootstrap/[A-Za-z0-9_][A-Za-z0-9_.-]*\z') {
                throw "Unexpected update entry: $name"
            }
            $leaf = [IO.Path]::GetFileName($name)
            if ($leaf.EndsWith('.') -or $leaf -match '^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)' -or
                $files.ContainsKey($name)) {
                throw "Invalid or duplicate update entry: $name"
            }
            $destination = [IO.Path]::Combine($Root, $name.Replace('/', '\'))
            Assert-OrdinaryUpdatePath $destination
            if ([IO.Directory]::Exists($destination)) { throw "Directory in place of a file: $name" }
            $staged = [IO.Path]::Combine($Work, 'new-' + $files.Count)
            $inputStream = $entry.Open()
            try {
                $output = [IO.File]::Open($staged, 'CreateNew', 'Write', 'None')
                try {
                    $inputStream.CopyTo($output)
                    if ($output.Length -ne $entry.Length) { throw "Incomplete update entry: $name" }
                } finally { $output.Dispose() }
            } finally { $inputStream.Dispose() }
            $files[$name] = $staged
        }
        foreach ($required in @($appName, 'resources/THIRD-PARTY-NOTICES.txt',
                                'resources/bootstrap/bootstrap.py', 'resources/bootstrap/python.exe')) {
            if (-not $files.ContainsKey($required) -or [IO.FileInfo]::new($files[$required]).Length -eq 0) {
                throw "Missing update file: $required"
            }
        }
        return $files
    } finally { $archive.Dispose() }
}

function Invoke-UpdateInstaller([string]$Setup, [string]$Root) {
    # The Tauri NSIS template expects /D= as the final, unquoted argument.
    # /UPDATE skips uninstall. Omit /R because only this helper should restart the app.
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $Setup
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($Setup)
    $info.Arguments = '/S /UPDATE /D=' + $Root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $installer = [Diagnostics.Process]::Start($info)
    try {
        $installer.WaitForExit()
        if ($installer.ExitCode -ne 0) { throw "Installer exited with code $($installer.ExitCode)." }
    } finally { $installer.Dispose() }
}

function Install-VerifiedUpdate([IO.Stream]$Stream, [string]$Root, [string]$Setup, [bool]$Portable) {
    $app = [IO.Path]::Combine($Root, $appName)
    $work = [IO.Path]::Combine($Root, '.truth-update-' + [guid]::NewGuid().ToString('N'))
    $oldApp = [IO.Path]::Combine($work, 'previous-app')
    $changes = [Collections.Stack]::new()
    $created = [Collections.Stack]::new()
    $keepBackup = $false
    $movedApp = $false
    [void][IO.Directory]::CreateDirectory($work)
    try {
        $bootstrap = [IO.Path]::Combine($Root, 'resources', 'bootstrap')
        if ($Portable) {
            $files = Expand-PortableUpdate $Stream $work $Root
            if ($Personal) {
                $marker = [IO.Path]::Combine($Root, '.truth-personal-v1')
                Assert-OrdinaryUpdatePath $marker
                if ([IO.File]::ReadAllText($marker) -cne 'io.bairedon.truthbench') { throw 'Missing personal profile.' }
                if ([Diagnostics.FileVersionInfo]::GetVersionInfo($files[$appName]).ProductVersion -ne $Version) { throw 'Unexpected executable version.' }
            }
        } else {
            foreach ($path in @($bootstrap, 'resources\THIRD-PARTY-NOTICES.txt', 'uninstall.exe')) {
                Assert-OrdinaryUpdatePath ([IO.Path]::Combine($Root, $path))
            }
            if ([IO.Directory]::Exists($bootstrap)) {
                foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($bootstrap)) {
                    Assert-OrdinaryUpdatePath $path
                }
            }
        }

        # The NSIS silent-mode Restart Manager can force-close applications using the
        # destination EXE. Refuse a busy file and take it out of service before NSIS
        # starts. Never search for or stop processes sharing the executable name.
        Assert-OrdinaryUpdatePath $app
        $guard = [IO.File]::Open($app, 'Open', 'ReadWrite', 'Delete')
        try {
            [IO.File]::Move($app, $oldApp)
            $movedApp = $true
        } finally { $guard.Dispose() }

        if ($Personal) {
            [IO.File]::Move($files[$appName], $app)
        } elseif ($Portable) {
            foreach ($folder in @([IO.Path]::Combine($Root, 'resources'), $bootstrap)) {
                if (-not [IO.Directory]::Exists($folder)) {
                    [void][IO.Directory]::CreateDirectory($folder)
                    $created.Push($folder)
                }
            }
            foreach ($name in $files.Keys) {
                if ($name -eq $appName) { continue }
                $to = [IO.Path]::Combine($Root, $name.Replace('/', '\'))
                Assert-OrdinaryUpdatePath $to
                $backup = $null
                if ([IO.File]::Exists($to)) {
                    $backup = [IO.Path]::Combine($work, 'old-' + $changes.Count)
                    [IO.File]::Replace($files[$name], $to, $backup)
                } else {
                    [IO.File]::Move($files[$name], $to)
                }
                $changes.Push(@{ Path = $to; Backup = $backup; Stage = $files[$name] })
            }
            # Make the new app startable only after its accompanying files are ready.
            [IO.File]::Move($files[$appName], $app)
        } else {
            Invoke-UpdateInstaller $Setup $Root
            if (-not [IO.File]::Exists($app)) { throw 'Installer did not update the requested location.' }
        }
    } catch {
        $reason = $_.Exception.Message
        while ($changes.Count) {
            $item = $changes.Pop()
            try {
                Assert-OrdinaryUpdatePath $item.Path
                if ($item.Backup) {
                    [IO.File]::Replace($item.Backup, $item.Path, $item.Stage)
                } else {
                    [IO.File]::Move($item.Path, $item.Stage)
                }
            } catch { $keepBackup = $true }
        }
        while ($created.Count) {
            try { [IO.Directory]::Delete($created.Pop(), $false) } catch { }
        }
        if ($movedApp) {
            try {
                if (-not $Portable -and [IO.File]::Exists($app)) {
                    [IO.File]::Move($app, [IO.Path]::Combine($work, 'failed-app'))
                }
                [IO.File]::Move($oldApp, $app)
            } catch { $keepBackup = $true }
        }
        if ($keepBackup) { throw "$reason Recovery files retained at $work" }
        throw $reason
    } finally {
        if (-not $keepBackup) {
            # Only flat, helper-created staging files are eligible for cleanup.
            try {
                Assert-OrdinaryUpdatePath $work
                foreach ($path in [IO.Directory]::GetFiles($work)) {
                    if ([IO.Path]::GetFileName($path) -match '^(new-[0-9]+|old-[0-9]+|previous-app|failed-app)$') {
                        [IO.File]::Delete($path)
                    }
                }
                [IO.Directory]::Delete($work, $false)
            } catch { }
        }
    }
}

try {
    if ($ParentId -le 0 -or $ParentId -eq $PID -or $Sha256 -notmatch '\A[a-fA-F0-9]{64}\z' -or
        $Version -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z') { throw 'Invalid update parameters.' }
    $Target = Get-LocalUpdatePath $Target
    $Asset = Get-LocalUpdatePath $Asset
    $extension = [IO.Path]::GetExtension($Asset)
    if ($extension -notin @('.zip', '.exe')) { throw 'Unsupported update asset.' }
    if ($Personal -and $extension -ne '.zip') { throw 'Personal updates require a portable archive.' }
    $appPath = [IO.Path]::Combine($Target, $appName)
    if ($Asset -eq $appPath -or -not [IO.File]::Exists($appPath)) { throw 'Missing update target.' }
    $parent = $null
    try { $parent = [Diagnostics.Process]::GetProcessById($ParentId) } catch [ArgumentException] { }
    if ($null -ne $parent) {
        try {
            if (-not $parent.WaitForExit(60000)) { throw 'Timed out waiting for the application to close.' }
        } finally { $parent.Dispose() }
    }
    Assert-OrdinaryUpdatePath $Asset
    Assert-OrdinaryUpdatePath $appPath
    # Hold the verified asset open without write/delete sharing throughout installation.
    $stream = [IO.File]::Open($Asset, 'Open', 'Read', 'Read')
    try {
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
        finally { $hash.Dispose() }
        if ($actual -ne $Sha256) { throw 'Update SHA-256 verification failed.' }
        $stream.Position = 0
        Install-VerifiedUpdate $stream $Target $Asset ($extension -eq '.zip')
    } finally { $stream.Dispose() }
    Write-UpdateResult $true "Updated to $Version."
    if (-not $NoLaunch) {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $appPath
        $start.WorkingDirectory = $Target
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        [Diagnostics.Process]::Start($start).Dispose()
    }
} catch {
    Write-UpdateResult $false $_.Exception.Message
    exit 1
}
exit 0
