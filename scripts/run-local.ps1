$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\setup-tools.ps1")
$env:Path = "$(Join-Path $Root '.tools\node');$env:Path"
foreach ($legacy in @("backend\node_modules", "frontend\node_modules")) {
    $legacyPath = Join-Path $Root $legacy
    if (Test-Path $legacyPath) { Remove-Item $legacyPath -Recurse -Force }
}
Push-Location $Root
npm install
Start-Process -FilePath "node.exe" -ArgumentList "--experimental-strip-types","src/server.ts" -WorkingDirectory (Join-Path $Root "backend")
npm run dev
Pop-Location
