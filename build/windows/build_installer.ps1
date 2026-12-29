# 构建稿纸 Windows 原生安装程序（build/bin/foolscap-amd64-installer.exe）。
# 无需 NSIS：自动完成 Wails 主程序构建、.syso 资源生成、uninstall.exe 编译、载荷压缩与自解压安装包编译，并在结束时清理全部临时文件。
param(
    [switch]$SkipWailsBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$uninstSyso = Join-Path $repoRoot 'cmd\uninstaller\rsrc_windows_amd64.syso'
$instSyso = Join-Path $repoRoot 'cmd\installer\rsrc_windows_amd64.syso'
$payloadDir = Join-Path $repoRoot 'cmd\installer\payload'
$uninstStageExe = Join-Path $payloadDir 'uninstall.exe'
$appZlib = Join-Path $payloadDir 'foolscap.exe.zlib'
$uninstZlib = Join-Path $payloadDir 'uninstall.exe.zlib'
$appExe = Join-Path $repoRoot 'build\bin\foolscap.exe'
$installerOut = Join-Path $repoRoot 'build\bin\foolscap-amd64-installer.exe'
$icoPath = Join-Path $repoRoot 'build\windows\icon.ico'
$wailsJsonPath = Join-Path $repoRoot 'wails.json'
$packTool = Join-Path $repoRoot 'cmd\installer\packtool.go'

function Invoke-Checked {
    param(
        [string]$FilePath,
        [string[]]$Arguments
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed (exit $LASTEXITCODE): $FilePath $($Arguments -join ' ')"
    }
}

function Test-FileLocked {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        return $false
    }
    try {
        $stream = [System.IO.File]::Open(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
        $stream.Close()
        return $false
    } catch {
        return $true
    }
}

function Move-LockedOutputAside {
    param([string]$TargetPath)
    if (-not (Test-FileLocked -Path $TargetPath)) {
        return
    }
    $dir = Split-Path -Parent $TargetPath
    $base = [System.IO.Path]::GetFileNameWithoutExtension($TargetPath)
    $backupPath = Join-Path $dir "$base.old.exe"

    if (Test-Path -LiteralPath $backupPath) {
        try {
            Remove-Item -LiteralPath $backupPath -Force -ErrorAction Stop
        } catch {
            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $backupPath = Join-Path $dir "$base.old-$stamp.exe"
        }
    }

    Write-Host "[installer] Output file is locked by a running process; renaming to $(Split-Path -Leaf $backupPath)"
    Move-Item -LiteralPath $TargetPath -Destination $backupPath -Force
}

$prevGOOS = $env:GOOS
$prevGOARCH = $env:GOARCH
Push-Location $repoRoot
try {
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'

    $version = '0.1.0'
    if (Test-Path -LiteralPath $wailsJsonPath) {
        $wailsCfg = Get-Content -LiteralPath $wailsJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($wailsCfg.info -and $wailsCfg.info.productVersion) {
            $version = [string]$wailsCfg.info.productVersion
        }
    }

    # 1. 构建主程序 build/bin/foolscap.exe
    if (-not $SkipWailsBuild) {
        $goPath = (& go env GOPATH).Trim()
        $wailsExe = Join-Path $goPath 'bin\wails.exe'
        if (-not (Test-Path -LiteralPath $wailsExe)) {
            $cmd = Get-Command wails -ErrorAction SilentlyContinue
            if (-not $cmd) {
                throw "wails.exe not found in $wailsExe or PATH"
            }
            $wailsExe = $cmd.Source
        }
        Write-Host '[1/5] Building build/bin/foolscap.exe via Wails...'
        Invoke-Checked -FilePath $wailsExe -Arguments @('build')
    } else {
        Write-Host '[1/5] Skipping Wails build (-SkipWailsBuild)...'
    }

    if (-not (Test-Path -LiteralPath $appExe)) {
        throw "Main binary not found: $appExe"
    }
    if (-not (Test-Path -LiteralPath $icoPath)) {
        throw "Icon file not found: $icoPath"
    }

    # 2. 生成卸载与安装程序的 .syso 资源（图标 + PerMonitorV2 + requireAdministrator + 版本信息）
    Write-Host "[2/5] Generating Windows .syso resources (version $version)..."
    Invoke-Checked -FilePath 'go' -Arguments @(
        'run', $packTool, 'syso',
        '-ico', $icoPath,
        '-out', $uninstSyso,
        '-role', 'uninstaller',
        '-version', $version,
        '-admin=true'
    )
    Invoke-Checked -FilePath 'go' -Arguments @(
        'run', $packTool, 'syso',
        '-ico', $icoPath,
        '-out', $instSyso,
        '-role', 'installer',
        '-version', $version,
        '-admin=true'
    )

    # 3. 编译无边框原生卸载程序 uninstall.exe
    New-Item -ItemType Directory -Path $payloadDir -Force | Out-Null
    Write-Host '[3/5] Building cmd/uninstaller...'
    Invoke-Checked -FilePath 'go' -Arguments @(
        'build', '-trimpath',
        '-ldflags', '-H=windowsgui -s -w',
        '-o', $uninstStageExe,
        './cmd/uninstaller'
    )

    # 4. 压缩主程序与卸载程序为内嵌载荷
    Write-Host '[4/5] Compressing payloads (zlib level 9)...'
    Invoke-Checked -FilePath 'go' -Arguments @(
        'run', $packTool, 'compress',
        '-in', $appExe,
        '-out', $appZlib
    )
    Invoke-Checked -FilePath 'go' -Arguments @(
        'run', $packTool, 'compress',
        '-in', $uninstStageExe,
        '-out', $uninstZlib
    )
    Remove-Item -LiteralPath $uninstStageExe -Force -ErrorAction SilentlyContinue

    # 5. 若旧安装包正被打开占用，先改名避让，再构建自包含安装包
    New-Item -ItemType Directory -Path (Split-Path -Parent $installerOut) -Force | Out-Null
    Move-LockedOutputAside -TargetPath $installerOut

    Write-Host '[5/5] Building build/bin/foolscap-amd64-installer.exe...'
    Invoke-Checked -FilePath 'go' -Arguments @(
        'build',
        '-tags', 'embedpayload',
        '-trimpath',
        '-ldflags', '-H=windowsgui -s -w',
        '-o', $installerOut,
        './cmd/installer'
    )

    $info = Get-Item -LiteralPath $installerOut
    $mib = [Math]::Round($info.Length / 1MB, 2)
    Write-Host "Built installer: $installerOut ($($info.Length) B / $mib MiB)"
}
finally {
    # 无论构建成败，清理全部临时 .syso 与暂存载荷，保持工作区干净。
    Remove-Item -LiteralPath $uninstSyso -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $instSyso -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $payloadDir -Recurse -Force -ErrorAction SilentlyContinue

    if ($null -eq $prevGOOS) {
        Remove-Item Env:GOOS -ErrorAction SilentlyContinue
    } else {
        $env:GOOS = $prevGOOS
    }
    if ($null -eq $prevGOARCH) {
        Remove-Item Env:GOARCH -ErrorAction SilentlyContinue
    } else {
        $env:GOARCH = $prevGOARCH
    }
    Pop-Location
}
