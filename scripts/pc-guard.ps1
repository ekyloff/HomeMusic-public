<#
.SYNOPSIS
  Лёгкий фоновый сервис Windows для HomeMusic:
  1) Как только ПК выходит из простоя (активность пользователя или запуск игры), ставит на паузу
     «Наведение порядка» и фоновые GPU-задачи, сразу выгружает Gemma 4 (Ollama) и модели embedder
     (BS-RoFormer, faster-whisper, MMS_FA, MuQ) из VRAM/RAM и сжимает page cache WSL2 (vmmem).
  2) Пока пользователь за ПК, опрашивает только `GetLastInputInfo` и активное окно раз в `poll_seconds`
     (без перебора всех процессов — нагрузка на CPU < 0.01%).
  3) Когда ввода нет >= `idle_minutes` (по умолчанию 5 мин) и нет запущенных игр, возвращает всё к работе.

.EXAMPLE
  powershell -File .\scripts\pc-guard.ps1 -Install    # Установить в автозапуск Windows и сразу запустить
  powershell -File .\scripts\pc-guard.ps1 -Status     # Показать текущее состояние ПК, игр, Хаба и VRAM Ollama
  powershell -File .\scripts\pc-guard.ps1 -Uninstall  # Убрать из автозапуска и снять паузу с Хаба
#>
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$Once,
    [int]$IdleMinutes = -1,
    [int]$PollSeconds = -1,
    [int]$HeartbeatSeconds = -1,
    [int]$TtlSeconds = -1,
    [string]$HubUrl = 'http://127.0.0.1:4381'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$EnvPath = Join-Path $Root '.env'
$ConfigPath = Join-Path $PSScriptRoot 'pc-guard.config.json'
$LogPath = Join-Path $Root 'pc-guard.log'
$LockPath = Join-Path $Root '.git\homemusic-pc-guard.lock'
$TaskName = 'HomeMusic PC Guard'

function Write-Log([string]$Text) {
    $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $Text
    if ((Test-Path $LogPath) -and (Get-Item $LogPath).Length -gt 1MB) {
        Move-Item $LogPath "$LogPath.1" -Force
    }
    Add-Content -Path $LogPath -Value $line -Encoding UTF8
    if (-not $SilentConsole) { Write-Host $line }
}

$SilentConsole = -not ($Install -or $Uninstall -or $Status -or $Once)

function Read-EnvMap {
    $map = @{}
    if (-not (Test-Path $EnvPath)) { return $map }
    foreach ($raw in Get-Content $EnvPath -Encoding UTF8) {
        $line = $raw.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -gt 0) {
            $k = $line.Substring(0, $idx).Trim()
            $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
            $map[$k] = $v
        }
    }
    return $map
}

function Ensure-HostGuardToken {
    $map = Read-EnvMap
    if ($map['HOST_GUARD_TOKEN']) {
        return @{ Token = $map['HOST_GUARD_TOKEN']; Created = $false; Model = $map['LLM_MODEL'] }
    }
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    if (Test-Path $EnvPath) {
        Add-Content -Path $EnvPath -Value "`nHOST_GUARD_TOKEN=$token" -Encoding UTF8
    } else {
        Set-Content -Path $EnvPath -Value "HOST_GUARD_TOKEN=$token`n" -Encoding UTF8
    }
    return @{ Token = $token; Created = $true; Model = $map['LLM_MODEL'] }
}

function Load-Config {
    $cfg = @{
        idle_minutes         = 5
        poll_seconds         = 15
        heartbeat_seconds    = 45
        ttl_seconds          = 120
        unload_on_active     = $true
        reclaim_on_active               = $true
        reclaim_on_gaming               = $true
        reclaim_bytes                   = '3G'
        restart_ollama_on_cpu           = $true
        ollama_cpu_check_seconds        = 60
        ollama_restart_cooldown_seconds = 180
        extra_game_processes            = @()
        ignore_processes                = @()
    }
    if (Test-Path $ConfigPath) {
        $raw = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($k in @('idle_minutes', 'poll_seconds', 'heartbeat_seconds', 'ttl_seconds', 'ollama_cpu_check_seconds', 'ollama_restart_cooldown_seconds')) {
            if ($null -ne $raw.$k) { $cfg[$k] = [int]$raw.$k }
        }
        foreach ($k in @('unload_on_active', 'reclaim_on_active', 'reclaim_on_gaming', 'restart_ollama_on_cpu')) {
            if ($null -ne $raw.$k) { $cfg[$k] = [bool]$raw.$k }
        }
        if ($raw.reclaim_bytes) { $cfg['reclaim_bytes'] = [string]$raw.reclaim_bytes }
        if ($raw.extra_game_processes) { $cfg['extra_game_processes'] = @($raw.extra_game_processes) }
        if ($raw.ignore_processes) { $cfg['ignore_processes'] = @($raw.ignore_processes) }
    }
    if ($IdleMinutes -gt 0) { $cfg['idle_minutes'] = $IdleMinutes }
    if ($PollSeconds -gt 0) { $cfg['poll_seconds'] = $PollSeconds }
    if ($HeartbeatSeconds -gt 0) { $cfg['heartbeat_seconds'] = $HeartbeatSeconds }
    if ($TtlSeconds -gt 0) { $cfg['ttl_seconds'] = $TtlSeconds }
    return $cfg
}

$IgnoreSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($name in @(
    'wallpaper32', 'wallpaper64', 'webwallpaper32', 'ui32',
    'steam', 'steamwebhelper', 'gameoverlayui', 'steamservice',
    'epicgameslauncher', 'epicwebhelper', 'galaxyclient', 'galaxyclient helper',
    'upc', 'ubisoftconnect', 'eadesktop', 'eabackgroundservice', 'battle.net',
    'riotclientservices', 'riotclientux', 'riotclientuxrender',
    'soundpad', 'sharex', 'obs64', 'obs32', 'losslessscaling', 'crosshairx',
    'vtubestudio', 'crashreportclient', 'crashhandler', 'crashhandler64', 'crashpad_handler',
    'unins000', 'vc_redist', 'dxsetup', 'easyanticheat_setup', 'easyanticheat', 'easyanticheat_eos',
    'beservice', 'beac_wt_mlauncher', 'aces_be', 'gaijin_downloader', 'gjagent', 'modmenu',
    'chrome', 'msedge', 'firefox', 'opera', 'brave', 'browser', 'yandex', 'vivaldi',
    'vlc', 'mpv', 'mpc-hc64', 'mpc-be64', 'potplayermini64',
    'explorer', 'lockapp', 'shellexperiencehost', 'searchhost', 'applicationframehost', 'dwm'
)) { [void]$IgnoreSet.Add($name) }

$KnownGameNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($name in @(
    'cs2', 'dota2', 'valorant', 'valorant-win64-shipping', 'fortniteclient-win64-shipping',
    'r5apex', 'r5apex_dx12', 'escapefromtarkov', 'escapefromtarkov_be',
    'tslgame', 'gta5', 'gtav', 'rdr2', 'eldenring', 'cyberpunk2077',
    'helldivers2', 'rustclient', 'overwatch', 'league of legends', 'deadlock',
    'witcher3', 'bg3', 'bg3_dx11', 'starfield', 'stalker2-win64-shipping',
    'palworld-win64-shipping', 'poe2', 'pathofexile_x64', 'pathofexile2_x64',
    'minecraft.windows', 'robloxplayerbeta', 'genshinimpact', 'zenlesszonezero', 'client-win64-shipping',
    'aces', 'aces-min-cpu', 'warthunder',
    'tanki', 'worldoftanks', 'deltaforceclient-win64-shipping', 'gta5_enhanced'
)) { [void]$KnownGameNames.Add($name) }

$GamePathRegex = '\\(steamapps\\common|SteamLibrary|War Thunder|Gaijin|Lesta|Delta Force|Epic Games|GOG Galaxy\\Games|GOG Games|Riot Games|Ubisoft\\Ubisoft Game Launcher\\games|EA Games|Origin Games|XboxGames|HoYoPlay\\games|Games)\\'
$GameHelperNameRegex = '(?i)(crashpad|crashhandler|crashreport|anticheat|battleye|_be$|launcher|updater|installer|setup|bootstrapper|modmenu|overlay|helper|webhelper|cefsubprocess|downloader)'

function Ensure-Win32Helper {
    if ('HmHostInput' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class HmHostInput {
    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int pquns);

    public static double GetIdleSeconds() {
        LASTINPUTINFO lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref lii)) return 0.0;
        uint now = unchecked((uint)Environment.TickCount);
        return unchecked(now - lii.dwTime) / 1000.0;
    }

    public static int GetNotificationState() {
        int state = 0;
        if (SHQueryUserNotificationState(out state) == 0) return state;
        return 0;
    }

    public static string GetForegroundProcessName() {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return "";
        uint pid = 0;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0) return "";
        try {
            using (Process p = Process.GetProcessById((int)pid)) {
                return p.ProcessName ?? "";
            }
        } catch {
            return "";
        }
    }
}
'@
}

function Get-GameProcessPath([string]$Name) {
    try {
        foreach ($p in [System.Diagnostics.Process]::GetProcessesByName($Name)) {
            try { return $p.MainModule.FileName } catch { return $null } finally { $p.Dispose() }
        }
    } catch {
        return $null
    }
    return $null
}

function Test-GameByPath([string]$Name, $ExtraSet) {
    if ($ExtraSet.Contains($Name) -or $KnownGameNames.Contains($Name)) { return $true }
    if ($Name -match $GameHelperNameRegex) { return $false }
    $path = Get-GameProcessPath $Name
    return [bool]($path -and ($path -match $GamePathRegex))
}

function Find-RunningGameProcess($ExtraSet, $LocalIgnore) {
    # Scan only windowed / >150 MB processes BEFORE touching MainModule.FileName to avoid Win32 overhead on 200+ services.
    foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
        try {
            $pname = $p.ProcessName
            if (-not $pname -or $LocalIgnore.Contains($pname)) { continue }
            $isExtra = $ExtraSet.Contains($pname)
            if ($isExtra) {
                return $pname
            }
            if ($pname -match $GameHelperNameRegex) { continue }
            $hwnd = [IntPtr]::Zero
            try { $hwnd = $p.MainWindowHandle } catch { $hwnd = [IntPtr]::Zero }
            if ($hwnd -eq [IntPtr]::Zero) { continue }
            $ws = 0L
            try { $ws = $p.WorkingSet64 } catch { $ws = 0L }
            if ($ws -lt 150MB) { continue }
            if ($KnownGameNames.Contains($pname)) {
                return $pname
            }
            $path = $null
            try { $path = $p.MainModule.FileName } catch { $path = $null }
            if ($path -and ($path -match $GamePathRegex)) {
                return $pname
            }
        } catch {
            # Protected/anticheat process: skip cleanly
        } finally {
            $p.Dispose()
        }
    }
    return $null
}

$script:LastProcScanAt = [DateTime]::MinValue
$script:CachedIdleGame = $null

function Detect-HostState([hashtable]$Cfg, $ExtraSet, $LocalIgnore, [bool]$ForceScan = $false) {
    Ensure-Win32Helper

    # 1) Fast path (<0.2 ms): foreground fullscreen or known game window
    $quns = [HmHostInput]::GetNotificationState()
    $fg = [HmHostInput]::GetForegroundProcessName()
    if ($fg -and -not $LocalIgnore.Contains($fg)) {
        if ($quns -eq 3) {
            return @{ State = 'gaming'; Reason = "game: $fg (fullscreen)"; IdleSeconds = 0.0 }
        }
        if ($ExtraSet.Contains($fg) -or $KnownGameNames.Contains($fg)) {
            return @{ State = 'gaming'; Reason = "game: $fg (windowed)"; IdleSeconds = 0.0 }
        }
        if ($quns -eq 2 -and (Test-GameByPath $fg $ExtraSet)) {
            return @{ State = 'gaming'; Reason = "game: $fg (fullscreen window)"; IdleSeconds = 0.0 }
        }
    }

    # 2) Fast path (<0.1 ms): recent keyboard/mouse input -> PC is active; skip expensive full process scan
    $idleSec = [HmHostInput]::GetIdleSeconds()
    $limitSec = [double]$Cfg['idle_minutes'] * 60.0
    if ($idleSec -lt $limitSec) {
        $script:CachedIdleGame = $null
        if ($ForceScan) {
            # For -Status / -Once, still check if a background game is running so output is accurate
            $bgGame = Find-RunningGameProcess $ExtraSet $LocalIgnore
            if ($bgGame) {
                return @{ State = 'gaming'; Reason = "game: $bgGame"; IdleSeconds = $idleSec }
            }
        }
        return @{ State = 'active'; Reason = ("pc active ({0:N0}s ago)" -f $idleSec); IdleSeconds = $idleSec }
    }

    # 3) PC appears idle (>= idle_minutes): verify no windowed game is open (throttled to once per 60 s)
    $now = Get-Date
    if ($ForceScan -or (($now - $script:LastProcScanAt).TotalSeconds -ge 60)) {
        $script:CachedIdleGame = Find-RunningGameProcess $ExtraSet $LocalIgnore
        $script:LastProcScanAt = $now
    }
    if ($script:CachedIdleGame) {
        return @{ State = 'gaming'; Reason = "game: $($script:CachedIdleGame)"; IdleSeconds = $idleSec }
    }
    return @{ State = 'idle'; Reason = ("pc idle ({0:N0}s)" -f $idleSec); IdleSeconds = $idleSec }
}

function Resolve-WslDistro {
    try {
        $prevUtf8 = $env:WSL_UTF8
        $env:WSL_UTF8 = '1'
        try {
            $running = @(& wsl.exe --list --running --quiet 2>$null | ForEach-Object { ($_ -replace '\0', '').Trim() } | Where-Object { $_ })
        } finally {
            $env:WSL_UTF8 = $prevUtf8
        }
        if ($running -contains 'Ubuntu') { return 'Ubuntu' }
        if ($running -contains 'docker-desktop') { return 'docker-desktop' }
    } catch { }
    return 'Ubuntu'
}

function Stop-OllamaLocal([string]$ModelName) {
    $model = if ($ModelName) { $ModelName } else { 'gemma4-12b-uncensored:latest' }
    $distro = Resolve-WslDistro
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    if ($distro -eq 'Ubuntu') {
        $psi.FileName = 'wsl.exe'
        $psi.Arguments = "-d Ubuntu -- docker exec homemusic_ollama ollama stop $model"
    } else {
        $psi.FileName = 'docker'
        $psi.Arguments = "exec homemusic_ollama ollama stop $model"
    }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    try {
        $p = [System.Diagnostics.Process]::Start($psi)
        if ($null -ne $p) {
            if (-not $p.WaitForExit(8000)) {
                try { $p.Kill($true) } catch { try { $p.Kill() } catch { } }
                Write-Log "warn: fallback docker exec ollama stop timed out (8s)"
            }
            $p.Dispose()
        }
    } catch {
        # Best effort fallback
    }
}

$script:LastOllamaRestartAt = [DateTime]::MinValue

function Restart-OllamaLocal([string]$Reason, [int]$CooldownSeconds = 180) {
    $now = Get-Date
    if ((($now - $script:LastOllamaRestartAt).TotalSeconds) -lt $CooldownSeconds) {
        return $false
    }
    $script:LastOllamaRestartAt = $now
    $distro = Resolve-WslDistro
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    if ($distro -eq 'Ubuntu') {
        $psi.FileName = 'wsl.exe'
        $psi.Arguments = '-d Ubuntu -- docker restart homemusic_ollama'
    } else {
        $psi.FileName = 'docker'
        $psi.Arguments = 'restart homemusic_ollama'
    }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    try {
        $p = [System.Diagnostics.Process]::Start($psi)
        if ($null -ne $p) {
            if (-not $p.WaitForExit(25000)) {
                try { $p.Kill($true) } catch { try { $p.Kill() } catch { } }
                Write-Log ("warn: ollama CPU fallback ({0}) -> docker restart timed out (25s)" -f $Reason)
                $p.Dispose()
                return $false
            }
            $code = $p.ExitCode
            $p.Dispose()
            if ($code -eq 0) {
                Write-Log ("ollama CPU fallback ({0}) -> restarted homemusic_ollama to restore CUDA" -f $Reason)
                return $true
            }
            Write-Log ("warn: ollama CPU fallback ({0}) -> docker restart exited {1}" -f $Reason, $code)
        }
    } catch {
        Write-Log ("warn: ollama CPU fallback ({0}) -> docker restart failed: {1}" -f $Reason, $_.Exception.Message)
    }
    return $false
}

function Check-OllamaCpuFallback($Resp, [hashtable]$Cfg) {
    if (-not $Cfg['restart_ollama_on_cpu'] -or $null -eq $Resp) { return $false }
    $cpuModels = @($Resp.ollama_cpu_models | Where-Object { $_ })
    if ($cpuModels.Count -eq 0) { return $false }
    return Restart-OllamaLocal ($cpuModels -join ', ') $Cfg['ollama_restart_cooldown_seconds']
}

$script:ReclaimProc = $null
$script:ReclaimStartedAt = [DateTime]::MinValue
$script:ReclaimTimeoutS = 90

function Start-WslReclaim([string]$Amount) {
    if ($null -ne $script:ReclaimProc) {
        $script:ReclaimProc.Refresh()
        if (-not $script:ReclaimProc.HasExited) {
            $age = ((Get-Date) - $script:ReclaimStartedAt).TotalSeconds
            if ($age -lt $script:ReclaimTimeoutS) {
                Write-Log ("wsl reclaim still running ({0:N0}s) — not starting another" -f $age)
                return $false
            }
            try { $script:ReclaimProc.Kill($true) } catch { try { $script:ReclaimProc.Kill() } catch { } }
            Write-Log ("wsl reclaim hung for {0:N0}s — client stopped" -f $age)
        }
        $script:ReclaimProc.Dispose()
        $script:ReclaimProc = $null
    }
    $distro = Resolve-WslDistro
    $cmd = "sync 2>/dev/null || true; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true; echo $Amount swappiness=0 > /sys/fs/cgroup/memory.reclaim 2>/dev/null || true"
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'wsl.exe'
    $psi.Arguments = '-d {0} -u root -- sh -c "{1}"' -f $distro, $cmd
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    try {
        $script:ReclaimProc = [System.Diagnostics.Process]::Start($psi)
        $script:ReclaimStartedAt = Get-Date
        Write-Log ("wsl reclaim started ({0}, {1}, pid {2})" -f $distro, $Amount, $script:ReclaimProc.Id)
        return $true
    } catch {
        $script:ReclaimProc = $null
        Write-Log ("wsl reclaim skipped: {0}" -f $_.Exception.Message)
        return $false
    }
}

function Send-HostState([string]$Token, [hashtable]$Detected, [bool]$UnloadAi, [int]$TtlSeconds, [string]$ModelName) {
    $payload = @{
        state     = $Detected.State
        unload_ai = $UnloadAi
        reason    = $Detected.Reason
        ttl_s     = $TtlSeconds
    } | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $headers = @{ Authorization = "Bearer $Token" }
    try {
        return Invoke-RestMethod -Uri "$HubUrl/api/system/host-state" -Method Post -Headers $headers -Body $bytes -ContentType 'application/json; charset=utf-8' -TimeoutSec 10
    } catch {
        if ($UnloadAi) {
            Stop-OllamaLocal $ModelName
        }
        throw
    }
}

function Get-PsScriptExe {
    $cmd = (Get-Command powershell.exe -ErrorAction SilentlyContinue)
    if ($cmd) { return $cmd.Source }
    return (Get-Process -Id $PID).Path
}

function Stop-RunningWatchers {
    try {
        $self = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction SilentlyContinue
        $parentId = if ($self) { [int]$self.ParentProcessId } else { -1 }
        $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object {
                $_.ProcessId -ne $PID -and
                $_.ProcessId -ne $parentId -and
                $_.CommandLine -like '*pc-guard.ps1*' -and
                $_.CommandLine -notmatch '-(Install|Uninstall|Status|Once)\b'
            }
        foreach ($proc in $procs) {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } catch {
        # Best effort
    }
}

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Задача '$TaskName' удалена."
    } else {
        Write-Host "Задача '$TaskName' не была установлена."
    }
    Stop-RunningWatchers
    $envMap = Read-EnvMap
    if ($envMap['HOST_GUARD_TOKEN']) {
        try {
            $null = Send-HostState -Token $envMap['HOST_GUARD_TOKEN'] -Detected @{ State = 'idle'; Reason = 'uninstalled' } -UnloadAi:$false -TtlSeconds 10 -ModelName $envMap['LLM_MODEL']
            Write-Host 'Пауза с Хаба снята (idle).'
        } catch {
            Write-Host "Не удалось уведомить Хаб: $($_.Exception.Message)"
        }
    }
    exit 0
}

if ($Install) {
    $tokInfo = Ensure-HostGuardToken
    if ($tokInfo.Created) {
        Write-Host 'Добавлен HOST_GUARD_TOKEN в .env — перезапускаю hub и hub-worker...'
        Push-Location $Root
        try {
            if ((Resolve-WslDistro) -eq 'Ubuntu') {
                $wslRoot = (& wsl.exe -d Ubuntu -- wslpath -a $Root).Trim()
                & wsl.exe -d Ubuntu -- bash -lc "cd '$wslRoot' && docker compose up -d hub hub-worker" | Out-Null
            } else {
                & docker compose up -d hub hub-worker | Out-Null
            }
        } finally {
            Pop-Location
        }
    }
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
    Stop-RunningWatchers
    Start-Sleep -Milliseconds 300
    $exe = Get-PsScriptExe
    $arg = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`""
    $action = New-ScheduledTaskAction -Execute $exe -Argument $arg -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -Description 'Выгружает Gemma 4 и embedder при активности/играх и запускает фоновый ИИ HomeMusic только в простое ПК' -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Готово: задача '$TaskName' установлена и запущена."
    exit 0
}

$Cfg = Load-Config
$ExtraSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($n in $Cfg['extra_game_processes']) { if ($n) { [void]$ExtraSet.Add(([string]$n) -replace '\.exe$', '') } }
$LocalIgnore = [System.Collections.Generic.HashSet[string]]::new($IgnoreSet, [System.StringComparer]::OrdinalIgnoreCase)
foreach ($n in $Cfg['ignore_processes']) { if ($n) { [void]$LocalIgnore.Add(([string]$n) -replace '\.exe$', '') } }

$EnvMap = Read-EnvMap
$Token = $EnvMap['HOST_GUARD_TOKEN']
$ModelName = $EnvMap['LLM_MODEL']

if ($Status) {
    $det = Detect-HostState $Cfg $ExtraSet $LocalIgnore $true
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $taskState = if ($task) { $task.State } else { 'не установлена' }
    Write-Host ("Автозапуск     : {0} ({1})" -f $TaskName, $taskState)
    Write-Host ("Конфиг         : idle={0}м, poll={1}с, heartbeat={2}с, ttl={3}с, unload_on_active={4}, restart_ollama_on_cpu={5}" -f $Cfg['idle_minutes'], $Cfg['poll_seconds'], $Cfg['heartbeat_seconds'], $Cfg['ttl_seconds'], $Cfg['unload_on_active'], $Cfg['restart_ollama_on_cpu'])
    Write-Host ("Локальный ПК   : state={0}, reason={1}, idle={2:N0}с" -f $det.State, $det.Reason, $det.IdleSeconds)
    if (-not $Token) {
        Write-Host 'HOST_GUARD_TOKEN не найден в .env (выполните -Install).'
        exit 0
    }
    try {
        $resp = Invoke-RestMethod -Uri "$HubUrl/api/system/host-state" -Method Get -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 5
        $loaded = if ($resp.ollama_loaded -and $resp.ollama_loaded.Count) { $resp.ollama_loaded -join ', ' } else { 'пусто (VRAM свободна)' }
        $cpuFallback = @($resp.ollama_cpu_models | Where-Object { $_ })
        if ($cpuFallback.Count -gt 0) { $loaded = "{0} [CPU FALLBACK: {1}]" -f $loaded, ($cpuFallback -join ', ') }
        Write-Host ("Хаб host-guard : state={0}, paused={1}, осталось={2}с, reason={3}" -f $resp.state, $resp.paused, $resp.remaining_s, $resp.reason)
        Write-Host ("Ollama VRAM    : {0}" -f $loaded)
    } catch {
        Write-Host ("Хаб недоступен : {0}" -f $_.Exception.Message)
    }
    exit 0
}

if (-not $Token) {
    throw "HOST_GUARD_TOKEN не задан в $EnvPath. Запустите: powershell -File `"$PSCommandPath`" -Install"
}

if ($Once) {
    $det = Detect-HostState $Cfg $ExtraSet $LocalIgnore $true
    $unload = ($det.State -eq 'gaming') -or ($Cfg['unload_on_active'] -and $det.State -eq 'active')
    $resp = Send-HostState -Token $Token -Detected $det -UnloadAi:$unload -TtlSeconds $Cfg['ttl_seconds'] -ModelName $ModelName
    $null = Check-OllamaCpuFallback $resp $Cfg
    $wantReclaim = ($Cfg['reclaim_on_gaming'] -and $det.State -eq 'gaming') -or ($Cfg['reclaim_on_active'] -and $det.State -eq 'active')
    if ($wantReclaim) { $null = Start-WslReclaim $Cfg['reclaim_bytes'] }
    Write-Log ("once: state={0} reason='{1}' paused={2} unloaded=[{3}]" -f $det.State, $det.Reason, $resp.paused, ($resp.unloaded -join ', '))
    exit 0
}

# Persistent background watcher loop (single-instance lock)
$lock = $null
try {
    $lockDir = Split-Path -Parent $LockPath
    if (-not (Test-Path $lockDir)) { New-Item -ItemType Directory -Path $lockDir -Force | Out-Null }
    $lock = [IO.File]::Open($LockPath, 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
    exit 0
}

try {
    Write-Log ("pc-guard started (idle={0}m, poll={1}s, hb={2}s, ttl={3}s, unload_on_active={4})" -f $Cfg['idle_minutes'], $Cfg['poll_seconds'], $Cfg['heartbeat_seconds'], $Cfg['ttl_seconds'], $Cfg['unload_on_active'])
    $lastState = ''
    $lastReason = ''
    $lastSentAt = [DateTime]::MinValue
    $lastOllamaCheckAt = [DateTime]::MinValue
    $reclaimAgainAt = $null

    while ($true) {
        try {
            $det = Detect-HostState $Cfg $ExtraSet $LocalIgnore $false
            $now = Get-Date
            $changed = ($det.State -ne $lastState) -or ($det.State -eq 'gaming' -and $det.Reason -ne $lastReason)
            $needHeartbeat = ($det.State -ne 'idle') -and (($now - $lastSentAt).TotalSeconds -ge $Cfg['heartbeat_seconds'])
            $backToIdle = ($det.State -eq 'idle') -and ($lastState -ne 'idle')

            if ($changed -or $needHeartbeat -or $backToIdle) {
                $wantsUnload = ($det.State -eq 'gaming') -or ($Cfg['unload_on_active'] -and $det.State -eq 'active')
                $unloadAi = $wantsUnload -and ($changed -or $lastState -ne $det.State)
                $resp = Send-HostState -Token $Token -Detected $det -UnloadAi:$unloadAi -TtlSeconds $Cfg['ttl_seconds'] -ModelName $ModelName
                $lastSentAt = $now
                $lastOllamaCheckAt = $now
                $restartedOllama = Check-OllamaCpuFallback $resp $Cfg
                $unloadedAny = ($null -ne $resp.unloaded) -and ($resp.unloaded.Count -gt 0)
                if ($changed -or $unloadedAny) {
                    $unloadedText = if ($unloadedAny) { " unloaded=$($resp.unloaded -join ',')" } else { '' }
                    $fromState = if ($lastState) { $lastState } else { 'init' }
                    Write-Log ("state: {0} -> {1} ({2}){3}" -f $fromState, $det.State, $det.Reason, $unloadedText)
                }
                $enteredBusyFromIdle = ($lastState -eq 'idle' -or $lastState -eq '') -and ($det.State -ne 'idle')
                $doReclaim = (
                    ($enteredBusyFromIdle -and (
                        ($Cfg['reclaim_on_gaming'] -and $det.State -eq 'gaming') -or
                        ($Cfg['reclaim_on_active'] -and $det.State -eq 'active')
                    )) -or
                    (($unloadedAny -or ($restartedOllama -and $det.State -ne 'idle')) -and ($Cfg['reclaim_on_gaming'] -or $Cfg['reclaim_on_active']))
                )
                if ($doReclaim) {
                    # Immediate reclaim + follow-up at +65 s after any in-flight Whisper large-v3 track finishes unloading
                    $null = Start-WslReclaim $Cfg['reclaim_bytes']
                    $reclaimAgainAt = (Get-Date).AddSeconds(65)
                }
                $lastState = $det.State
                $lastReason = $det.Reason
            } elseif ($det.State -eq 'idle' -and $Cfg['restart_ollama_on_cpu'] -and (($now - $lastOllamaCheckAt).TotalSeconds -ge $Cfg['ollama_cpu_check_seconds'])) {
                $lastOllamaCheckAt = $now
                try {
                    $checkResp = Invoke-RestMethod -Uri "$HubUrl/api/system/host-state" -Method Get -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 5
                    $null = Check-OllamaCpuFallback $checkResp $Cfg
                } catch {
                    # Transient hub error during idle; retry on next check interval
                }
            }

            if ($null -ne $reclaimAgainAt) {
                if ($det.State -eq 'idle') {
                    $reclaimAgainAt = $null
                } elseif ((Get-Date) -ge $reclaimAgainAt) {
                    $null = Start-WslReclaim $Cfg['reclaim_bytes']
                    $reclaimAgainAt = $null
                }
            }
        } catch {
            Write-Log ("warn: {0}" -f $_.Exception.Message)
            $lastSentAt = Get-Date
        }
        Start-Sleep -Seconds $Cfg['poll_seconds']
    }
} finally {
    if ($lock) { $lock.Dispose() }
}
