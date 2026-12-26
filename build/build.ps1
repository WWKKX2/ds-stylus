# 构建单文件 exe（在仓库根目录执行）
# 用法：powershell -ExecutionPolicy Bypass -File build\build.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

Write-Host '==> node tests'
node --test
if ($LASTEXITCODE -ne 0) { throw 'tests failed' }

Write-Host '==> icon (multi-size ico from build\icon\src.ico)'
go run ./build/icotool -in build\icon\src.ico -out build\icon\deepseek.ico -preview build\icon\preview-256.png
if ($LASTEXITCODE -ne 0) { throw 'icotool failed' }

Write-Host '==> resources (icon + version info + manifest)'
$gvi = Join-Path (go env GOPATH) 'bin\goversioninfo.exe'
if (Test-Path $gvi) {
    & $gvi -o cmd\host\rsrc_windows_amd64.syso build\versioninfo.json
    if ($LASTEXITCODE -ne 0) { throw 'goversioninfo failed' }
} else {
    Write-Host 'goversioninfo not found, skip resources (run: go install github.com/josephspurrier/goversioninfo/cmd/goversioninfo@latest)'
}

Write-Host '==> go build'
New-Item -ItemType Directory -Force -Path dist | Out-Null
go build -trimpath -ldflags '-s -w -H=windowsgui' -o dist\DeepSeekStylus.exe .\cmd\host
if ($LASTEXITCODE -ne 0) { throw 'build failed' }

Get-Item dist\DeepSeekStylus.exe | Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 2) } }, LastWriteTime
