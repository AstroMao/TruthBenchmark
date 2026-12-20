#requires -Version 5.1
using namespace System.Security.Cryptography

# -Initialize is the only operation allowed to create a key or a public pin.
# Supplying just -Repo and -PublicKey checks the existing publisher identity.
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Repo,
    [string]$PublicKey,
    [switch]$Initialize,
    [string]$Payload,
    [string]$Signature
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'Publisher signing requires Windows DPAPI.'
}
if ($Repo -cnotmatch '\A[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}/[A-Za-z0-9_.-]{1,100}\z' -or
    $Repo.Split('/')[-1] -in '.', '..') {
    throw 'Use -Repo owner/repository.'
}
if ($PublicKey -notmatch '\A[A-Za-z]:[\\/]') {
    throw 'Use an absolute local path for -PublicKey.'
}
$sign = $PSBoundParameters.ContainsKey('Payload') -or $PSBoundParameters.ContainsKey('Signature')
if ($sign -and ($Initialize -or [string]::IsNullOrWhiteSpace($Payload) -or [string]::IsNullOrWhiteSpace($Signature))) {
    throw 'Use -Initialize separately from -Payload <file> -Signature <file>.'
}
if ($PSVersionTable.PSEdition -eq 'Desktop') {
    Add-Type -AssemblyName System.Security
} else {
    Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
}

function Write-PublisherFile([string]$Path, [byte[]]$Bytes) {
    # CreateNew also protects against a concurrent initialization or a path collision.
    $file = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try {
        $file.Write($Bytes, 0, $Bytes.Length)
        $file.Flush($true)
    } finally {
        $file.Dispose()
    }
}

$local = [Environment]::GetFolderPath('LocalApplicationData')
if (-not $local) { throw 'LocalApplicationData is unavailable.' }
$store = [IO.Path]::Combine($local, 'TruthBenchmarkPublisher')
$keyPath = [IO.Path]::Combine($store, $Repo.Replace('/', '-') + '.key')
$PublicKey = [IO.Path]::GetFullPath($PublicKey)
$project = [IO.Path]::GetDirectoryName($PSScriptRoot) + '\'
if ($keyPath.StartsWith($project, [StringComparison]::OrdinalIgnoreCase) -or
    $PublicKey.StartsWith($store + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Keep the publisher key store separate from project and public files.'
}
if ($sign) {
    $Payload = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Payload)
    $Signature = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Signature)
    if ($Payload -notmatch '\A[A-Za-z]:[\\/]' -or $Signature -notmatch '\A[A-Za-z]:[\\/]' -or
        $Signature.StartsWith($store + '\', [StringComparison]::OrdinalIgnoreCase) -or
        $Payload.StartsWith($store + '\', [StringComparison]::OrdinalIgnoreCase) -or
        -not [IO.File]::Exists($Payload) -or (Test-Path -LiteralPath $Signature)) {
        throw 'Provide a local payload and an unused local signature file path.'
    }
}
foreach ($path in @($store, $keyPath, $PublicKey)) {
    if ((Test-Path -LiteralPath $path) -and
        ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing a redirected publisher key path.'
    }
}
$hasKey = [IO.File]::Exists($keyPath)
$pinned = [IO.File]::Exists($PublicKey)
if ($pinned -and -not $hasKey) {
    throw 'The public key is already pinned but its private key is missing. Refusing to replace it.'
}
if (-not $Initialize -and (-not $pinned -or -not $hasKey)) {
    throw 'Publisher identity is not initialized. Use -Initialize explicitly with a separate pin for each fork.'
}
if (-not $pinned) {
    if (Test-Path -LiteralPath $PublicKey) { throw 'The public key path must be a file.' }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($PublicKey))
}

# Bind the encrypted blob to both the Windows user and the full repository name.
# Two different owner/repo pairs can otherwise have the same hyphenated filename.
$entropy = [Text.Encoding]::UTF8.GetBytes('TruthBenchmarkPublisher/' + $Repo.ToLowerInvariant())
$scope = [DataProtectionScope]::CurrentUser
$format = [CngKeyBlobFormat]::Pkcs8PrivateBlob
$rsa = $null
$plain = $null
try {
    if ($hasKey) {
        try {
            $plain = [ProtectedData]::Unprotect([IO.File]::ReadAllBytes($keyPath), $entropy, $scope)
            $imported = [CngKey]::Import($plain, $format)
            try { $rsa = [RSACng]::new($imported) } finally { $imported.Dispose() }
        } catch {
            throw 'Cannot open the publisher key for this Windows user and repository. No key was replaced.'
        } finally {
            if ($null -ne $plain) { [Array]::Clear($plain, 0, $plain.Length) }
        }
    } else {
        # RSACng creates an unnamed ephemeral key. Only DPAPI ciphertext is saved.
        [void][IO.Directory]::CreateDirectory($store)
        $rsa = [RSACng]::new(3072)
        try {
            $plain = $rsa.Key.Export($format)
            $protected = [ProtectedData]::Protect($plain, $entropy, $scope)
        } finally {
            if ($null -ne $plain) { [Array]::Clear($plain, 0, $plain.Length) }
        }
        Write-PublisherFile $keyPath $protected
    }
    if ($rsa.KeySize -ne 3072) { throw 'Expected a 3072-bit RSA publisher key.' }
    $parameters = $rsa.ExportParameters($false)
    $expected = [ordered]@{
        modulus  = [Convert]::ToBase64String($parameters.Modulus)
        exponent = [Convert]::ToBase64String($parameters.Exponent)
    }
    if ($pinned) {
        try {
            $pin = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($PublicKey))
            $names = @($pin.PSObject.Properties.Name)
            $matchesPin = ($names.Count -eq 2 -and $names -ccontains 'modulus' -and $names -ccontains 'exponent' -and
                $pin.modulus -is [string] -and $pin.exponent -is [string] -and
                $pin.modulus -ceq $expected.modulus -and $pin.exponent -ceq $expected.exponent)
        } catch { throw 'Invalid publisher public key JSON.' }
        if (-not $matchesPin) { throw 'Pinned public key differs from the publisher key. Refusing to rotate or sign.' }
    } else {
        $json = ConvertTo-Json -InputObject $expected -Compress
        Write-PublisherFile $PublicKey ([Text.Encoding]::ASCII.GetBytes($json))
    }

    if ($sign) {
        $algorithm = [HashAlgorithmName]::SHA256
        $padding = [RSASignaturePadding]::Pkcs1
        $stream = [IO.File]::Open($Payload, 'Open', 'Read', 'Read')
        try {
            $bytes = $rsa.SignData($stream, $algorithm, $padding)
            $stream.Position = 0
            if (-not $rsa.VerifyData($stream, $bytes, $algorithm, $padding)) {
                throw 'Publisher signature did not verify.'
            }
            $text = [Convert]::ToBase64String($bytes)
            Write-PublisherFile $Signature ([Text.Encoding]::ASCII.GetBytes($text))
        } finally { $stream.Dispose() }
    }
} finally {
    if ($null -ne $rsa) { $rsa.Dispose() }
}
