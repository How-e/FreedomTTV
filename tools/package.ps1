$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
function Get-StreamDigest([System.IO.Stream] $InputStream) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($InputStream)).Replace('-', '') }
    finally { $sha.Dispose() }
}
function Get-PathDigest([string] $FilePath) {
    $reader = [System.IO.File]::OpenRead($FilePath)
    try { Get-StreamDigest $reader } finally { $reader.Dispose() }
}
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'extension'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $source 'manifest.json') | ConvertFrom-Json
$version = $manifest.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid extension version' }
$package = Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json
if ($package.version -ne $version) { throw 'Manifest and package versions differ' }
$names = @('manifest.json','popup.html','popup.css','popup.js','updates.js','update-settings.js','settings.js','counter.js','content.js','site.css',
    'recording.js','recording-player.js','break-view.js','midroll.js','player.js','icons/16.png','icons/32.png','icons/48.png',
    'icons/128.png','vendor/hls.light.min.js','vendor/hls.LICENSE.txt','vendor/Apache-2.0.txt')
$files = [ordered]@{ 'LICENSE' = (Join-Path $root 'LICENSE') }
foreach ($name in $names) { $files[$name] = Join-Path $source $name }
foreach ($name in $files.Keys) {
    $file = Get-Item -LiteralPath $files[$name]
    if ($file.LinkType -or $file.Directory.LinkType) { throw "Unexpected link in $name" }
}
$dest = New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist')
$archive = Join-Path $dest.FullName "FreedomTTV-$version.zip"
$temp = Join-Path $dest.FullName ([guid]::NewGuid().ToString() + '.zip')
$zip = [System.IO.Compression.ZipFile]::Open($temp, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($name in $files.Keys) {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $files[$name], $name) | Out-Null
    }
} finally { $zip.Dispose() }
$zip = [System.IO.Compression.ZipFile]::OpenRead($temp)
try {
    if ($zip.Entries.Count -ne $files.Count) { throw 'Unexpected archive contents' }
    foreach ($name in $files.Keys) {
        $entry = $zip.GetEntry($name)
        if (!$entry) { throw "Missing $name" }
        $stream = $entry.Open()
        try {
            if ((Get-StreamDigest $stream) -ne (Get-PathDigest $files[$name])) {
                throw "Packaged file mismatch for $name"
            }
        } finally { $stream.Dispose() }
    }
} finally { $zip.Dispose() }
Move-Item -LiteralPath $temp -Destination $archive -Force
Write-Output $archive
Get-PathDigest $archive
