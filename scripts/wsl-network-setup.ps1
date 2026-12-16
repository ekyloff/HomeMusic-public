<#
.SYNOPSIS
  Автозапуск WSL2 Ubuntu (Docker Engine) и проброс портов 80/443 (Caddy) для Windows 10.
  На Windows 10 нет networkingMode=mirrored, поэтому входящие соединения с роутера
  (публичный IP -> 192.168.x.x:80/443) пробрасываются в актуальный IP WSL2 Ubuntu
  через `netsh interface portproxy` + правила Windows Firewall.

.EXAMPLE
  # Один раз от администратора: установить автозапуск, открыть Firewall 80/443 и настроить portproxy
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Install
  # Проверить текущее состояние portproxy, Firewall и WSL IP
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Status
  # Убрать задачу и правила portproxy
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Uninstall
#>
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$SyncOnly,
    [string]$Distro = 'Ubuntu',
    [int[]]$Ports = @(80, 443)
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$TaskName = 'HomeMusic WSL2 Startup'
$SyncTaskName = 'HomeMusic WSL2 PortProxy Sync'

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-WslIp([string]$DistroName) {
    $eth0 = (& wsl.exe -d $DistroName -- sh -c "ip -4 -o addr show dev eth0 2>/dev/null | awk '{print `$4}' | cut -d/ -f1 | head -n1" 2>$null | Out-String).Trim()
    if ($eth0 -match '^\d{1,3}(\.\d{1,3}){3}$') {
        return $eth0
    }
    $raw = (& wsl.exe -d $DistroName -- hostname -I 2>$null | Out-String).Trim()
    foreach ($tok in ($raw -split '\s+')) {
        if ($tok -match '^\d{1,3}(\.\d{1,3}){3}$' -and $tok -notlike '127.*') {
            return $tok
        }
    }
    return $null
}

function Test-WslRunning([string]$DistroName) {
    $prev = $env:WSL_UTF8
    $env:WSL_UTF8 = '1'
    try {
        $running = @(& wsl.exe --list --running --quiet 2>$null | ForEach-Object { ($_ -replace '\0', '').Trim() } | Where-Object { $_ })
        return ($running -contains $DistroName)
    } finally {
        $env:WSL_UTF8 = $prev
    }
}

function Ensure-FirewallRules([int[]]$PortList) {
    foreach ($port in $PortList) {
        $name = "HomeMusic Caddy TCP $port"
        $existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
        if (-not $existing) {
            New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -Profile Any | Out-Null
        }
    }
}

function Sync-PortProxy([string]$DistroName, [int[]]$PortList) {
    $ip = Get-WslIp $DistroName
    if (-not $ip) {
        throw "Не удалось получить IP-адрес WSL2 '$DistroName'"
    }
    $current = (& netsh interface portproxy show v4tov4 | Out-String)
    $changed = $false
    foreach ($port in $PortList) {
        $pattern = "(?m)^\s*0\.0\.0\.0\s+$port\s+$([regex]::Escape($ip))\s+$port\s*$"
        if ($current -notmatch $pattern) {
            & netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$port 2>$null | Out-Null
            & netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$port connectaddress=$ip connectport=$port | Out-Null
            $changed = $true
        }
    }
    return @{ Ip = $ip; Changed = $changed }
}

function Ensure-WslAndStack([string]$DistroName) {
    # Wake WSL2 Ubuntu and start lightweight anchor process so Docker Engine stays awake
    & wsl.exe -d $DistroName -- true 2>$null | Out-Null
    $hasAnchor = (& wsl.exe -d $DistroName -- pgrep -f "^sleep infinity$" 2>$null | Out-String).Trim()
    if (-not $hasAnchor) {
        # Launch detached via WMI so parent powershell / Scheduled Task exits immediately without killing the anchor
        $cmdLine = "wsl.exe -d $DistroName --exec sleep infinity"
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
        Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            ProcessStartupInformation = $startup
        } | Out-Null
    }

    # Wait up to 45s for systemd docker.service
    for ($i = 0; $i -lt 45; $i++) {
        & wsl.exe -d $DistroName -- docker info *> $null
        if ($LASTEXITCODE -eq 0) { break }
        Start-Sleep -Seconds 1
    }
}

if ($Status) {
    $running = Test-WslRunning $Distro
    Write-Host "WSL2 '$Distro' запущен : $running"
    if ($running) {
        Write-Host "WSL2 IP                : $(Get-WslIp $Distro)"
    }
    Write-Host "`n--- PortProxy (v4tov4) ---"
    & netsh interface portproxy show v4tov4
    Write-Host "`n--- Firewall ---"
    Get-NetFirewallRule -DisplayName 'HomeMusic Caddy TCP *' -ErrorAction SilentlyContinue |
        Select-Object DisplayName, Enabled, Action | Format-Table -AutoSize
    Write-Host "--- Scheduled Tasks ---"
    Get-ScheduledTask -TaskName $TaskName, $SyncTaskName -ErrorAction SilentlyContinue |
        Select-Object TaskName, State | Format-Table -AutoSize
    exit 0
}

if (-not (Test-IsAdmin)) {
    throw "Требуются права администратора (UAC) для настройки portproxy / Firewall / Scheduled Task."
}

if ($Uninstall) {
    foreach ($t in @($TaskName, $SyncTaskName)) {
        if (Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $t -Confirm:$false
            Write-Host "Задача '$t' удалена."
        }
    }
    foreach ($port in $Ports) {
        & netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$port 2>$null | Out-Null
        Remove-NetFirewallRule -DisplayName "HomeMusic Caddy TCP $port" -ErrorAction SilentlyContinue
    }
    Write-Host "Правила portproxy и Firewall очищены."
    exit 0
}

if ($SyncOnly) {
    # Zero-wake: do not wake sleeping WSL2 during periodic sync
    if (-not (Test-WslRunning $Distro)) { exit 0 }
    $res = Sync-PortProxy $Distro $Ports
    if ($res.Changed) {
        Write-Host "PortProxy обновлён -> $($res.Ip) (порты: $($Ports -join ', '))"
    }
    exit 0
}

# Main execution (both direct run and -Install)
Ensure-FirewallRules $Ports
Ensure-WslAndStack $Distro
$res = Sync-PortProxy $Distro $Ports
Write-Host "Firewall и PortProxy настроены -> $($res.Ip) (TCP $($Ports -join ', '))"

if ($Install) {
    $wscriptExe = (Get-Command wscript.exe).Source
    $hiddenLauncher = Join-Path $PSScriptRoot 'run-hidden.vbs'
    if (-not (Test-Path $hiddenLauncher)) {
        throw "Не найден скрытый лаунчер '$hiddenLauncher'"
    }
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew

    # 1) At logon: wake WSL2 Ubuntu + keep anchor + sync portproxy (via wscript.exe to avoid console flash)
    $bootAction = New-ScheduledTaskAction -Execute $wscriptExe -WorkingDirectory $Root `
        -Argument "//B //NoLogo `"$hiddenLauncher`" `"$PSCommandPath`" -Distro $Distro"
    $bootTrigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    Register-ScheduledTask -TaskName $TaskName -Action $bootAction -Trigger $bootTrigger -Principal $principal -Settings $settings `
        -Description "Автозапуск WSL2 Ubuntu (Docker Engine) и проброс портов 80/443 для HomeMusic" -Force | Out-Null

    # 2) Every 2 minutes (zero-wake): re-sync portproxy if WSL2 restarted and changed IP
    $syncAction = New-ScheduledTaskAction -Execute $wscriptExe -WorkingDirectory $Root `
        -Argument "//B //NoLogo `"$hiddenLauncher`" `"$PSCommandPath`" -SyncOnly -Distro $Distro"
    $syncTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
        -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
    $syncSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $SyncTaskName -Action $syncAction -Trigger $syncTrigger -Principal $principal -Settings $syncSettings `
        -Description "Обновление netsh portproxy 80/443 при смене IP WSL2 Ubuntu (zero-wake)" -Force | Out-Null

    Write-Host "Установлены задачи: '$TaskName' (при входе) и '$SyncTaskName' (каждые 2 мин, zero-wake, скрытый запуск)."
}
