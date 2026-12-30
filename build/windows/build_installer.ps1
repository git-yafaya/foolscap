# 构建稿纸 Windows 原生安装程序（build/bin/foolscap-amd64-installer.exe）。
# 无需 NSIS：自动完成 Wails 主程序构建、.syso 资源生成、uninstall.exe 编译、载荷压缩、可选 3 阶段 Authenticode 签名与自解压安装包编译，并在结束时清理全部临时文件。
param(
    [switch]$SkipWailsBuild,
    [switch]$SkipFrontendBuild,
    [string]$SignThumbprint = $env:FOOLSCAP_SIGN_THUMBPRINT,
    [string]$SignPfxPath = $env:FOOLSCAP_SIGN_PFX,
    [string]$SignPfxPassword = $env:FOOLSCAP_SIGN_PASSWORD,
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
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
$packToolExe = Join-Path ([System.IO.Path]::GetTempPath()) ("foolscap-packtool-" + [Guid]::NewGuid().ToString('N') + '.exe')
$frontendDistIndex = Join-Path $repoRoot 'frontend\dist\index.html'
$script:SignToolPath = $null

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

# 自动查找 Windows SDK 中的 signtool.exe，优先 PATH，其次按 Windows Kits 版本号降序选取最新 x64 版本。
function Resolve-SignTool {
    if ($script:SignToolPath) {
        return $script:SignToolPath
    }

    $cmd = Get-Command 'signtool.exe' -ErrorAction SilentlyContinue
    if ($cmd) {
        $script:SignToolPath = $cmd.Source
        return $script:SignToolPath
    }

    $kitsCandidates = @(Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' -File -ErrorAction SilentlyContinue)
    if ($kitsCandidates.Count -gt 0) {
        $latest = $kitsCandidates | Sort-Object -Descending -Property {
            $verDir = Split-Path -Leaf (Split-Path -Parent (Split-Path -Parent $_.FullName))
            try { [version]$verDir } catch { [version]'0.0.0.0' }
        }, FullName | Select-Object -First 1
        $script:SignToolPath = $latest.FullName
        return $script:SignToolPath
    }

    throw '已启用代码签名，但未找到 signtool.exe。请安装 Windows SDK（Signing Tools）或将其加入 PATH。'
}

# 对单个可执行文件执行 SHA-256 + RFC3161 时间戳 Authenticode 签名；未配置证书参数时静默跳过。
function Invoke-AuthenticodeSign {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath
    )

    $thumbprint = if ($null -ne $SignThumbprint) { ($SignThumbprint -replace '\s+', '') } else { '' }
    $pfxPath = if ($null -ne $SignPfxPath) { $SignPfxPath.Trim() } else { '' }
    if ([string]::IsNullOrWhiteSpace($thumbprint) -and [string]::IsNullOrWhiteSpace($pfxPath)) {
        return
    }
    if (-not [string]::IsNullOrWhiteSpace($thumbprint) -and -not [string]::IsNullOrWhiteSpace($pfxPath)) {
        throw '不能同时指定 -SignThumbprint 与 -SignPfxPath，请仅选择其中一种签名方式。'
    }
    if (-not [string]::IsNullOrWhiteSpace($pfxPath) -and -not (Test-Path -LiteralPath $pfxPath)) {
        throw "找不到签名证书文件：$pfxPath"
    }
    if (-not (Test-Path -LiteralPath $FilePath)) {
        throw "找不到待签名文件：$FilePath"
    }

    $signTool = Resolve-SignTool
    $signArgs = [System.Collections.Generic.List[string]]::new()
    $signArgs.Add('sign')
    $signArgs.Add('/fd')
    $signArgs.Add('SHA256')
    if (-not [string]::IsNullOrWhiteSpace($TimestampUrl)) {
        $signArgs.Add('/tr')
        $signArgs.Add($TimestampUrl.Trim())
        $signArgs.Add('/td')
        $signArgs.Add('SHA256')
    }

    if (-not [string]::IsNullOrWhiteSpace($thumbprint)) {
        $signArgs.Add('/sha1')
        $signArgs.Add($thumbprint)
    } else {
        $signArgs.Add('/f')
        $signArgs.Add($pfxPath)
        if (-not [string]::IsNullOrEmpty($SignPfxPassword)) {
            $signArgs.Add('/p')
            $signArgs.Add($SignPfxPassword)
        }
    }
    $signArgs.Add($FilePath)

    Write-Host "[sign] Signing $(Split-Path -Leaf $FilePath)..."
    # 直接调用 signtool，避免失败时将包含 /p 密码的参数串输出到日志或异常消息。
    & $signTool @($signArgs.ToArray())
    if ($LASTEXITCODE -ne 0) {
        throw "signtool.exe 签名失败（退出码 $LASTEXITCODE）：$FilePath"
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

    # 若启用了代码签名，提前校验参数与 signtool.exe 可用性，避免耗时构建完成后才失败。
    $hasThumbprint = -not [string]::IsNullOrWhiteSpace($SignThumbprint)
    $hasPfx = -not [string]::IsNullOrWhiteSpace($SignPfxPath)
    if ($hasThumbprint -and $hasPfx) {
        throw '不能同时指定 -SignThumbprint 与 -SignPfxPath，请仅选择其中一种签名方式。'
    }
    if ($hasPfx -and -not (Test-Path -LiteralPath $SignPfxPath.Trim())) {
        throw "找不到签名证书文件：$($SignPfxPath.Trim())"
    }
    if ($hasThumbprint -or $hasPfx) {
        $null = Resolve-SignTool
    }

    $version = '0.8.4'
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
        $wailsArgs = @('build', '-skipbindings')
        if ($SkipFrontendBuild) {
            if (-not (Test-Path -LiteralPath $frontendDistIndex)) {
                throw "已指定 -SkipFrontendBuild，但未找到已构建的前端产物：$frontendDistIndex"
            }
            $wailsArgs += '-s'
            Write-Host '[1/5] Building build/bin/foolscap.exe via Wails (-skipbindings -s)...'
        } else {
            Write-Host '[1/5] Building build/bin/foolscap.exe via Wails (-skipbindings)...'
        }
        Invoke-Checked -FilePath $wailsExe -Arguments $wailsArgs
    } else {
        Write-Host '[1/5] Skipping Wails build (-SkipWailsBuild)...'
    }

    if (-not (Test-Path -LiteralPath $appExe)) {
        throw "Main binary not found: $appExe"
    }
    if (-not (Test-Path -LiteralPath $icoPath)) {
        throw "Icon file not found: $icoPath"
    }

    # 签名阶段 1/3：在压缩内嵌载荷前先对主程序 foolscap.exe 签名。
    Invoke-AuthenticodeSign -FilePath $appExe

    # 2. 一次性编译打包辅助工具并生成卸载与安装程序的 .syso 资源（图标 + PerMonitorV2 + requireAdministrator + 版本信息）
    Write-Host "[2/5] Generating Windows .syso resources (version $version)..."
    Invoke-Checked -FilePath 'go' -Arguments @('build', '-o', $packToolExe, $packTool)
    Invoke-Checked -FilePath $packToolExe -Arguments @(
        'syso',
        '-ico', $icoPath,
        '-out', $uninstSyso,
        '-role', 'uninstaller',
        '-version', $version,
        '-admin=true'
    )
    Invoke-Checked -FilePath $packToolExe -Arguments @(
        'syso',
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

    # 签名阶段 2/3：在压缩内嵌载荷前对暂存 uninstall.exe 签名。
    Invoke-AuthenticodeSign -FilePath $uninstStageExe

    # 4. 并发压缩主程序与卸载程序为内嵌载荷
    Write-Host '[4/5] Compressing payloads in parallel (zlib level 9)...'
    Invoke-Checked -FilePath $packToolExe -Arguments @(
        'compress-batch',
        $appExe, $appZlib,
        $uninstStageExe, $uninstZlib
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

    # 签名阶段 3/3：对最终生成的自解压安装包签名。
    Invoke-AuthenticodeSign -FilePath $installerOut

    $info = Get-Item -LiteralPath $installerOut
    $mib = [Math]::Round($info.Length / 1MB, 2)
    Write-Host "Built installer: $installerOut ($($info.Length) B / $mib MiB)"
}
finally {
    # 无论构建成败，清理全部临时 .syso、打包工具副本与暂存载荷，保持工作区干净。
    Remove-Item -LiteralPath $packToolExe -Force -ErrorAction SilentlyContinue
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
