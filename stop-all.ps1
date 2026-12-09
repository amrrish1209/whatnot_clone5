# Stop backend/frontend processes listening on 8000 / 5174 / 4174.
foreach ($port in @(8000, 5174, 4174)) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
        $conns | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object {
            Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue
            Write-Host "Stopped port $port (pid $_)"
        }
    } else {
        Write-Host "Port $port already free"
    }
}
