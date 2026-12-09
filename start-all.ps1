# Start the whole app (backend :8000 SQLite + frontend preview :4174).
# Opens two terminal windows; keep them open while using the app.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Test-Path "$root\dist\index.html")) {
    Push-Location $root
    npm run build
    Pop-Location
}

Start-Process powershell -WorkingDirectory "$root\backend" -ArgumentList '-NoExit', '-Command', "`$env:DATABASE_URL='sqlite:///./dev.db'; .\.venv\Scripts\python.exe -m uvicorn app.main:app --port 8000"
Start-Process powershell -WorkingDirectory $root -ArgumentList '-NoExit', '-Command', "npm run preview -- --host --port 4174"

Write-Host ""
Write-Host "Backend:  http://localhost:8000/docs"
Write-Host "Frontend: http://localhost:4174"
Write-Host "Phones on same Wi-Fi: http://<this-PC-LAN-IP>:4174"
