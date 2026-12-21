$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PidFile = Join-Path $Root ".run\app.pid"
$Log = Join-Path $Root ".run\app.log"
$Port = 18480

function Get-RunningPid {
    if (-not (Test-Path $PidFile)) { return $null }
    $value = (Get-Content $PidFile -Raw).Trim()
    if (-not $value) { return $null }
    $process = Get-Process -Id ([int]$value) -ErrorAction SilentlyContinue
    if ($process) { return [int]$value }
    return $null
}

if ($args[0] -eq "stop") {
    $runningPid = Get-RunningPid
    if ($runningPid) { Stop-Process -Id $runningPid -Force -ErrorAction SilentlyContinue }
    Remove-Item $PidFile -ErrorAction SilentlyContinue
    exit 0
}

if (Get-RunningPid) {
    Start-Process "http://127.0.0.1:$Port"
    exit 0
}

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\setup-tools.ps1")
$env:Path = "$(Join-Path $Root '.tools\node');$env:Path"
New-Item -ItemType Directory -Force -Path (Join-Path $Root ".run") | Out-Null

if (-not (Test-Path (Join-Path $Root "frontend\dist\index.html"))) {
    Write-Host "正在构建前端页面（只做一次）..."
    Push-Location (Join-Path $Root "frontend")
    npm install
    npm run build
    Pop-Location
}

if (-not (Test-Path (Join-Path $Root "backend\node_modules"))) {
    Write-Host "正在安装后端依赖（只做一次）..."
    Push-Location (Join-Path $Root "backend")
    npm install
    Pop-Location
}

$process = Start-Process -FilePath "node.exe" `
    -ArgumentList "--experimental-strip-types","src/server.ts" `
    -WorkingDirectory (Join-Path $Root "backend") `
    -RedirectStandardOutput $Log `
    -RedirectStandardError "$Log.err" `
    -WindowStyle Hidden `
    -PassThru
$process.Id | Set-Content $PidFile

for ($i = 0; $i -lt 40; $i++) {
    try {
        Invoke-WebRequest "http://127.0.0.1:$Port/api/runtime" -UseBasicParsing -TimeoutSec 1 | Out-Null
        Start-Process "http://127.0.0.1:$Port"
        exit 0
    } catch {
        Start-Sleep -Milliseconds 500
    }
}

Write-Error "启动没有成功，日志在 $Log"
exit 1
