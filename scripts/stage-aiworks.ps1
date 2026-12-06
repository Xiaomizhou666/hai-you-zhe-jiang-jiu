[CmdletBinding(DefaultParameterSetName='Inspection')]
param(
    [Parameter(Mandatory, ParameterSetName='Prompt')][switch]$WithOwnerSecret,
    [Parameter(Mandatory, ParameterSetName='Supplied')][securestring]$OwnerSecret
)

$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$ownerBuild = $WithOwnerSecret -or $PSBoundParameters.ContainsKey('OwnerSecret')
$stageName = 'hai-you-zhe-jiang-jiu'
if ($ownerBuild) {
    Write-Warning '此模式会把项目所有人提供的 Access Secret 以明文写入服务端交付目录和后续生成的 ZIP。任何获得该目录或 ZIP 的人都可读取。'
    $stageName += '-owner-' + [guid]::NewGuid().ToString('N')
}
$stageRoot = Join-Path $projectRoot ('work/aiworks-release/' + $stageName)
$files = @(
    'package.json', 'server.mjs', 'scripts/start.mjs',
    'src/experience.mjs', 'src/retrieval.mjs', 'src/sessions.mjs', 'src/zhihu.mjs',
    'public/app.js', 'public/experience.html', 'public/favicon.svg', 'public/home.css',
    'public/home.js', 'public/index.html', 'public/liukanshan-search-still.png',
    'public/liukanshan-search.svg', 'public/style.css',
    'outputs/four-act-film/four-acts-landscape.mp4',
    'outputs/four-act-film/four-acts-portrait.mp4',
    'outputs/homepage-b-preview/media/desktop.jpg',
    'outputs/homepage-b-preview/media/mobile.jpg'
)

foreach ($file in $files) {
    # The Python media step validates available originals and removes stale staged copies.
    if ($file.EndsWith('.mp4')) { continue }
    $source = Get-Item -LiteralPath (Join-Path $projectRoot $file)
    if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected an ordinary runtime file: $file"
    }
}

# Avoid retaining extra files from a manually modified staging directory.
foreach ($folder in @('work', 'work/aiworks-release', ('work/aiworks-release/' + $stageName))) {
    $path = Join-Path $projectRoot $folder
    if (Test-Path -LiteralPath $path) {
        $item = Get-Item -LiteralPath $path -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Expected an ordinary staging directory: $path"
        }
    }
}
$null = New-Item -Path $stageRoot -ItemType Directory -Force
function Test-StageContents([string]$directory) {
    foreach ($item in (Get-ChildItem -LiteralPath $directory -Force)) {
        $relative = $item.FullName.Substring($stageRoot.Length + 1).Replace('\', '/')
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected link in staging: $relative" }
        if ($item.PSIsContainer) {
            # _tmp contains the official detector's reports, separate from the runtime copy.
            if ($relative -ne '_tmp') { Test-StageContents $item.FullName }
        } elseif ($relative -notin @('package-lock.json', 'src/aiworks-owner.json') -and $relative -notin $files) {
            throw "Unexpected staging file: $relative"
        }
    }
}
Test-StageContents $stageRoot

foreach ($file in $files) {
    if ($file.EndsWith('.mp4')) { continue }
    $target = Join-Path $stageRoot $file
    $null = New-Item -Path (Split-Path -Parent $target) -ItemType Directory -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot $file) -Destination $target -Force
}

& python (Join-Path $PSScriptRoot 'package-cloudbase.py') --stage-aiworks-videos $stageRoot
if ($LASTEXITCODE -ne 0) { throw 'Could not stage the AI Works web videos.' }

& node (Join-Path $PSScriptRoot 'prepare-aiworks-runtime.mjs') $stageRoot
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the AI Works server runtime.' }

Push-Location -LiteralPath $stageRoot
try {
    $npm = if ($env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }
    & $npm install --package-lock-only --ignore-scripts --offline --no-audit --no-fund --no-update-notifier
    if ($LASTEXITCODE -ne 0) { throw "npm could not generate the staging lockfile (exit $LASTEXITCODE)." }
}
finally { Pop-Location }

if ($ownerBuild) {
    $pointer = [IntPtr]::Zero
    try {
        if ($WithOwnerSecret -and [Console]::IsInputRedirected) {
            $value = [Console]::In.ReadLine()
        } else {
            if ($WithOwnerSecret) { $OwnerSecret = Read-Host '请输入本作品用于 AI Works 的 Access Secret' -AsSecureString }
            $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($OwnerSecret)
            $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        }
        if ([string]::IsNullOrWhiteSpace($value) -or $value -match '[\s\p{Cc}]') {
            throw '请输入一行有效的 Access Secret。'
        }
        $json = ConvertTo-Json -InputObject @{ ZHIHU_ACCESS_SECRET = $value } -Compress
        [IO.File]::WriteAllText((Join-Path $stageRoot 'src/aiworks-owner.json'), $json, [Text.UTF8Encoding]::new($false))
    }
    finally {
        if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
        $value = $null
        $json = $null
    }
}

Write-Output "AI Works staging directory: $stageRoot"
