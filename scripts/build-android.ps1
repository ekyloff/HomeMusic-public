# Build a signed release HomeMusic.apk inside Docker (no Android Studio / JDK needed on Windows)
# and publish it into the running `homemusic_hub` container (`/data/android/`).
param(
    [string]$ServerUrl = "https://music.pleasedonthackme.ru",
    [int]$VersionCode = 0,
    [string]$VersionName = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$OutDir = Join-Path $RepoRoot "data\android"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$script:UseWslDocker = $false
& wsl.exe -d Ubuntu -- docker info *> $null
if ($LASTEXITCODE -eq 0) {
    $script:UseWslDocker = $true
}

function Convert-HostPath([string]$WinPath) {
    if (-not $script:UseWslDocker) { return $WinPath }
    return (& wsl.exe -d Ubuntu -- wslpath -a $WinPath).Trim()
}

function Invoke-Docker([string[]]$DockerArgs) {
    if ($script:UseWslDocker) {
        & wsl.exe -d Ubuntu -- docker @DockerArgs
    } else {
        & docker @DockerArgs
    }
}

$RepoMount = Convert-HostPath $RepoRoot
$OutMount = Convert-HostPath $OutDir
$AndroidDirMount = Convert-HostPath (Join-Path $RepoRoot "android")
$DockerfileMount = Convert-HostPath (Join-Path $RepoRoot "android\Dockerfile.build")

if (-not $VersionName) {
    $VersionName = (Get-Content (Join-Path $RepoRoot "VERSION") -Raw).Trim()
}

# Derive monotonic versionCode from YYYY.MM.N if not passed explicitly (e.g. 2026.12.37 -> 20261237).
if ($VersionCode -le 0) {
    if ($VersionName -match '^(\d{4})\.(\d{1,2})\.(\d{1,2})$') {
        $VersionCode = [int]$Matches[1] * 10000 + [int]$Matches[2] * 100 + [int]$Matches[3]
    } else {
        $VersionCode = 1
    }
}

Write-Host "==> Building Android builder image (cached after first run)..."
Invoke-Docker @("build", "-t", "homemusic-android-builder:local", "-f", $DockerfileMount, $AndroidDirMount)
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$KeystoreHost = Join-Path $OutDir "release.jks"
$CredsHost = Join-Path $OutDir "keystore.env"
$ShaHost = Join-Path $OutDir "sha256.txt"

if (-not (Test-Path $KeystoreHost)) {
    Write-Host "==> Generating persistent release signing keystore at data\android\release.jks..."
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $pass = [Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', ''
    $alias = "homemusic"
    @(
        "ANDROID_KEYSTORE_PASS=$pass"
        "ANDROID_KEY_ALIAS=$alias"
        "ANDROID_KEY_PASS=$pass"
    ) | Set-Content -Encoding ascii $CredsHost

    Invoke-Docker @(
        "run", "--rm",
        "-v", "${OutMount}:/out",
        "homemusic-android-builder:local",
        "keytool", "-genkeypair", "-v",
        "-keystore", "/out/release.jks",
        "-storepass", $pass,
        "-keypass", $pass,
        "-alias", $alias,
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
        "-dname", "CN=HomeMusic, O=HomeMusic, L=Moscow, C=RU"
    )
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$creds = @{}
foreach ($line in Get-Content $CredsHost) {
    if ($line -match '^([^=]+)=(.*)$') { $creds[$Matches[1].Trim()] = $Matches[2].Trim() }
}

Write-Host "==> Extracting certificate SHA-256 fingerprint..."
$certOut = Invoke-Docker @(
    "run", "--rm",
    "-v", "${OutMount}:/out:ro",
    "homemusic-android-builder:local",
    "keytool", "-list", "-v", "-keystore", "/out/release.jks", "-alias", $creds["ANDROID_KEY_ALIAS"], "-storepass", $creds["ANDROID_KEYSTORE_PASS"]
)
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$shaLine = ($certOut | Select-String -Pattern 'SHA256:\s*([0-9A-Fa-f:]+)').Matches.Groups[1].Value.ToUpper()
if (-not $shaLine) { throw "Could not extract SHA-256 fingerprint from release.jks" }
$shaLine | Set-Content -Encoding ascii -NoNewline $ShaHost
Write-Host "    Cert SHA-256: $shaLine"

Write-Host "==> Compiling signed release APK (v$VersionName, code $VersionCode, server $ServerUrl)..."
Invoke-Docker @(
    "run", "--rm",
    "-v", "${RepoMount}:/workspace",
    "-v", "${OutMount}:/signing:ro",
    "-v", "homemusic-gradle-cache:/root/.gradle",
    "-e", "ANDROID_KEYSTORE_PATH=/signing/release.jks",
    "-e", "ANDROID_KEYSTORE_PASS=$($creds['ANDROID_KEYSTORE_PASS'])",
    "-e", "ANDROID_KEY_ALIAS=$($creds['ANDROID_KEY_ALIAS'])",
    "-e", "ANDROID_KEY_PASS=$($creds['ANDROID_KEY_PASS'])",
    "-e", "HM_SERVER_URL=$ServerUrl",
    "-e", "HM_VERSION_NAME=$VersionName",
    "-e", "HM_VERSION_CODE=$VersionCode",
    "homemusic-android-builder:local",
    "gradle", "--no-daemon", "assembleRelease"
)
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$BuiltApk = Join-Path $RepoRoot "android\app\build\outputs\apk\release\app-release.apk"
if (-not (Test-Path $BuiltApk)) { throw "Expected APK not found at $BuiltApk" }

$TargetApk = Join-Path $OutDir "HomeMusic.apk"
Copy-Item -Force $BuiltApk $TargetApk
$ApkSha = (Get-FileHash -Algorithm SHA256 $TargetApk).Hash.ToLower()
$Meta = @{
    version_name = $VersionName
    version_code = $VersionCode
    sha256       = $ApkSha
    cert_sha256  = $shaLine
    server_url   = $ServerUrl
    built_at     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $OutDir "meta.json"), $Meta, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "==> Built $TargetApk ($([math]::Round((Get-Item $TargetApk).Length / 1MB, 2)) MB)"

$hubRunning = (Invoke-Docker @("ps", "--filter", "name=^homemusic_hub$", "--format", "{{.Names}}"))
if ($hubRunning -eq "homemusic_hub") {
    Write-Host "==> Publishing HomeMusic.apk, meta.json, sha256.txt into homemusic_hub:/data/android/..."
    Invoke-Docker @("exec", "homemusic_hub", "mkdir", "-p", "/data/android")
    Invoke-Docker @("cp", (Convert-HostPath $TargetApk), "homemusic_hub:/data/android/HomeMusic.apk")
    Invoke-Docker @("cp", (Convert-HostPath (Join-Path $OutDir "meta.json")), "homemusic_hub:/data/android/meta.json")
    Invoke-Docker @("cp", (Convert-HostPath $ShaHost), "homemusic_hub:/data/android/sha256.txt")
    Write-Host "==> Live at $ServerUrl/api/android/apk"
}
