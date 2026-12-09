# Install a Windows logon task that runs start-all.ps1 automatically
# every time you log in. Run once in PowerShell:
#   powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\start-all.ps1`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName 'WhatnotClone' -Action $action -Trigger $trigger -Description 'Whatnot clone backend + frontend' -Force | Out-Null
Write-Host "Installed: WhatnotClone will start at every Windows logon."
Write-Host "Start it right now with:  Start-ScheduledTask -TaskName WhatnotClone"
Write-Host "Remove it later with:    Unregister-ScheduledTask -TaskName WhatnotClone -Confirm:`$false"
