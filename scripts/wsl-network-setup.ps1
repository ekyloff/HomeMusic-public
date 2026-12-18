<#
.SYNOPSIS
  Автозапуск WSL2 Ubuntu (Docker Engine) и нативный Windows Caddy (TCP 80/443 + UDP 443 HTTP/3 QUIC) для HomeMusic.
  На Windows 10 нет networkingMode=mirrored, а `netsh interface portproxy` (iphlpsvc) не умеет UDP (HTTP/3),
  стирает реальный IP клиента и вызывает затыки HTTP/2 под буферблоатом стримов.
  Поэтому Caddy работает нативно в Windows (из %LOCALAPPDATA%\HomeMusic\caddy\caddy.exe), принимает внешний
  трафик напрямую (HTTP/1.1, HTTP/2, HTTP/3 QUIC), раздаёт библиотеку напрямую с NTFS по X-Accel-Redirect
  и проксирует API в актуальный IP WSL2 Ubuntu (:8080).

.EXAMPLE
  # Один раз от администратора: автозапуск WSL2, правила Firewall TCP 80/443 + UDP 443, нативный Caddy и sync-задача
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Install
  # Проверить текущее состояние WSL2, нативного Caddy, Firewall, portproxy и задач
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Status
  # Остановить нативный Caddy, убрать задачи и правила Firewall
  powershell.exe -ExecutionPolicy Bypass -File .\scripts\wsl-network-setup.ps1 -Uninstall
#>
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$SyncOnly,
    [switch]$RestartCaddy,
    [string]$Distro = 'Ubuntu',
    [string]$CaddyDir = (Join-Path $env:LOCALAPPDATA 'HomeMusic\caddy'),
    [int]$HubPort = 8080
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$TaskName = 'HomeMusic WSL2 Startup'
$SyncTaskName = 'HomeMusic WSL2 Caddy Sync'
$LegacySyncTaskName = 'HomeMusic WSL2 PortProxy Sync'
$CaddyExe = Join-Path $CaddyDir 'caddy.exe'
$CaddyfilePath = Join-Path $CaddyDir 'Caddyfile'
$UpstreamPath = Join-Path $CaddyDir 'upstream.caddy'
$CaddyLogPath = Join-Path $CaddyDir 'caddy.log'
$CaddyDataDir = Join-Path $CaddyDir 'data'

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Read-EnvMap([string]$Path) {
    $map = @{}
    if (-not (Test-Path $Path)) { return $map }
    foreach ($line in (Get-Content -Path $Path -Encoding UTF8)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $idx = $trimmed.IndexOf('=')
        if ($idx -lt 1) { continue }
        $k = $trimmed.Substring(0, $idx).Trim()
        $v = $trimmed.Substring($idx + 1).Trim()
        if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
            if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
        }
        $map[$k] = $v
    }
    return $map
}

function Convert-ToForwardSlash([string]$Path) {
    if (-not $Path) { return '' }
    return ($Path -replace '\\', '/').TrimEnd('/')
}

function Convert-WslPathToWindows([string]$Path) {
    if (-not $Path) { return '' }
    if ($Path -match '^/mnt/([a-zA-Z])/(.*)$') {
        $drive = $Matches[1].ToUpperInvariant()
        $rest = $Matches[2]
        return "${drive}:/$rest"
    }
    return Convert-ToForwardSlash $Path
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $normalized = $Content -replace "`r`n", "`n"
    if (Test-Path $Path) {
        $existing = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
        if ($existing -eq $normalized) {
            return $false
        }
    }
    $enc = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($Path, $normalized, $enc)
    return $true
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

function Clear-LegacyPortProxy {
    foreach ($port in @(80, 443)) {
        & netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$port 2>$null | Out-Null
    }
}

function Disable-WslLso {
    try {
        Disable-NetAdapterLso -Name '*WSL*' -ErrorAction SilentlyContinue | Out-Null
    } catch {
        # Ignore if WSL adapter is not created yet
    }
}

function Ensure-FirewallRules {
    $rules = @(
        @{ Name = 'HomeMusic Caddy TCP 80';  Protocol = 'TCP'; Port = 80  },
        @{ Name = 'HomeMusic Caddy TCP 443'; Protocol = 'TCP'; Port = 443 },
        @{ Name = 'HomeMusic Caddy UDP 443'; Protocol = 'UDP'; Port = 443 }
    )
    foreach ($r in $rules) {
        $existing = Get-NetFirewallRule -DisplayName $r.Name -ErrorAction SilentlyContinue
        if (-not $existing) {
            New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Action Allow `
                -Protocol $r.Protocol -LocalPort $r.Port -Profile Any | Out-Null
        }
    }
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

function Get-CaddyProcesses {
    return @(Get-Process -Name 'caddy' -ErrorAction SilentlyContinue)
}

function Invoke-CaddyCli([string[]]$Arguments) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = (& $CaddyExe @Arguments 2>&1 | ForEach-Object { $_.ToString() }) -join "`n"
        return @{ ExitCode = $LASTEXITCODE; Output = $out }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Stop-NativeCaddy {
    $procs = Get-CaddyProcesses
    if ($procs.Count -eq 0) { return }
    if (Test-Path $CaddyExe) {
        try {
            Invoke-CaddyCli @('stop') | Out-Null
        } catch {
            # Fallback to process kill below
        }
        Start-Sleep -Milliseconds 600
    }
    $remaining = Get-CaddyProcesses
    foreach ($p in $remaining) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 400
}

function Write-CaddyConfigs([string]$PublicDomain, [string]$MusicRootWin, [string]$WslIp, [int]$Port) {
    if (-not (Test-Path $CaddyDir)) { New-Item -ItemType Directory -Path $CaddyDir -Force | Out-Null }
    if (-not (Test-Path $CaddyDataDir)) { New-Item -ItemType Directory -Path $CaddyDataDir -Force | Out-Null }

    $dataSlash = Convert-ToForwardSlash $CaddyDataDir
    $logSlash = Convert-ToForwardSlash $CaddyLogPath
    $upstreamSlash = Convert-ToForwardSlash $UpstreamPath
    $isIp = ($PublicDomain -match '^\d{1,3}(\.\d{1,3}){3}$')

    $globalLines = @('{')
    if ($isIp) {
        $globalLines += "`tdefault_sni $PublicDomain"
    }
    $globalLines += "`tpersist_config off"
    $globalLines += "`tstorage file_system `"$dataSlash`""
    $globalLines += "`tlog {"
    $globalLines += "`t`toutput file `"$logSlash`" {"
    $globalLines += "`t`t`troll_size 10mb"
    $globalLines += "`t`t`troll_keep 3"
    $globalLines += "`t`t}"
    $globalLines += "`t`tlevel WARN"
    $globalLines += "`t}"
    $globalLines += '}'

    $siteLines = @("$PublicDomain {")
    if ($isIp) {
        $siteLines += "`ttls {"
        $siteLines += "`t`tissuer acme {"
        $siteLines += "`t`t`tprofile shortlived"
        $siteLines += "`t`t}"
        $siteLines += "`t}"
    }
    $siteLines += "`tencode zstd gzip"
    $siteLines += "`theader {"
    $siteLines += "`t`tStrict-Transport-Security `"max-age=31536000`""
    $siteLines += "`t`tX-Content-Type-Options nosniff"
    $siteLines += "`t`tX-Frame-Options DENY"
    $siteLines += "`t`tReferrer-Policy same-origin"
    $siteLines += "`t`t-Server"
    $siteLines += "`t}"
    $siteLines += "`timport `"$upstreamSlash`""
    $siteLines += '}'

    $caddyfileContent = ($globalLines + $siteLines) -join "`n"
    $caddyfileContent += "`n"

    $hasMusicRoot = ($MusicRootWin -and (Test-Path $MusicRootWin))
    if ($hasMusicRoot) {
        $musicSlash = Convert-ToForwardSlash $MusicRootWin
        $upstreamContent = @(
            "reverse_proxy ${WslIp}:${Port} {",
            "`tflush_interval -1",
            "`theader_up X-HomeMusic-Accel music",
            "`t@accel header X-Accel-Redirect *",
            "`thandle_response @accel {",
            "`t`troot * `"$musicSlash`"",
            "`t`trewrite * {rp.header.X-Accel-Redirect}",
            "`t`turi strip_prefix /_files/music",
            "`t`tcopy_response_headers {",
            "`t`t`tinclude Content-Type Cache-Control Access-Control-Allow-Origin Access-Control-Allow-Methods Access-Control-Allow-Headers Access-Control-Expose-Headers X-HomeMusic-Hub X-HomeMusic-Listen-Kind X-HomeMusic-Source X-HomeMusic-Variant X-HomeMusic-Audio-Ref",
            "`t`t}",
            "`t`tfile_server",
            "`t}",
            "}"
        ) -join "`n"
        $upstreamContent += "`n"
    } else {
        $upstreamContent = @(
            "reverse_proxy ${WslIp}:${Port} {",
            "`tflush_interval -1",
            "}"
        ) -join "`n"
        $upstreamContent += "`n"
    }

    $c1 = Write-Utf8NoBom $CaddyfilePath $caddyfileContent
    $c2 = Write-Utf8NoBom $UpstreamPath $upstreamContent
    return @{ Changed = ($c1 -or $c2); MusicAccel = $hasMusicRoot }
}

function Start-NativeCaddy {
    $cmdLine = "`"$CaddyExe`" run --config `"$CaddyfilePath`" --adapter caddyfile"
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmdLine
        CurrentDirectory = $CaddyDir
        ProcessStartupInformation = $startup
    }
    if ($res.ReturnValue -ne 0) {
        throw "Не удалось запустить нативный Caddy (Win32_Process.Create code=$($res.ReturnValue))."
    }
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 250
        $p = Get-Process -Id $res.ProcessId -ErrorAction SilentlyContinue
        if (-not $p) {
            $tail = ''
            if (Test-Path $CaddyLogPath) {
                $tail = (Get-Content -Path $CaddyLogPath -Tail 15 -ErrorAction SilentlyContinue) -join "`n"
            }
            throw "Нативный Caddy завершился сразу после старта.`n$tail"
        }
        # Confirm port 443 is bound or at least alive for 1.5s
        if ($i -ge 5) {
            $bound = Get-NetTCPConnection -LocalPort 443 -State Listen -OwningProcess $res.ProcessId -ErrorAction SilentlyContinue
            if ($bound) { return $res.ProcessId }
        }
    }
    return $res.ProcessId
}

function Sync-NativeCaddy([string]$DistroName, [int]$Port, [switch]$ForceRestart) {
    if (-not (Test-Path $CaddyExe)) {
        throw "Не найден бинарник Caddy: '$CaddyExe'."
    }
    $envMap = Read-EnvMap (Join-Path $Root '.env')
    $publicDomain = $envMap['PUBLIC_DOMAIN']
    if (-not $publicDomain) {
        throw "В '$Root\.env' не задан PUBLIC_DOMAIN."
    }
    $musicRootWin = Convert-WslPathToWindows $envMap['MUSIC_ROOT']
    $ip = Get-WslIp $DistroName
    if (-not $ip) {
        throw "Не удалось получить IP-адрес WSL2 '$DistroName'"
    }

    $written = Write-CaddyConfigs -PublicDomain $publicDomain -MusicRootWin $musicRootWin -WslIp $ip -Port $Port
    $procs = Get-CaddyProcesses

    if ($ForceRestart -and $procs.Count -gt 0) {
        Stop-NativeCaddy
        $procs = @()
    }

    if (-not $written.Changed -and $procs.Count -gt 0) {
        return @{ Ip = $ip; Changed = $false; Action = 'unchanged'; MusicAccel = $written.MusicAccel }
    }

    # Validate before reloading or starting
    $val = Invoke-CaddyCli @('validate', '--config', $CaddyfilePath, '--adapter', 'caddyfile')
    if ($val.ExitCode -ne 0) {
        throw "Ошибка валидации Caddyfile:`n$($val.Output)"
    }

    if ($procs.Count -gt 0) {
        $rel = Invoke-CaddyCli @('reload', '--config', $CaddyfilePath, '--adapter', 'caddyfile', '--force')
        if ($rel.ExitCode -eq 0) {
            return @{ Ip = $ip; Changed = $true; Action = 'reloaded'; MusicAccel = $written.MusicAccel }
        }
        # Reload failed (e.g. stale admin socket) -> clean restart
        Stop-NativeCaddy
    }

    Start-NativeCaddy | Out-Null
    return @{ Ip = $ip; Changed = $true; Action = 'started'; MusicAccel = $written.MusicAccel }
}

if ($Status) {
    $running = Test-WslRunning $Distro
    Write-Host "WSL2 '$Distro' запущен : $running"
    if ($running) {
        Write-Host "WSL2 IP                : $(Get-WslIp $Distro)"
    }
    $procs = Get-CaddyProcesses
    if ($procs.Count -gt 0) {
        $p = $procs[0]
        $up = (Get-Date) - $p.StartTime
        $ramMb = [math]::Round($p.WorkingSet64 / 1MB, 1)
        Write-Host ("Нативный Caddy         : running (PID {0}, RAM {1} MB, uptime {2:dd\.hh\:mm\:ss})" -f $p.Id, $ramMb, $up)
    } else {
        Write-Host "Нативный Caddy         : NOT RUNNING"
    }
    if (Test-Path $UpstreamPath) {
        $first = (Get-Content -Path $UpstreamPath -TotalCount 1 -ErrorAction SilentlyContinue)
        Write-Host "Upstream               : $first"
    }
    Write-Host "`n--- Слушающие порты 80/443 (TCP + UDP) ---"
    $tcp = Get-NetTCPConnection -LocalPort 80, 443 -State Listen -ErrorAction SilentlyContinue |
        Select-Object @{N='Proto';E={'TCP'}}, LocalAddress, LocalPort, OwningProcess, @{N='Process';E={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}}
    $udp = Get-NetUDPEndpoint -LocalPort 443 -ErrorAction SilentlyContinue |
        Select-Object @{N='Proto';E={'UDP'}}, LocalAddress, LocalPort, OwningProcess, @{N='Process';E={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}}
    @($tcp) + @($udp) | Format-Table -AutoSize
    Write-Host "--- PortProxy (должно быть пусто) ---"
    & netsh interface portproxy show v4tov4
    Write-Host "`n--- Firewall ---"
    $fw = @(Get-NetFirewallRule -DisplayName 'HomeMusic Caddy *' -ErrorAction SilentlyContinue)
    if ($fw.Count -gt 0) {
        $fw | Select-Object DisplayName, Enabled, Action | Format-Table -AutoSize
    } else {
        foreach ($name in @('HomeMusic Caddy TCP 80', 'HomeMusic Caddy TCP 443', 'HomeMusic Caddy UDP 443')) {
            $out = (& netsh advfirewall firewall show rule name="$name" 2>$null | Out-String)
            $enabled = if ($out -match 'Enabled:\s+(\S+)') { $Matches[1] } else { 'missing' }
            $action = if ($out -match 'Action:\s+(\S+)') { $Matches[1] } else { '-' }
            Write-Host ("{0,-26} Enabled={1,-6} Action={2}" -f $name, $enabled, $action)
        }
    }
    Write-Host "--- WSL Adapter LSO ---"
    Get-NetAdapterLso -Name '*WSL*' -ErrorAction SilentlyContinue |
        Select-Object Name, IPv4Enabled, IPv6Enabled | Format-Table -AutoSize
    Write-Host "--- Scheduled Tasks ---"
    Get-ScheduledTask -TaskName $TaskName, $SyncTaskName, $LegacySyncTaskName -ErrorAction SilentlyContinue |
        Select-Object TaskName, State | Format-Table -AutoSize
    exit 0
}

if (-not (Test-IsAdmin)) {
    throw "Требуются права администратора (UAC) для настройки Firewall / Scheduled Task / запуска Caddy на портах 80/443."
}

if ($Uninstall) {
    foreach ($t in @($TaskName, $SyncTaskName, $LegacySyncTaskName)) {
        if (Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $t -Confirm:$false
            Write-Host "Задача '$t' удалена."
        }
    }
    Stop-NativeCaddy
    Clear-LegacyPortProxy
    foreach ($name in @('HomeMusic Caddy TCP 80', 'HomeMusic Caddy TCP 443', 'HomeMusic Caddy UDP 443')) {
        Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
    }
    Write-Host "Нативный Caddy остановлен, portproxy и Firewall очищены."
    exit 0
}

if ($SyncOnly) {
    # Zero-wake: do not wake sleeping WSL2 during periodic sync
    if (-not (Test-WslRunning $Distro)) { exit 0 }
    $res = Sync-NativeCaddy -DistroName $Distro -Port $HubPort
    if ($res.Action -ne 'unchanged') {
        Write-Host "Нативный Caddy $($res.Action) -> $($res.Ip):$HubPort (music accel: $($res.MusicAccel))"
    }
    exit 0
}

# Main execution (both direct run and -Install)
Clear-LegacyPortProxy
Ensure-FirewallRules
Ensure-WslAndStack $Distro
Disable-WslLso
$res = Sync-NativeCaddy -DistroName $Distro -Port $HubPort -ForceRestart:$RestartCaddy
Write-Host "Нативный Caddy ($($res.Action)) -> $($res.Ip):$HubPort | Firewall TCP 80/443 + UDP 443 | music accel: $($res.MusicAccel)"

if ($Install) {
    $wscriptExe = (Get-Command wscript.exe).Source
    $hiddenLauncher = Join-Path $PSScriptRoot 'run-hidden.vbs'
    if (-not (Test-Path $hiddenLauncher)) {
        throw "Не найден скрытый лаунчер '$hiddenLauncher'"
    }

    # Remove legacy PortProxy sync task if present
    if (Get-ScheduledTask -TaskName $LegacySyncTaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $LegacySyncTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $LegacySyncTaskName -Confirm:$false
    }

    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew

    # 1) At logon: wake WSL2 Ubuntu + keep anchor + disable WSL LSO + start native Windows Caddy
    $bootAction = New-ScheduledTaskAction -Execute $wscriptExe -WorkingDirectory $Root `
        -Argument "//B //NoLogo `"$hiddenLauncher`" `"$PSCommandPath`" -Distro $Distro"
    $bootTrigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    Register-ScheduledTask -TaskName $TaskName -Action $bootAction -Trigger $bootTrigger -Principal $principal -Settings $settings `
        -Description "Автозапуск WSL2 Ubuntu (Docker Engine) и нативного Windows Caddy (HTTP/2 + HTTP/3 QUIC) для HomeMusic" -Force | Out-Null

    # 2) Every 2 minutes (zero-wake): reload native Caddy if WSL2 restarted and changed IP, or restart if exited
    $syncAction = New-ScheduledTaskAction -Execute $wscriptExe -WorkingDirectory $Root `
        -Argument "//B //NoLogo `"$hiddenLauncher`" `"$PSCommandPath`" -SyncOnly -Distro $Distro"
    $syncTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
        -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
    $syncSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $SyncTaskName -Action $syncAction -Trigger $syncTrigger -Principal $principal -Settings $syncSettings `
        -Description "Синхронизация upstream.caddy при смене IP WSL2 Ubuntu (zero-wake, без вспышек консоли)" -Force | Out-Null

    Write-Host "Установлены задачи: '$TaskName' (при входе) и '$SyncTaskName' (каждые 2 мин, zero-wake, скрытый запуск)."
}
