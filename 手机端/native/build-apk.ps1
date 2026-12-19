$ErrorActionPreference = "Stop"

# 优日 APK 构建脚本：自动寻找可用的 JDK / Android SDK / Gradle 缓存。
# 支持两种目录布局：
#   <root>\jdk-21 + <root>\android-sdk      （项目内 Env，或同级「同学录/Env」）
#   <root>\java\jdk21 + <root>\android\sdk  （旧 E:\Env 布局）
#   <root>\Languages\Java\jdk-21 + <root>\SDKs\Android + <root>\Data\Gradle（本机 E:\Env 新布局）
$projectRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")

function Find-Jdk($root) {
  foreach ($rel in @("jdk-21", "java\jdk21", "java\jdk-21", "Languages\Java\jdk-21", "jdk")) {
    $path = Join-Path $root $rel
    if (Test-Path (Join-Path $path "bin\java.exe")) { return $path }
  }
  return $null
}

function Find-Sdk($root) {
  foreach ($rel in @("android-sdk", "android\sdk", "SDKs\Android", "sdk")) {
    $path = Join-Path $root $rel
    if (Test-Path (Join-Path $path "platform-tools")) { return $path }
  }
  return $null
}

# Gradle 用户目录必须已经缓存过 wrapper 发行包（有 .ok 标记），否则 gradlew 会去
# 现网下载 gradle-*-all.zip，网络稍差就超时失败。
function Get-GradleHome($root) {
  foreach ($rel in @("gradle", "Data\Gradle")) {
    $homePath = Join-Path $root $rel
    $dist = Join-Path $homePath "wrapper\dists"
    if ((Test-Path $dist) -and (Get-ChildItem $dist -Recurse -Filter *.ok -ErrorAction SilentlyContinue | Select-Object -First 1)) { return $homePath }
  }
  return $null
}

# 候选目录按优先级排：项目内 Env → 同级「同学录/Env」→ 本机 E:\Env。
# 断掉的 junction（指向已不存在的目录）会被 Test-Path 自动跳过。
$envCandidates = @(
  (Join-Path $projectRoot "Env"),
  (Join-Path $projectRoot "..\同学录\Env"),
  "E:\Env"
) | Where-Object { Test-Path $_ }

$envRoot = $null
$jdkHome = $null
$androidHome = $null
foreach ($candidate in $envCandidates) {
  $root = (Resolve-Path $candidate).Path
  $jdk = Find-Jdk $root
  $sdk = Find-Sdk $root
  if ($jdk -and $sdk) {
    $envRoot = $root
    $jdkHome = $jdk
    $androidHome = $sdk
    break
  }
}
if (-not $envRoot) {
  throw "找不到可用的构建环境：需要 JDK 21（bin\java.exe）和 Android SDK（platform-tools）。已检查：$($envCandidates -join '、')"
}

$env:JAVA_HOME = $jdkHome
$env:ANDROID_HOME = $androidHome
$env:ANDROID_SDK_ROOT = $androidHome

# JDK / SDK 和 Gradle 缓存可以来自不同的 Env 目录，各挑各的。
foreach ($candidate in $envCandidates) {
  $root = (Resolve-Path $candidate).Path
  $gradleHome = Get-GradleHome $root
  if ($gradleHome) {
    $env:GRADLE_USER_HOME = $gradleHome
    break
  }
}
foreach ($candidate in $envCandidates) {
  $root = (Resolve-Path $candidate).Path
  foreach ($rel in @("npm-cache", "Caches\npm")) {
    $npmCache = Join-Path $root $rel
    if (Test-Path $npmCache) { $env:npm_config_cache = $npmCache; break }
  }
  if ($env:npm_config_cache) { break }
}
$env:PATH = "$(Join-Path $jdkHome 'bin');$(Join-Path $androidHome 'platform-tools');$env:PATH"

Write-Host "工具链：$envRoot"
if ($env:GRADLE_USER_HOME) { Write-Host "Gradle 缓存：$env:GRADLE_USER_HOME" }

if (-not (Test-Path "node_modules")) {
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm install 失败（退出码 $LASTEXITCODE）" }
}

npx cap sync android
if ($LASTEXITCODE -ne 0) { throw "cap sync 失败（退出码 $LASTEXITCODE）" }

$gradleExit = 0
Push-Location "android"
try {
  .\gradlew.bat --no-daemon assembleDebug
  $gradleExit = $LASTEXITCODE
} finally {
  Pop-Location
}
if ($gradleExit -ne 0) { throw "gradle 构建失败（退出码 $gradleExit），没有生成安装包，旧产物不会被打包成新版本。" }

$apk = Join-Path $PSScriptRoot "android\app\build\outputs\apk\debug\app-debug.apk"
if (-not (Test-Path $apk)) {
  throw "APK 构建失败：找不到 $apk"
}
# gradle 认为输入没变时会跳过重打包，产物时间戳保持不变，这是正常的；
# 真正要防的是「构建失败还复制旧包」，上面已经用退出码挡住。

$packageJson = Get-Content (Join-Path $PSScriptRoot "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $packageJson.version
$target = Join-Path $projectRoot "手机端\优日-$version.apk"
Copy-Item -LiteralPath $apk -Destination $target -Force
$info = Get-Item $target
Write-Host "APK 已生成：$target（$($info.Length) 字节，$($info.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))）"
