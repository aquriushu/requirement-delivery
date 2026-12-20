$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Tools = Join-Path $Root ".tools"
$Stage = Join-Path $Tools "stage"
New-Item -ItemType Directory -Force -Path $Stage | Out-Null

if (Test-Path (Join-Path $Tools "node\node.exe")) {
    exit 0
}

$NodeArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }

Write-Output "正在下载 Node.js v22.24.0 ..."
$NodeZip = Join-Path $Stage "node.zip"
Invoke-WebRequest "https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-$NodeArch.zip" -OutFile $NodeZip
Expand-Archive $NodeZip -DestinationPath $Stage -Force
$Extracted = Get-ChildItem $Stage -Directory | Where-Object { $_.Name -like "node-v22.24.0-win-*" } | Select-Object -First 1
if (Test-Path (Join-Path $Tools "node")) { Remove-Item (Join-Path $Tools "node") -Recurse -Force }
cmd /c mklink /J "$(Join-Path $Tools 'node')" "$($Extracted.FullName)" | Out-Null

Write-Output "Node.js 已就绪：$(Join-Path $Tools 'node\node.exe')"
