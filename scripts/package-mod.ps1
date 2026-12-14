# 打包 hi-music Folia 模组为可从 zip 安装的包。
# 用法：pwsh -File 项目/hi-music-folia-mod/scripts/package-mod.ps1
# 输出：项目/hi-music-folia-mod/dist/hi-music-<version>.zip（mod.json 在根目录）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$modDir = Join-Path $root 'mod'
$distDir = Join-Path $root 'dist'
$manifest = Join-Path $modDir 'mod.json'
if (-not (Test-Path $manifest)) { throw "mod.json 不存在：$manifest" }
$mod = Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
if ($mod.folium -ne 2) { throw "mod.json folium 必须是 2" }
if (-not $mod.id -or -not $mod.version) { throw "mod.json 缺 id/version" }
$zip = Join-Path $distDir ("{0}-{1}.zip" -f $mod.id, $mod.version)
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
if (Test-Path $zip) { Remove-Item $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($modDir, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false, [System.Text.Encoding]::UTF8)
# 验证 zip 根有 mod.json 且无多余顶层目录
$archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
try {
    $entries = $archive.Entries | ForEach-Object { $_.FullName }
    if ($entries -notcontains 'mod.json') { throw 'zip 根目录没有 mod.json' }
    if (($entries | Where-Object { $_ -like '*tests*' }).Count -gt 0) { throw 'zip 里不应有 tests' }
} finally { $archive.Dispose() }
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
"zip      = $zip"
"size     = $([math]::Round((Get-Item $zip).Length / 1MB, 2)) MB"
"sha256   = $hash"
$hash | Set-Content (Join-Path $distDir ("{0}-{1}.sha256.txt" -f $mod.id, $mod.version)) -Encoding ASCII
