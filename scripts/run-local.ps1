$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\setup-tools.ps1")
$env:Path = "$(Join-Path $Root '.tools\node');$env:Path"
Push-Location (Join-Path $Root "backend")
npm install
Start-Process -FilePath "node.exe" -ArgumentList "--experimental-strip-types","src/server.ts" -WorkingDirectory (Get-Location)
Pop-Location
Push-Location (Join-Path $Root "frontend")
npm install
npm run dev
Pop-Location
