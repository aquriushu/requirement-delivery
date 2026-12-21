$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PidFile = Join-Path $Root ".run\app.pid"
$Log = Join-Path $Root ".run\app.log"
$Port = 18480
$OnWindows = -not $PSVersionTable.Platform -or $PSVersionTable.Platform -eq "Win32NT"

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

if ($OnWindows) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\setup-tools.ps1")
    $env:Path = "$(Join-Path $Root '.tools\node');$env:Path"
    $Node = "node.exe"
} else {
    sh (Join-Path $Root "scripts/setup-tools.sh")
    $env:Path = "$(Join-Path $Root '.tools/node/bin'):$env:Path"
    $Node = "node"
}
New-Item -ItemType Directory -Force -Path (Join-Path $Root ".run") | Out-Null

foreach ($legacy in @("backend\node_modules", "frontend\node_modules")) {
    $legacyPath = Join-Path $Root $legacy
    if (Test-Path $legacyPath) { Remove-Item $legacyPath -Recurse -Force }
}

if (-not (Test-Path (Join-Path $Root "node_modules"))) {
    Write-Host "正在安装依赖（只做一次）..."
    Push-Location $Root
    npm install
    $installCode = $LASTEXITCODE
    Pop-Location
    if ($installCode -ne 0) { Write-Error "安装依赖失败"; exit 1 }
}

if (-not (Test-Path (Join-Path $Root "frontend\dist\index.html"))) {
    Write-Host "正在构建前端页面（只做一次）..."
    Push-Location $Root
    npm run build
    $buildCode = $LASTEXITCODE
    Pop-Location
    if ($buildCode -ne 0) { Write-Error "构建前端失败"; exit 1 }
}

$startArgs = @{
    FilePath = $Node
    ArgumentList = "--experimental-strip-types","src/server.ts"
    WorkingDirectory = (Join-Path $Root "backend")
    RedirectStandardOutput = $Log
    RedirectStandardError = "$Log.err"
    PassThru = $true
}
if ($OnWindows) { $startArgs.WindowStyle = "Hidden" }
$process = Start-Process @startArgs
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
