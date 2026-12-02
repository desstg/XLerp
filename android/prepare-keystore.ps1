# 准备 Android 签名证书（在 GitHub Actions 里调用）
#
# 铁律：签名证书必须唯一。证书换了，老用户就装不上新版（Android 直接拒绝覆盖安装）。
# 所以这里一旦拿不到「正确的那一把」证书，就**直接失败**，绝不退回临时证书。
# 历史教训：v2.22.5 那次本脚本静默生成了临时证书（CN=XLerp），
#           而正式证书是 CN=x.erp，导致 2.22.5 无法覆盖 2.22.4 安装。
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:USERPROFILE '.xerp-android'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$ksFile  = Join-Path $dir 'release.jks'
$ppFile  = Join-Path $dir 'keystore.properties'

# 正式证书的指纹，写死。对不上就是错的证书，宁可构建失败也不出错包。
$EXPECT_DN     = 'CN=x.erp, O=x.erp, C=CN'
$EXPECT_SHA256 = '658AB680364BB6719631A10BFD56CC377CFD76ED29162AC90A996143B2A60713'

# Secret 里粘贴的 base64 常带换行 / 空格 / BOM，甚至 data:...;base64, 前缀，统一清洗
function Clean-B64([string]$s) {
  if (-not $s) { return '' }
  $s = $s -replace [regex]::Escape([string][char]0xFEFF), ''
  $s = $s -replace '^data:[^,]*,', ''
  $s = $s -replace '\s', ''
  return $s
}

function Fail([string]$why) {
  Write-Host ('::error::' + $why)
  Write-Host '::error::签名证书不正确，构建已中止。请检查 Secrets: ANDROID_KEYSTORE_B64 / ANDROID_KEYSTORE_PROPS_B64'
  throw $why
}

$ks = Clean-B64 $env:KS_B64
$pp = Clean-B64 $env:PROPS_B64

if (-not $ks) { Fail 'Secrets 里没有 ANDROID_KEYSTORE_B64，无法签名' }
if (-not $pp) { Fail 'Secrets 里没有 ANDROID_KEYSTORE_PROPS_B64，无法签名' }

try {
  $ksBytes = [Convert]::FromBase64String($ks)
  $ppBytes = [Convert]::FromBase64String($pp)
} catch {
  Fail ('Secret base64 解码失败: ' + $_.Exception.Message)
}

if ($ksBytes.Length -lt 1024) { Fail ('release.jks 只有 ' + $ksBytes.Length + ' 字节，明显不是有效证书') }

[IO.File]::WriteAllBytes($ksFile, $ksBytes)
[IO.File]::WriteAllBytes($ppFile, $ppBytes)

$propsText = [Text.Encoding]::UTF8.GetString($ppBytes)
if ($propsText -notmatch 'storePassword') { Fail 'keystore.properties 缺少 storePassword' }

# 关键校验：解出来的证书必须就是我们那把。
# 注意 PKCS12 里 keyAlias 固定是 xerp，密码与 storePassword 相同。
$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'
if (-not (Test-Path $keytool)) { $keytool = (Get-Command keytool.exe -ErrorAction SilentlyContinue).Source }
if (-not $keytool) { Fail '找不到 keytool.exe' }

$pw = (@($propsText -split "`r?`n" | Where-Object { $_ -match '^storePassword=' })[0] -replace '^storePassword=', '').Trim()
if (-not $pw) { Fail 'keystore.properties 里的 storePassword 为空' }

# keytool 会把「JKS 建议迁移 PKCS12」之类的告警打到 stderr，
# 在 ErrorActionPreference=Stop 下会被当成异常抛出，这里单独放宽并只取 stdout。
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$list = & $keytool -list -v -keystore $ksFile -alias xerp -storepass $pw 2>&1
$ksExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
$listText = ($list | ForEach-Object { $_.ToString() }) -join "`n"

if ($ksExit -ne 0 -or $listText -notmatch 'SHA256:') {
  Fail ('keytool 无法用该密码打开证书（密码错或文件损坏）')
}

if ($listText -notmatch 'SHA256:\s*([0-9A-Fa-f:]+)') {
  Fail '读取不到证书 SHA256 指纹'
}
$gotSha = ($Matches[1] -replace ':', '').ToUpper()
if ($gotSha -ne $EXPECT_SHA256) {
  Fail ('证书指纹不符。期望 ' + $EXPECT_SHA256 + '，实际 ' + $gotSha + '。这是别的证书，装上去老用户无法覆盖升级。')
}

Write-Host ('签名证书已校验: ' + $ksBytes.Length + ' 字节, SHA256=' + $gotSha + ' (' + $EXPECT_DN + ')')
Write-Host ('keystore ready: ' + $ksFile)
