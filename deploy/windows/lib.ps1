# MiruneのWindows版インストーラーの関数。bootstrap.ps1、uninstall.ps1、gui.ps1、試験（tests/）から読む。
# Windows PowerShell 5.1（Windows 11に標準で入っているもの）で動く書き方にする（?? や三項演算子は使わない）。
# このファイルはUTF-8（BOMつき）で保存する。BOMがないとWindows PowerShell 5.1は日本語を読み違える。
#
# 画面とログに出す文は利用者向け（ですます調）。内部の名前（mirakc、ring、composeなど）は出さない。
# 中の処理は、Windows側の操作（WSL、ディスク、Tailscale、タスク）と、Linuxの環境の中の下ごしらえ
# （distro/prepare.sh をLinuxの環境に渡して動かす）に分かれる。最後はLinuxの環境の中の deploy/install/install.sh に渡す。
# 設計は docs/design/windows.md §4、手順書は docs/runbook/install-windows.md。
# 復号はチューナーPCで行う（docs/design/tuner-pc-decode.md §6）。このPCにはチューナーもカードリーダーも接続せず、
# usbipd-winも導入しない。usbipdの関数は、以前の版でカードリーダーをWSLに渡した環境を、Windowsに戻すためにのみ残す。

Set-StrictMode -Version 2.0

$script:WindowsDir = $PSScriptRoot
$script:DeployDir = Split-Path -Parent $PSScriptRoot
$script:RepoRoot = Split-Path -Parent $script:DeployDir
$script:ProgramDataDir = Join-Path $env:ProgramData 'Mirune'
$script:LogSink = $null
$script:LogFile = $null

# --- 表示と記録 ---------------------------------------------------------------

function Initialize-MiruneConsole {
  # 日本語が化けないように、コンソールと外部コマンドの文字コードをUTF-8にする。wsl.exe自身の文もUTF-8で出させる
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
  $global:OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $env:WSL_UTF8 = '1'
}

# $Sink：{ param($Level, $Message) ... }。画面（GUI）に流すときに使う。なければコンソールに出す
function Set-MiruneLogSink([scriptblock]$Sink) { $script:LogSink = $Sink }

function Set-MiruneLogFile([string]$Path) {
  $script:LogFile = $Path
  if ($Path) {
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  }
}

function Write-MiruneLog {
  param(
    [Parameter(Position = 0)][AllowEmptyString()][string]$Message,
    [Parameter(Position = 1)][ValidateSet('Info', 'Ok', 'Warn', 'Error', 'Step', 'Detail')][string]$Level = 'Info'
  )
  if ($script:LogFile) {
    try { Add-Content -LiteralPath $script:LogFile -Value ('{0} [{1}] {2}' -f (Get-Date -Format 's'), $Level, $Message) -Encoding UTF8 } catch { }
  }
  if ($script:LogSink) { & $script:LogSink $Level $Message; return }
  switch ($Level) {
    'Step' { Write-Host ''; Write-Host "== $Message" -ForegroundColor Cyan }
    'Ok' { Write-Host "  済み    $Message" -ForegroundColor Green }
    'Warn' { Write-Host "  確認    $Message" -ForegroundColor Yellow }
    'Error' { Write-Host "  要対応  $Message" -ForegroundColor Red }
    'Detail' { Write-Host "    $Message" -ForegroundColor DarkGray }
    default { Write-Host "  $Message" }
  }
}

# 止まる理由。利用者向けの文で投げる（呼び出し側が受けて表示する）
function Stop-Mirune([string]$Message) { throw (New-Object System.InvalidOperationException($Message)) }

# --- 名前 ---------------------------------------------------------------------

# 環境の名前から、ラベル・マウント先・タスクの名前・記録のファイルを決める。
# 既定のdistro（mirune）の名前は、ラベルmirune-hdd、/srv/mirune-hdd、タスクMirune boot
function Get-MiruneNames {
  param([string]$Distro = 'mirune')
  if ($Distro -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$') {
    Stop-Mirune "環境の名前の形が正しくありません（$Distro）。英数字と . _ - で、32文字までにしてください。"
  }
  $base = ($Distro -replace '\.', '-')
  if ($Distro -eq 'mirune') { $label = 'mirune-hdd' } else { $label = $base + '-hdd' }
  if ($label.Length -gt 16) { $label = $label.Substring(0, 16) }
  if ($Distro -eq 'mirune') { $task = 'Mirune boot'; $log = 'boot.log'; $state = 'state.json' }
  else { $task = "Mirune boot ($Distro)"; $log = "boot-$Distro.log"; $state = "state-$Distro.json" }
  [pscustomobject]@{
    Distro     = $Distro
    Label      = $label
    MountPoint = '/srv/' + $label
    TaskName   = $task
    BootLog    = Join-Path $script:ProgramDataDir $log
    StateFile  = Join-Path $script:ProgramDataDir $state
    Location   = Join-Path $env:LOCALAPPDATA ('wsl\' + $Distro)
  }
}

# Windowsのユーザー名から、Linuxの環境の中のユーザー名を作る（英小文字・数字・_・-。先頭は英字）
function ConvertTo-LinuxUserName([string]$Name) {
  $n = ($Name.ToLowerInvariant() -replace '[^a-z0-9_-]', '')
  if ($n -notmatch '^[a-z]') { $n = 'mirune' + $n }
  if ($n.Length -gt 32) { $n = $n.Substring(0, 32) }
  if ($n -in @('root', 'daemon', 'bin', 'sys', 'nobody', 'docker')) { $n = 'mirune' }
  return $n
}

# --- 記録（%ProgramData%\Mirune\state.json） -----------------------------------
# アンインストールのときに「Miruneが作ったもの」を見分けるための記録。判定（済みかどうか）は記録ではなく実際の状態で行う

function Get-MiruneState([string]$Distro = 'mirune') {
  $names = Get-MiruneNames $Distro
  if (Test-Path -LiteralPath $names.StateFile) {
    try { return (Get-Content -LiteralPath $names.StateFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { }
  }
  return [pscustomobject]@{ Distro = $Distro }
}

function Set-MiruneStateValue {
  param([Parameter(Mandatory)]$State, [Parameter(Mandatory)][string]$Name, $Value)
  if ($null -ne $State.PSObject.Properties[$Name]) { $State.$Name = $Value }
  else { $State | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Get-MiruneStateValue($State, [string]$Name) {
  if ($null -ne $State -and $null -ne $State.PSObject.Properties[$Name]) { return $State.$Name }
  return $null
}

function Save-MiruneState($State) {
  $names = Get-MiruneNames $State.Distro
  Initialize-MiruneProgramData
  $json = $State | ConvertTo-Json -Depth 6
  [IO.File]::WriteAllText($names.StateFile, $json, (New-Object System.Text.UTF8Encoding($false)))
}

# %ProgramData%\Mirune を作り、管理者とSYSTEMだけが書ける形にする（起動のタスクが管理者の権限で
# ここのスクリプトを動かすので、ほかのユーザーに書き換えられないように）
function Initialize-MiruneProgramData {
  $dir = $script:ProgramDataDir
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $acl = Get-Acl -LiteralPath $dir
  if ($acl.AreAccessRulesProtected) { return }
  $null = & icacls.exe $dir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' 2>&1
}

# --- INI（.wslconfig、/etc/wsl.conf） ------------------------------------------

# 節の鍵の値。なければ$null。鍵の大文字小文字は区別しない
function Get-IniValue {
  param([string[]]$Lines, [string]$Section, [string]$Key)
  $cur = ''
  $val = $null
  foreach ($line in @($Lines)) {
    if ($line -match '^\s*\[([^\]]+)\]') { $cur = $Matches[1].Trim(); continue }
    if ($cur -ieq $Section -and $line -match '^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$') {
      if ($Matches[1] -ieq $Key) { $val = $Matches[2] }
    }
  }
  return $val
}

# 節の鍵の値を決める。ほかの行と注釈は残す。結果：Lines（新しい行）、Changed、Existed（前からあったか）、Previous（前の値）
function Set-IniValue {
  param([string[]]$Lines, [string]$Section, [string]$Key, [string]$Value)
  $out = New-Object System.Collections.Generic.List[string]
  $cur = ''
  $seen = $false
  $done = $false
  $existed = $false
  $previous = $null
  foreach ($line in @($Lines)) {
    if ($line -match '^\s*\[([^\]]+)\]') {
      if ($cur -ieq $Section -and -not $done) {
        # 節の終わり。末尾の空行の前に足す
        $insertAt = $out.Count
        while ($insertAt -gt 0 -and $out[$insertAt - 1].Trim() -eq '') { $insertAt-- }
        $out.Insert($insertAt, "$Key=$Value")
        $done = $true
      }
      $cur = $Matches[1].Trim()
      if ($cur -ieq $Section) { $seen = $true }
      $out.Add($line)
      continue
    }
    if ($cur -ieq $Section -and -not $done -and $line -match '^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$' -and $Matches[1] -ieq $Key) {
      $existed = $true
      $previous = $Matches[2]
      $out.Add("$Key=$Value")
      $done = $true
      continue
    }
    $out.Add($line)
  }
  if (-not $done) {
    if (-not $seen) {
      if ($out.Count -gt 0 -and $out[$out.Count - 1].Trim() -ne '') { $out.Add('') }
      $out.Add("[$Section]")
    }
    $out.Add("$Key=$Value")
  }
  $changed = -not ($existed -and $previous -eq $Value)
  if (-not $changed) { $out = New-Object System.Collections.Generic.List[string] (, [string[]]@($Lines)) }
  [pscustomobject]@{ Lines = [string[]]$out.ToArray(); Changed = $changed; Existed = $existed; Previous = $previous }
}

# 節の鍵を削除する（アンインストールで、Miruneが足した鍵を外す）
function Remove-IniValue {
  param([string[]]$Lines, [string]$Section, [string]$Key)
  $out = New-Object System.Collections.Generic.List[string]
  $cur = ''
  foreach ($line in @($Lines)) {
    if ($line -match '^\s*\[([^\]]+)\]') { $cur = $Matches[1].Trim(); $out.Add($line); continue }
    if ($cur -ieq $Section -and $line -match '^\s*([^#;=\s][^=]*?)\s*=' -and $Matches[1] -ieq $Key) { continue }
    $out.Add($line)
  }
  return [string[]]$out.ToArray()
}

# Miruneが .wslconfigに求める項目。アイドルでdistroとVMが止まらないようにする（docs/design/windows.md §3.7）
function Get-MiruneWslConfigWanted {
  @(
    [pscustomobject]@{ Section = 'wsl2'; Key = 'vmIdleTimeout'; Value = '-1'; Title = '使っていないときにWSLのVMを止めない' },
    [pscustomobject]@{ Section = 'general'; Key = 'instanceIdleTimeout'; Value = '-1'; Title = '使っていないときにLinuxの環境を止めない' }
  )
}

function Get-WslConfigPath { Join-Path $env:USERPROFILE '.wslconfig' }

function Read-TextLines([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return [string[]]@() }
  $text = [IO.File]::ReadAllText($Path)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $lines = $text -split "`r?`n"
  if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines = $lines[0..($lines.Count - 2)] }
  return [string[]]$lines
}

function Write-TextLines([string]$Path, [string[]]$Lines) {
  $text = (@($Lines) -join "`r`n") + "`r`n"
  [IO.File]::WriteAllText($Path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

# .wslconfigに足す・変える項目の計画。Changesが空なら済み
function Get-MiruneWslConfigPlan([string[]]$Lines) {
  $changes = @()
  $cur = $Lines
  foreach ($w in Get-MiruneWslConfigWanted) {
    $r = Set-IniValue -Lines $cur -Section $w.Section -Key $w.Key -Value $w.Value
    if ($r.Changed) {
      $changes += [pscustomobject]@{ Section = $w.Section; Key = $w.Key; Value = $w.Value; Title = $w.Title; Existed = $r.Existed; Previous = $r.Previous }
      $cur = $r.Lines
    }
  }
  [pscustomobject]@{ Changes = $changes; Lines = $cur }
}

# --- 外部コマンド ---------------------------------------------------------------

# wsl.exeを呼ぶ。Outputは行の配列。-Streamなら、1行ずつ記録にも流す
function Invoke-Wsl {
  param([string[]]$Arguments, [switch]$Stream)
  $ErrorActionPreference = 'Continue'
  $env:WSL_UTF8 = '1'
  $lines = New-Object System.Collections.Generic.List[string]
  & wsl.exe @Arguments 2>&1 | ForEach-Object {
    $s = ("$_" -replace "`0", '').TrimEnd("`r")
    $lines.Add($s)
    if ($Stream -and $s -ne '') { Write-MiruneLog $s 'Detail' }
  }
  [pscustomobject]@{ Code = $LASTEXITCODE; Output = [string[]]$lines.ToArray() }
}

function ConvertTo-ShQuoted([string]$Text) { "'" + ($Text -replace "'", "'\''") + "'" }

# Linuxの環境の中でshのスクリプトを動かす。中身はbase64で渡す（引用や日本語のパスが壊れないように）
function Invoke-DistroScript {
  param([Parameter(Mandatory)][string]$Distro, [Parameter(Mandatory)][string]$Script, [string]$User = 'root', [switch]$Stream)
  $bytes = [Text.Encoding]::UTF8.GetBytes(($Script -replace "`r`n", "`n"))
  $b64 = [Convert]::ToBase64String($bytes)
  Invoke-Wsl -Arguments @('-d', $Distro, '-u', $User, '--cd', '/', '-e', 'sh', '-c', "echo $b64 | base64 -d | sh") -Stream:$Stream
}

# 「鍵=値」の行を読む。Values（鍵ごとの値。同じ鍵は配列）と、それ以外の行（Messages）
function ConvertFrom-KeyValueLines([string[]]$Lines) {
  $values = @{}
  $messages = New-Object System.Collections.Generic.List[string]
  foreach ($l in @($Lines)) {
    if ($l -match '^([a-z_0-9]+)=(.*)$') {
      $k = $Matches[1]; $v = $Matches[2]
      if ($values.ContainsKey($k)) { $values[$k] = @($values[$k]) + $v } else { $values[$k] = $v }
    }
    elseif ($l -ne '') { $messages.Add($l) }
  }
  [pscustomobject]@{ Values = $values; Messages = [string[]]$messages.ToArray() }
}

# distro/prepare.sh をLinuxの環境に渡して動かす（root）。結果：Ok、Values、Messages、Code
function Invoke-DistroPrepare {
  param([Parameter(Mandatory)][string]$Distro, [Parameter(Mandatory)][AllowEmptyString()][string[]]$Arguments, [switch]$Stream)
  $path = Join-Path $script:WindowsDir 'distro\prepare.sh'
  $text = ([IO.File]::ReadAllText($path)) -replace "`r", ''
  $quoted = ($Arguments | ForEach-Object { ConvertTo-ShQuoted $_ }) -join ' '
  $script = "cat > /tmp/mirune-prepare.sh <<'MIRUNE_PREPARE_EOF'`n$text`nMIRUNE_PREPARE_EOF`nsh /tmp/mirune-prepare.sh $quoted`nrc=`$?`nrm -f /tmp/mirune-prepare.sh`nexit `$rc`n"
  $r = Invoke-DistroScript -Distro $Distro -Script $script
  $kv = ConvertFrom-KeyValueLines $r.Output
  if ($Stream) { foreach ($m in $kv.Messages) { Write-MiruneLog $m 'Detail' } }
  $ok = ($r.Code -eq 0 -and $kv.Values['result'] -eq 'ok')
  [pscustomobject]@{ Ok = $ok; Values = $kv.Values; Messages = $kv.Messages; Code = $r.Code }
}

function Assert-Prepare($Result, [string]$What) {
  if (-not $Result.Ok) {
    $why = ($Result.Messages | Where-Object { $_ -like 'エラー：*' } | Select-Object -Last 1)
    if (-not $why) { $why = ($Result.Messages | Select-Object -Last 1) }
    Stop-Mirune "${What}できませんでした。$why"
  }
}

# --- 前提の確認 ---------------------------------------------------------------

function New-CheckItem([string]$Id, [string]$Title, [string]$Status, [string]$Detail, [string]$Fix = '') {
  [pscustomobject]@{ Id = $Id; Title = $Title; Status = $Status; Detail = $Detail; Fix = $Fix }
}

function Test-IsAdministrator {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# WSLのバージョン（Store版の2.x）。入っていなければ$null
function Get-WslVersion {
  $r = Invoke-Wsl -Arguments @('--version')
  if ($r.Code -ne 0) { return $null }
  foreach ($l in $r.Output) { if ($l -match '(\d+\.\d+\.\d+(\.\d+)?)') { return $Matches[1] } }
  return $null
}

function Get-WslDistros {
  $r = Invoke-Wsl -Arguments @('-l', '-q')
  if ($r.Code -ne 0) { return [string[]]@() }
  return [string[]]@($r.Output | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
}

function Get-WslRunningDistros {
  $r = Invoke-Wsl -Arguments @('-l', '--running', '-q')
  if ($r.Code -ne 0) { return [string[]]@() }
  return [string[]]@($r.Output | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' -and $_ -notmatch '\s' })
}

function Get-NvidiaInfo {
  $gpus = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'NVIDIA' })
  $smi = Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
  $driver = $null
  if (Test-Path -LiteralPath $smi) {
    $ErrorActionPreference = 'Continue'
    $out = & $smi --query-gpu=name,driver_version --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $out) { $driver = (@($out)[0]).Trim() }
  }
  [pscustomobject]@{ Present = ($gpus.Count -gt 0); Names = @($gpus | ForEach-Object { $_.Name }); Driver = $driver }
}

# Windows側のTailscale。Stateはstatus --jsonのBackendState（Runningならログイン済み）、HttpsReadyはtailnetのHTTPS証明書
# （MagicDNSとHTTPS証明書）が有効か、ServeProxiesはtailscale serveの行き先（http://127.0.0.1:8730 など）、Serve443は443が使われているか。
# Tailscaleは任意（tailscale serveでHTTPSを付けて開くときのみ使う）
function Get-MiruneTailscale {
  $exe = $null
  $cmd = Get-Command tailscale.exe -ErrorAction SilentlyContinue
  if ($cmd) { $exe = $cmd.Source }
  elseif (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe')) { $exe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
  $info = [pscustomobject]@{ Path = $exe; Installed = [bool]$exe; Running = $false; State = ''; DnsName = $null; HttpsReady = $false; ServeProxies = @(); Serve443 = $false }
  if (-not $exe) { return $info }
  $ErrorActionPreference = 'Continue'
  try {
    $s = Get-MiruneTailscaleStatus $exe
    $info.Running = $s.Running
    $info.State = $s.State
    $info.DnsName = $s.DnsName
    $info.HttpsReady = $s.HttpsReady
  } catch { }
  try {
    $sv = (& $exe serve status --json 2>$null | Out-String)
    $p = ConvertFrom-TailscaleServeJson $sv
    $info.ServeProxies = $p.Proxies
    $info.Serve443 = $p.Uses443
  } catch { }
  return $info
}

# tailscale serve status --jsonを読む（試験しやすいように分ける）
function ConvertFrom-TailscaleServeJson([string]$Json) {
  $proxies = @()
  $uses443 = $false
  if ($Json -and $Json.Trim() -ne '') {
    $j = $Json | ConvertFrom-Json
    if ($null -ne $j.PSObject.Properties['TCP'] -and $j.TCP) {
      foreach ($p in $j.TCP.PSObject.Properties) { if ($p.Name -eq '443') { $uses443 = $true } }
    }
    if ($null -ne $j.PSObject.Properties['Web'] -and $j.Web) {
      foreach ($site in $j.Web.PSObject.Properties) {
        if ($site.Name -match ':443$') { $uses443 = $true }
        $h = $site.Value.Handlers
        if ($h) { foreach ($x in $h.PSObject.Properties) { if ($x.Value.Proxy) { $proxies += [string]$x.Value.Proxy } } }
      }
    }
  }
  [pscustomobject]@{ Proxies = $proxies; Uses443 = $uses443 }
}

# tailscale status --jsonを読む（試験しやすいように分ける）。Stateは BackendState（Running / NeedsLogin / Stopped など）、
# HttpsReadyは CertDomains が空でないこと（tailnetでMagicDNSとHTTPS証明書が有効）
function ConvertFrom-TailscaleStatusJson([string]$Json) {
  $info = [pscustomobject]@{ State = ''; Running = $false; DnsName = $null; HttpsReady = $false }
  if (-not $Json -or $Json.Trim() -eq '') { return $info }
  try { $st = $Json | ConvertFrom-Json } catch { return $info }
  if ($null -eq $st) { return $info }
  if ($null -ne $st.PSObject.Properties['BackendState']) { $info.State = [string]$st.BackendState }
  $info.Running = ($info.State -eq 'Running')
  if ($null -ne $st.PSObject.Properties['Self'] -and $st.Self -and $null -ne $st.Self.PSObject.Properties['DNSName'] -and $st.Self.DNSName) {
    $info.DnsName = ([string]$st.Self.DNSName).TrimEnd('.')
  }
  if ($null -ne $st.PSObject.Properties['CertDomains']) { $info.HttpsReady = (@($st.CertDomains | Where-Object { $_ }).Count -gt 0) }
  return $info
}

# tailscale.exeに状態（status --json）を聞く。$Exeがなければ、すべて空の結果
function Get-MiruneTailscaleStatus([string]$Exe) {
  if (-not $Exe) { return (ConvertFrom-TailscaleStatusJson '') }
  $ErrorActionPreference = 'Continue'
  try { return (ConvertFrom-TailscaleStatusJson ((& $Exe status --json 2>$null) | Out-String)) } catch { return (ConvertFrom-TailscaleStatusJson '') }
}

# tailnetのHTTPS証明書が無効なときの案内（手順書3.7）
function Get-TailscaleHttpsHint {
  return 'Tailscaleの管理画面（https://login.tailscale.com/admin/dns）で、MagicDNSとHTTPS証明書を有効にしてください。'
}

# tailscale loginなどの出力から、ログインのアドレス（https://login.tailscale.com/...）を取り出す。なければ$null
function Get-TailscaleLoginUrl([string]$Text) {
  if (-not $Text) { return $null }
  $m = [regex]::Match($Text, 'https://login\.tailscale\.com/[^\s"''<>]+')
  if ($m.Success) { return $m.Value }
  return $null
}

# tailscale loginを隠しウィンドウで始める。ログインのアドレスは出力に出るので、出力はファイルに残す
function Start-MiruneTailscaleLogin([string]$Exe) {
  $stamp = [guid]::NewGuid().ToString('N')
  $out = Join-Path ([IO.Path]::GetTempPath()) "mirune-tailscale-login-$stamp.out.txt"
  $err = Join-Path ([IO.Path]::GetTempPath()) "mirune-tailscale-login-$stamp.err.txt"
  $sp = @{ FilePath = $Exe; ArgumentList = @('login'); PassThru = $true; RedirectStandardOutput = $out; RedirectStandardError = $err }
  # 隠しウィンドウはWindowsのみ（試験のPowerShell 7のLinuxでは指定できない）
  if ([Environment]::OSVersion.Platform -eq 'Win32NT') { $sp.WindowStyle = 'Hidden' }
  $p = Start-Process @sp
  return [pscustomobject]@{ Process = $p; OutFile = $out; ErrFile = $err; Url = $null; Started = Get-Date }
}

# 出力のファイルからログインのアドレスを探す（見つかるまで繰り返し呼ぶ）。見つかったら$Login.Urlにも入れる
function Update-MiruneTailscaleLoginUrl($Login) {
  if ($Login.Url) { return $Login.Url }
  foreach ($f in @($Login.OutFile, $Login.ErrFile)) {
    if (-not (Test-Path -LiteralPath $f)) { continue }
    $text = ''
    try {
      $fs = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite')
      try { $text = (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Dispose() }
    } catch { }
    $url = Get-TailscaleLoginUrl $text
    if ($url) { $Login.Url = $url; return $url }
  }
  return $null
}

# tailscale loginを止めて、出力のファイルを削除する
function Stop-MiruneTailscaleLogin($Login) {
  if (-not $Login) { return }
  try { if ($Login.Process -and -not $Login.Process.HasExited) { $Login.Process.Kill() } } catch { }
  foreach ($f in @($Login.OutFile, $Login.ErrFile)) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
}

# Tailscaleのログインを始め、完了する（BackendStateがRunningになる）まで待つ。$OnUrlは、ログインのアドレスが見つかったときに1回呼ぶ。
# 完了で$true、上限（既定10分）を過ぎたら$false。文字だけのインストーラー（bootstrap.ps1）が使う
function Wait-MiruneTailscaleLogin {
  param([Parameter(Mandatory)][string]$Exe, [int]$TimeoutSec = 600, [int]$PollSec = 2, [scriptblock]$OnUrl = $null)
  $login = Start-MiruneTailscaleLogin $Exe
  $shown = $false
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  try {
    while ((Get-Date) -lt $deadline) {
      $url = Update-MiruneTailscaleLoginUrl $login
      if ($url -and -not $shown) { $shown = $true; if ($OnUrl) { & $OnUrl $url } }
      if ((Get-MiruneTailscaleStatus $Exe).Running) { return $true }
      Start-Sleep -Seconds $PollSec
    }
    return $false
  } finally { Stop-MiruneTailscaleLogin $login }
}

function Get-DockerDesktopIntegration([string]$Distro) {
  $f = Join-Path $env:APPDATA 'Docker\settings-store.json'
  if (-not (Test-Path -LiteralPath $f)) { $f = Join-Path $env:APPDATA 'Docker\settings.json' }
  if (-not (Test-Path -LiteralPath $f)) { return [pscustomobject]@{ Installed = $false; Integrated = $false } }
  $integrated = $false
  try {
    $j = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
    foreach ($name in @('IntegratedWslDistros', 'integratedWslDistros')) {
      if ($null -ne $j.PSObject.Properties[$name] -and @($j.$name) -contains $Distro) { $integrated = $true }
    }
  } catch { }
  [pscustomobject]@{ Installed = $true; Integrated = $integrated }
}

# 前提の確認。Statusはok / warn / fail / info。failが1つでもあれば進めない
function Get-MirunePrerequisites {
  param([string]$Distro = 'mirune')
  $items = @()
  $os = [Environment]::OSVersion.Version
  if ($os.Major -eq 10 -and $os.Build -ge 22621) {
    $items += New-CheckItem 'windows' 'Windows 11' 'ok' ("Windows 11（ビルド{0}）" -f $os.Build)
  } else {
    $items += New-CheckItem 'windows' 'Windows 11' 'fail' ("このWindows（ビルド{0}）には対応していません。" -f $os.Build) 'Windows 11（22H2以降）に更新してください。'
  }
  if ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64') { $items += New-CheckItem 'arch' 'CPUの種類' 'ok' 'x64' }
  else { $items += New-CheckItem 'arch' 'CPUの種類' 'fail' "x64のみ対応しています（$env:PROCESSOR_ARCHITECTURE）。" }
  if (Test-IsAdministrator) { $items += New-CheckItem 'admin' '管理者の権限' 'ok' '管理者として実行しています' }
  else { $items += New-CheckItem 'admin' '管理者の権限' 'fail' '管理者として実行されていません。' 'install-windows.cmdをダブルクリックして、確認の画面で「はい」を選んでください。' }

  $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
  $cpu = @(Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue)[0]
  if ($cs -and $cs.HypervisorPresent) { $items += New-CheckItem 'virt' '仮想化' 'ok' '仮想化が利用できます' }
  elseif ($cpu -and $null -ne $cpu.PSObject.Properties['VirtualizationFirmwareEnabled'] -and -not $cpu.VirtualizationFirmwareEnabled) {
    $items += New-CheckItem 'virt' '仮想化' 'fail' 'PCの仮想化の機能が無効になっています。' 'PCの起動時の設定（UEFI / BIOS）で、仮想化（Intel VT-xまたはAMD-V）を有効にしてください。'
  } else {
    $items += New-CheckItem 'virt' '仮想化' 'warn' '仮想化が有効か確かめられませんでした。WSLを入れたあとにもう一度確認してください。'
  }

  $wv = Get-WslVersion
  if ($wv -and [version]($wv -replace '^(\d+\.\d+\.\d+).*$', '$1') -ge [version]'2.0.0') {
    $items += New-CheckItem 'wsl' 'WSL（WindowsでLinuxを動かす仕組み）' 'ok' "WSL $wv"
  } elseif ($wv) {
    $items += New-CheckItem 'wsl' 'WSL（WindowsでLinuxを動かす仕組み）' 'fail' "WSLが古いバージョンです（$wv）。" '管理者のPowerShellでwsl --updateを実行してから、もう一度確認してください。'
  } else {
    $items += New-CheckItem 'wsl' 'WSL（WindowsでLinuxを動かす仕組み）' 'fail' 'WSLが入っていません。' '管理者のPowerShellでwsl --install --no-distributionを実行し、Windowsを再起動してから、もう一度確認してください。'
  }

  $nv = Get-NvidiaInfo
  if ($nv.Present -and $nv.Driver) { $items += New-CheckItem 'nvidia' 'NVIDIAのドライバ' 'ok' $nv.Driver }
  elseif ($nv.Present) {
    $items += New-CheckItem 'nvidia' 'NVIDIAのドライバ' 'fail' ("NVIDIAのGPU（{0}）はありますが、ドライバが見つかりません。" -f ($nv.Names -join '、')) 'NVIDIAのサイトから、Windows用の最新のドライバを入れてください（WSLの中にLinux用のドライバは入れません）。'
  } else {
    $items += New-CheckItem 'nvidia' 'NVIDIAのドライバ' 'warn' 'NVIDIAのGPUが見つかりません。番組の変換（容量を小さくする処理）は利用できません。全録と放送画質の再生は利用できます。'
  }

  # Tailscaleは任意。tailscale serveでHTTPSを付けて開くときのみ使う（なくても、このPCのブラウザで開ける）
  $ts = Get-MiruneTailscale
  if ($ts.Installed -and $ts.Running -and $ts.DnsName) { $items += New-CheckItem 'tailscale' 'Tailscale（任意）' 'ok' "ログイン済み（$($ts.DnsName)）" }
  elseif ($ts.Installed) {
    $items += New-CheckItem 'tailscale' 'Tailscale（任意）' 'info' 'Tailscaleにログインしていません。HTTPSで開く設定（tailscale serve）を使うときのみ必要です。'
  } else {
    $items += New-CheckItem 'tailscale' 'Tailscale（任意）' 'info' 'Tailscaleが入っていません。なくても、このPCのブラウザでアクセスできます。ほかの端末からHTTPSで開くときに使います。' 'https://tailscale.com/download からWindows版を入れて、ログインしてください。'
  }

  $sys = Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':')) -ErrorAction SilentlyContinue
  if ($sys -and $sys.Free -lt 40GB) {
    $items += New-CheckItem 'space' "空き容量（$env:SystemDrive）" 'warn' ("空きが {0:N0} GBです。Miruneの本体とデータベースに40 GB以上をおすすめします。" -f ($sys.Free / 1GB))
  } elseif ($sys) {
    $items += New-CheckItem 'space' "空き容量（$env:SystemDrive）" 'ok' ("{0:N0} GB" -f ($sys.Free / 1GB))
  }
  if ($cs -and $cs.TotalPhysicalMemory -lt 16GB) {
    $items += New-CheckItem 'memory' 'メモリ' 'warn' ("{0:N0} GBです。WSLが使用できるのはその半分なので、16 GB以上をおすすめします。" -f ($cs.TotalPhysicalMemory / 1GB))
  } elseif ($cs) {
    $items += New-CheckItem 'memory' 'メモリ' 'ok' ("{0:N0} GB" -f ($cs.TotalPhysicalMemory / 1GB))
  }
  $dd = Get-DockerDesktopIntegration $Distro
  if ($dd.Integrated) {
    $items += New-CheckItem 'docker-desktop' 'Docker Desktop' 'warn' "Docker DesktopのWSL連携が「$Distro」に対して有効です。" 'Docker Desktopの設定（Resources → WSL integration）で、このLinuxの環境の連携を切ってください。'
  } elseif ($dd.Installed) {
    $items += New-CheckItem 'docker-desktop' 'Docker Desktop' 'info' 'Docker Desktopはそのまま利用できます。MiruneのLinuxの環境には、Docker DesktopのWSL連携を有効にしないでください。'
  }
  return $items
}

# --- distro --------------------------------------------------------------------

function Test-MiruneDistro([string]$Distro) { return (Get-WslDistros) -contains $Distro }

# Linuxの環境の中の状態（prepare.sh status）
function Get-DistroStatus {
  param([string]$Distro, [string]$User = '')
  $names = Get-MiruneNames $Distro
  $r = Invoke-DistroPrepare -Distro $Distro -Arguments @('status', $User, $names.Label, $names.MountPoint)
  return $r.Values
}

# Linuxの環境の中で使うユーザー。wsl.confの既定、uid 1000のユーザー、Windowsのユーザー名の順
function Resolve-DistroUser([string]$Distro) {
  $v = Get-DistroStatus -Distro $Distro
  if ($v['wslconf_user']) { return [string]$v['wslconf_user'] }
  if ($v['uid1000']) { return [string]$v['uid1000'] }
  return ConvertTo-LinuxUserName $env:USERNAME
}

# Ubuntu 24.04のWSL用の配布物を、Ubuntuの公式の置き場から取り、SHA256を照合する
function Get-UbuntuRootfs([string]$Dir) {
  $base = 'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/'
  $name = 'ubuntu-noble-wsl-amd64-24.04lts.rootfs.tar.gz'
  if (-not (Test-Path -LiteralPath $Dir)) { New-Item -ItemType Directory -Force -Path $Dir | Out-Null }
  $file = Join-Path $Dir $name
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $ProgressPreference = 'SilentlyContinue'
  Write-MiruneLog "Ubuntu 24.04の配布物を取得しています（約350 MB）：$base$name"
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri ($base + 'SHA256SUMS')).Content
  $want = $null
  foreach ($l in ($sums -split "`n")) { if ($l -match ('^([0-9a-f]{64})\s+\*?' + [regex]::Escape($name) + '\s*$')) { $want = $Matches[1] } }
  if (-not $want) { Stop-Mirune 'Ubuntuの配布物の照合の値の取得に失敗しました。' }
  Invoke-WebRequest -UseBasicParsing -Uri ($base + $name) -OutFile $file
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
  if ($got -ne $want) { Remove-Item -LiteralPath $file -Force; Stop-Mirune 'Ubuntuの配布物の照合が合いませんでした。取り直してください。' }
  return $file
}

function New-MiruneDistro {
  param([string]$Distro, [string]$RootfsPath = '')
  $names = Get-MiruneNames $Distro
  if (Test-MiruneDistro $Distro) { Write-MiruneLog "Linuxの環境「$Distro」はすでにあります。" 'Ok'; return $false }
  if (-not (Test-Path -LiteralPath (Split-Path -Parent $names.Location))) { New-Item -ItemType Directory -Force -Path (Split-Path -Parent $names.Location) | Out-Null }
  if (-not $RootfsPath) {
    Write-MiruneLog "Linuxの環境「$Distro」（Ubuntu 24.04）を作っています。数分かかります。"
    $r = Invoke-Wsl -Arguments @('--install', 'Ubuntu-24.04', '--name', $Distro, '--location', $names.Location, '--no-launch') -Stream
    if ($r.Code -ne 0 -or -not (Test-MiruneDistro $Distro)) {
      Write-MiruneLog 'Microsoftの配布の一覧から取得できなかったため、Ubuntuの公式の置き場から取得します。' 'Warn'
      $RootfsPath = Get-UbuntuRootfs (Join-Path $env:TEMP 'mirune-wsl')
    }
  }
  if ($RootfsPath) {
    if (-not (Test-Path -LiteralPath $RootfsPath)) { Stop-Mirune "Ubuntuの配布物が見つかりません（$RootfsPath）。" }
    Write-MiruneLog "Linuxの環境「$Distro」を、配布物から作っています。"
    $r = Invoke-Wsl -Arguments @('--install', '--from-file', $RootfsPath, '--name', $Distro, '--location', $names.Location, '--no-launch') -Stream
    if ($r.Code -ne 0 -or -not (Test-MiruneDistro $Distro)) { Stop-Mirune ("Linuxの環境を作成できませんでした。" + ($r.Output -join ' ')) }
  }
  Write-MiruneLog "Linuxの環境「$Distro」を作りました。" 'Ok'
  return $true
}

function Restart-MiruneDistro([string]$Distro) {
  Write-MiruneLog "Linuxの環境「$Distro」を起動し直しています（設定を反映するため）。"
  $null = Invoke-Wsl -Arguments @('--terminate', $Distro)
  Start-Sleep -Seconds 2
  $r = Invoke-Wsl -Arguments @('-d', $Distro, '-u', 'root', '-e', 'true')
  if ($r.Code -ne 0) { Stop-Mirune "Linuxの環境「$Distro」を起動できませんでした。" }
}

# --- .wslconfig --------------------------------------------------------------------

# .wslconfigの項目を足す（ほかの項目は残す）。変えた項目を返す
function Set-MiruneWslConfig {
  $path = Get-WslConfigPath
  $plan = Get-MiruneWslConfigPlan (Read-TextLines $path)
  if ($plan.Changes.Count -eq 0) { Write-MiruneLog 'WSLの設定（.wslconfig）は済んでいます。' 'Ok'; return @() }
  if (Test-Path -LiteralPath $path) { Copy-Item -LiteralPath $path -Destination "$path.mirune-backup" -Force }
  Write-TextLines $path $plan.Lines
  foreach ($c in $plan.Changes) { Write-MiruneLog ("WSLの設定（.wslconfig）に足しました：[{0}] {1}={2}（{3}）" -f $c.Section, $c.Key, $c.Value, $c.Title) 'Ok' }
  return $plan.Changes
}

# --- ディスク --------------------------------------------------------------------

# Get-Diskの1台が、録画用に使えるか。使えなければ理由（利用者向けの文）
function Get-DiskUnusableReason {
  param($Disk, [string[]]$DriveLetters = @(), [string]$SystemDriveLetter = 'C')
  if ($Disk.IsBoot -or $Disk.IsSystem) { return 'Windowsの起動に使っているディスクです' }
  if ($DriveLetters -contains $SystemDriveLetter) { return 'Windowsが入っているディスクです' }
  if ($Disk.BusType -eq 'USB') { return 'USBでつないだディスクは使用できません（WSLに渡せません）' }
  if ($Disk.PSObject.Properties['IsOffline'] -and $Disk.IsOffline) { return 'Windowsから切り離されています（WSLに渡しているか、使っていないディスクです。使うときは「ディスクの管理」でオンラインにしてください）' }
  if ($Disk.Size -lt 64GB) { return '小さすぎます（64 GB以上が必要です）' }
  return $null
}

# 録画用のディスクの候補の一覧
function Get-MiruneDiskCandidates {
  $sysLetter = $env:SystemDrive.TrimEnd(':')
  $list = @()
  foreach ($d in @(Get-Disk -ErrorAction SilentlyContinue | Sort-Object Number)) {
    $parts = @(Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue)
    $letters = @($parts | Where-Object { $_.DriveLetter -and $_.DriveLetter -ne [char]0 } | ForEach-Object { [string]$_.DriveLetter })
    $used = [int64]0
    foreach ($l in $letters) {
      $v = Get-Volume -DriveLetter $l -ErrorAction SilentlyContinue
      if ($v) { $used += [int64]($v.Size - $v.SizeRemaining) }
    }
    $reason = Get-DiskUnusableReason -Disk $d -DriveLetters $letters -SystemDriveLetter $sysLetter
    $list += [pscustomobject]@{
      Number       = $d.Number
      Name         = ([string]$d.FriendlyName).Trim()
      SerialNumber = ([string]$d.SerialNumber).Trim()
      UniqueId     = [string]$d.UniqueId
      BusType      = [string]$d.BusType
      Size         = [int64]$d.Size
      IsOffline    = [bool]$d.IsOffline
      DriveLetters = $letters
      UsedBytes    = $used
      Partitions   = $parts.Count
      Usable       = (-not $reason)
      Reason       = $reason
    }
  }
  return $list
}

function Format-Bytes([int64]$Bytes) {
  if ($Bytes -ge 1TB) { return ('{0:N1} TB' -f ($Bytes / 1TB)) }
  if ($Bytes -ge 1GB) { return ('{0:N0} GB' -f ($Bytes / 1GB)) }
  return ('{0:N0} MB' -f ($Bytes / 1MB))
}

# --- 録画用のディスクを、今あるドライブにファイル（VHDX）で作る ------------------------------------
# 既定の作り方（ドライブの中身を消さない）。もう1つの作り方は、空いているディスクを丸ごと渡す（上のGet-MiruneDiskCandidates）

# 地デジ1局のDR（放送画質）が1日に使う量の目安から、何日分入るか
function Get-MiruneRecordingDays([int64]$Bytes) { return [int][math]::Floor($Bytes / 180GB) }

function Get-MiruneRecordingDaysText([int64]$Bytes) {
  $n = Get-MiruneRecordingDays $Bytes
  if ($n -lt 1) { return '地デジ1局で1日分未満' }
  return ('地デジ1局で約{0}日分' -f $n)
}

# 最大の大きさの既定（GB）。ドライブの空きの8割。可変の大きさ（使った分だけ大きくなる）なので、ドライブの空きが
# なくなるとファイルが大きくなれず、録画が止まる。Miruneの自動削除はファイルの中の空きしか見ないため、ほかのファイルの
# 分として2割を残す。Windowsのドライブ（C:）は、Windowsの更新とMiruneのLinuxの環境（C: に置く）の分として、
# さらに64 GBを残す。上限は付けない（VHDXは64 TBまで）。64 GBに届かなければ0（作れない）
function Get-MiruneVhdDefaultSizeGB([int64]$FreeBytes, [bool]$IsSystem = $false) {
  $b = [int64][math]::Floor($FreeBytes * 0.8)
  if ($IsSystem) { $b = [math]::Min($b, $FreeBytes - 64GB) }
  $gb = [int64][math]::Floor($b / 1GB)
  if ($gb -lt 64) { return 0 }
  return [int]$gb
}

# 録画用のディスクのファイルを置けるドライブか。置けなければ理由（利用者向けの文）
function Get-VolumeUnusableReason($Volume) {
  if (@('NTFS', 'ReFS') -notcontains [string]$Volume.FileSystem) { return 'NTFSかReFSのドライブのみ使用できます' }
  if ($Volume.BusType -eq 'USB') { return 'USBでつないだドライブは使用できません（外れると録画が止まり、中身が壊れることがあります）' }
  if ($Volume.DefaultSizeGB -le 0) {
    $need = 80; if ($Volume.IsSystem) { $need = 128 }
    return ('空きが足りません（{0} GB以上が必要です）' -f $need)
  }
  return $null
}

function Get-MiruneMediaText([string]$MediaType) {
  if ($MediaType -eq 'HDD' -or $MediaType -eq 'SSD') { return $MediaType }
  return '種類不明'
}

# 録画用のディスクのファイルを置くドライブの候補。空きの多い順
function Get-MiruneVolumeCandidates {
  $sysLetter = $env:SystemDrive.TrimEnd(':')
  $phys = @(Get-PhysicalDisk -ErrorAction SilentlyContinue)
  $list = @()
  foreach ($v in @(Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter -and $_.DriveType -eq 'Fixed' })) {
    $letter = ([string]$v.DriveLetter).ToUpperInvariant()
    $bus = ''; $media = ''
    $p = @(Get-Partition -DriveLetter $letter -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($p.Count) {
      $d = Get-Disk -Number $p[0].DiskNumber -ErrorAction SilentlyContinue
      if ($d) { $bus = [string]$d.BusType }
      $pd = @($phys | Where-Object { [string]$_.DeviceId -eq [string]$p[0].DiskNumber })
      if ($pd.Count) { $media = [string]$pd[0].MediaType }
      if ($media -eq 'SCM') { $media = 'SSD' }
    }
    $isSys = ($letter -eq $sysLetter)
    $free = [int64]$v.SizeRemaining
    $o = [pscustomobject]@{
      Letter        = $letter
      Label         = ([string]$v.FileSystemLabel).Trim()
      FileSystem    = [string]$v.FileSystem
      Size          = [int64]$v.Size
      Free          = $free
      MediaType     = $media
      BusType       = $bus
      IsSystem      = $isSys
      DefaultSizeGB = (Get-MiruneVhdDefaultSizeGB -FreeBytes $free -IsSystem $isSys)
      Usable        = $false
      Reason        = $null
    }
    $o.Reason = Get-VolumeUnusableReason $o
    $o.Usable = (-not $o.Reason)
    $list += $o
  }
  return @($list | Sort-Object -Property Free -Descending)
}

# 既定で選ぶドライブ：使えるもののうち、Windowsのドライブ（C:）以外で空きが一番多いもの。なければ$null（利用者に選んでもらう）
function Select-MiruneDefaultVolume([object[]]$Candidates) {
  $c = @($Candidates | Where-Object { $_.Usable -and -not $_.IsSystem } | Sort-Object -Property Free -Descending | Select-Object -First 1)
  if ($c.Count) { return $c[0] }
  return $null
}

function Get-MiruneVhdPath([string]$Letter, [string]$Distro = 'mirune') {
  return ('{0}:\Mirune\{1}.vhdx' -f $Letter.ToUpperInvariant(), (Get-MiruneNames $Distro).Label)
}

# ファイルで作るときの答え（場所と最大の大きさ）を確かめる。問題があれば利用者向けの文、なければ$null
function Test-MiruneVhdChoice {
  param([string]$Path, [int]$SizeGB, [object[]]$Volumes = @())
  if (-not $Path -or $Path -notmatch '^[A-Za-z]:\\.+\.vhdx$') { return 'ファイルの場所を、ドライブから始まる.vhdxのファイル名で指定してください。' }
  if (Test-Path -LiteralPath $Path) { return 'そのファイルはすでにあります。別の名前にしてください。' }
  $letter = $Path.Substring(0, 1).ToUpperInvariant()
  $v = @($Volumes | Where-Object { $_.Letter -eq $letter })
  if ($v.Count -eq 0) { return ('ドライブ{0}:は使用できません。一覧のドライブを選んでください。' -f $letter) }
  if (-not $v[0].Usable) { return ('ドライブ{0}:は選択できません：{1}。' -f $letter, $v[0].Reason) }
  if ($SizeGB -lt 64) { return '最大の大きさは64 GB以上にしてください。' }
  if ([int64]$SizeGB * 1GB -gt $v[0].Free) { return ('最大の大きさを、ドライブ{0}:の空き（{1}）以下にしてください。' -f $letter, (Format-Bytes $v[0].Free)) }
  return $null
}

# ファイルがこれから大きくなる分に、ドライブの空きが足りないか。足りない量（バイト）、足りていれば0
function Get-MiruneVhdShortfall([int64]$MaxBytes, [int64]$FileBytes, [int64]$FreeBytes) {
  $grow = [math]::Max([int64]0, $MaxBytes - $FileBytes)
  return [int64][math]::Max([int64]0, $grow - $FreeBytes)
}

# Linuxの環境の中に見えるディスク（prepare.sh disks）
function Get-DistroDisks([string]$Distro) {
  $r = Invoke-DistroPrepare -Distro $Distro -Arguments @('disks')
  Assert-Prepare $r 'ディスクの一覧を取ることが'
  $out = @()
  foreach ($d in @($r.Values['disk'])) {
    if (-not $d) { continue }
    $f = $d -split '\|', 5
    $out += [pscustomobject]@{ Name = $f[0]; Size = [int64]$f[1]; Serial = $f[2]; Model = $f[3]; Labels = $f[4] }
  }
  return $out
}

# 録画用のディスクが、すでにMiruneの形（ラベルつきのext4をfstabでマウント）になっているか。
# なっていればWindowsのディスク（番号、名前）かVHDXを返す
function Find-MiruneRecordingDisk([string]$Distro) {
  $v = Get-DistroStatus -Distro $Distro
  $state = Get-MiruneState $Distro
  $disk = Get-MiruneStateValue $state 'Disk'
  $res = [pscustomobject]@{
    Ready = ($v['fstab'] -eq 'yes' -and $v['label_dev'] -and $v['mounted_system'] -eq 'yes' -and $v['mounted_session'] -eq 'yes')
    Fstab = ($v['fstab'] -eq 'yes'); Device = [string]$v['label_dev']; MountedSystem = ($v['mounted_system'] -eq 'yes')
    MountedSession = ($v['mounted_session'] -eq 'yes'); Kind = $null; Number = $null; Name = $null; Size = [int64]0; VhdPath = $null
  }
  if ($disk -and $disk.Kind -eq 'vhd') { $res.Kind = 'vhd'; $res.VhdPath = $disk.Path }
  if ($res.Device) {
    $dev = ($res.Device -replace '^/dev/', '' -replace '[0-9]+$', '')
    $dd = @(Get-DistroDisks $Distro | Where-Object { $_.Name -eq $dev })
    if ($dd.Count -gt 0 -and $dd[0].Serial) {
      $win = @(Get-Disk -ErrorAction SilentlyContinue | Where-Object { ([string]$_.SerialNumber).Trim() -eq $dd[0].Serial })
      if ($win.Count -eq 1) { $res.Kind = 'physical'; $res.Number = $win[0].Number; $res.Name = ([string]$win[0].FriendlyName).Trim(); $res.Size = [int64]$win[0].Size }
    }
    if (-not $res.Kind -and $dd.Count -gt 0) { $res.Size = $dd[0].Size }
  }
  return $res
}

# VHDXを作る（diskpart。Hyper-Vの機能がないWindows 11 Homeでも使える）
function New-MiruneVhd([string]$Path, [int]$SizeGB) {
  if (Test-Path -LiteralPath $Path) { Stop-Mirune "ファイルがすでにあります（$Path）。別の場所を指定してください。" }
  $dir = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $script = Join-Path $env:TEMP ('mirune-diskpart-{0}.txt' -f [guid]::NewGuid())
  [IO.File]::WriteAllText($script, ("create vdisk file=""{0}"" maximum={1} type=expandable`r`n" -f $Path, ($SizeGB * 1024)), [Text.Encoding]::ASCII)
  try {
    $ErrorActionPreference = 'Continue'
    $out = & diskpart.exe /s $script 2>&1 | Out-String
    if (-not (Test-Path -LiteralPath $Path)) { Stop-Mirune "録画用のディスクのファイルを作成できませんでした。$out" }
  } finally { Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue }
  Write-MiruneLog ("録画用のディスクのファイル（{0}、最大{1}）を作りました。使った分だけ大きくなります。" -f $Path, (Format-Bytes ([int64]$SizeGB * 1GB))) 'Ok'
}

# Windowsのディスク（またはVHDX）をWSLに渡す（--bare。Linuxの環境の中では /etc/fstab でマウントする）
function Mount-MiruneDiskToWsl {
  param([Parameter(Mandatory)]$Disk)
  if ($Disk.Kind -eq 'vhd') {
    $r = Invoke-Wsl -Arguments @('--mount', '--vhd', $Disk.Path, '--bare')
  } else {
    $wd = Resolve-MiruneWindowsDisk $Disk
    if (-not $wd) { return [pscustomobject]@{ Code = 1; Output = @('録画用のディスクが見つかりません。') } }
    if (-not $wd.IsOffline) { Set-Disk -Number $wd.Number -IsOffline $true }
    $r = Invoke-Wsl -Arguments @('--mount', ('\\.\PHYSICALDRIVE{0}' -f $wd.Number), '--bare')
  }
  return $r
}

# 記録のディスク（UniqueIdかシリアル）から、いまの番号のWindowsのディスクを探す（番号は起動ごとに変わることがある）
function Resolve-MiruneWindowsDisk($Disk) {
  $all = @(Get-Disk -ErrorAction SilentlyContinue)
  if ($null -ne $Disk.PSObject.Properties['UniqueId'] -and $Disk.UniqueId) {
    $m = @($all | Where-Object { [string]$_.UniqueId -eq $Disk.UniqueId })
    if ($m.Count -eq 1) { return $m[0] }
  }
  if ($null -ne $Disk.PSObject.Properties['SerialNumber'] -and $Disk.SerialNumber) {
    $m = @($all | Where-Object { ([string]$_.SerialNumber).Trim() -eq $Disk.SerialNumber })
    if ($m.Count -eq 1) { return $m[0] }
  }
  return $null
}

# 録画用のディスクを用意する。$Choice：Kind=vhd（Path、SizeGB。今あるドライブにファイルで作る。ドライブの中身は消えない）か
# physical（Number。ディスクを丸ごと使う。中身はすべて消える）
# -Label・-MountPointを省くと、最初の録画用のディスク（Get-MiruneNames）。追加のディスク（Invoke-MiruneAddDisk）は、
# 根の下のdiskNとそのラベルを渡し、-NoRestartでLinuxの環境を再起動しない（全録を止めない。マウントは呼び出し側が行う）
function Initialize-MiruneRecordingDisk {
  param([Parameter(Mandatory)][string]$Distro, [Parameter(Mandatory)]$Choice, [string]$Label = '', [string]$MountPoint = '', [switch]$NoRestart)
  $names = Get-MiruneNames $Distro
  if (-not $Label) { $Label = $names.Label }
  if (-not $MountPoint) { $MountPoint = $names.MountPoint }
  $before = @(Get-DistroDisks $Distro | ForEach-Object { $_.Name })
  if ($Choice.Kind -eq 'vhd') {
    New-MiruneVhd -Path $Choice.Path -SizeGB $Choice.SizeGB
    $disk = [pscustomobject]@{ Kind = 'vhd'; Path = $Choice.Path; SizeGB = [int]$Choice.SizeGB }
    $expectSize = [int64]$Choice.SizeGB * 1GB
    $serial = $null
  } else {
    $wd = Get-Disk -Number $Choice.Number -ErrorAction Stop
    $reason = Get-DiskUnusableReason -Disk $wd -DriveLetters @(Get-Partition -DiskNumber $wd.Number -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter -and $_.DriveLetter -ne [char]0 } | ForEach-Object { [string]$_.DriveLetter }) -SystemDriveLetter $env:SystemDrive.TrimEnd(':')
    if ($reason) { Stop-Mirune "ディスク$($wd.Number)は使用できません：$reason。" }
    $disk = [pscustomobject]@{ Kind = 'physical'; Number = $wd.Number; UniqueId = [string]$wd.UniqueId; SerialNumber = ([string]$wd.SerialNumber).Trim(); Name = ([string]$wd.FriendlyName).Trim() }
    $expectSize = [int64]$wd.Size
    $serial = $disk.SerialNumber
    Write-MiruneLog ("ディスク{0}（{1}、{2}）をWindowsから切り離して、WSLに渡します。" -f $wd.Number, $disk.Name, (Format-Bytes $wd.Size))
  }
  $r = Mount-MiruneDiskToWsl -Disk $disk
  if ($r.Code -ne 0) { Stop-Mirune ("ディスクをWSLに渡せませんでした。" + ($r.Output -join ' ')) }
  Start-Sleep -Seconds 2
  $after = @(Get-DistroDisks $Distro)
  $new = @($after | Where-Object { $before -notcontains $_.Name })
  if ($serial) { $new = @($new | Where-Object { $_.Serial -eq $serial }) }
  if ($new.Count -ne 1) { Stop-Mirune '渡したディスクをLinuxの環境の中で判別できませんでした。何も消していません。' }
  $dev = $new[0]
  # 大きさの照合（1% まで）。違えば別のディスクとみなして止める
  if ([math]::Abs($dev.Size - $expectSize) -gt ($expectSize / 100)) {
    Stop-Mirune ("Linuxの環境の中のディスクの大きさ（{0}）が、選んだディスク（{1}）と合いません。何も消していません。" -f (Format-Bytes $dev.Size), (Format-Bytes $expectSize))
  }
  $f = Invoke-DistroPrepare -Distro $Distro -Arguments @('format', ('/dev/' + $dev.Name), $Label) -Stream
  Assert-Prepare $f 'ディスクをext4にすることが'
  $t = Invoke-DistroPrepare -Distro $Distro -Arguments @('fstab', $Label, $MountPoint) -Stream
  Assert-Prepare $t 'マウントの設定を書くことが'
  if ($NoRestart) { return $disk }
  Restart-MiruneDistro $Distro
  $chk = Get-DistroStatus -Distro $Distro
  if ($chk['mounted_system'] -ne 'yes' -or $chk['mounted_session'] -ne 'yes') { Stop-Mirune '録画用のディスクがマウントされませんでした。' }
  Write-MiruneLog ("録画用のディスクを用意しました（Linuxの環境の中の {0}）。" -f $names.MountPoint) 'Ok'
  return $disk
}

# --- 録画用のディスクの追加（docs/design/disk-wizard.md §9） ----------------------------------

# 追加のディスクのラベルの頭。最初のディスクのラベル（mirune-hdd など）から作り、番号を付けて16文字以内にする（mirune-r2、mirune-a3）
function Get-MiruneExtraLabelHead([string]$Label, [ValidateSet('ring', 'archive')][string]$Purpose) {
  $base = $Label -replace '-hdd$', ''
  if ($base.Length -gt 12) { $base = $base.Substring(0, 12) }
  $base + '-' + $Purpose.Substring(0, 1)
}

# 追加のディスクのVHDXのファイル名（最初のディスクのファイルと同じフォルダー。ラベルを名前にする）
function Get-MiruneExtraVhdPath([string]$Letter, [string]$Label) {
  return ('{0}:\Mirune\{1}.vhdx' -f $Letter.ToUpperInvariant(), $Label)
}

# 起動のタスクがWSLに渡すディスクの一覧（最初のディスクと、追加したディスク）
function Get-MiruneAllDisks($State) {
  $all = @()
  $first = Get-MiruneStateValue $State 'Disk'
  if ($first) { $all += $first }
  foreach ($d in @(Get-MiruneStateValue $State 'Disks')) { if ($d) { $all += $d } }
  return $all
}

# 録画用のディスクを追加する。$Purpose：ring（全録の録画先）かarchive（変換済みの保存先）。$Choice はInitialize-MiruneRecordingDiskと同じ。
# 根の下のdiskNにマウントし（Linuxの環境は再起動しない）、記録（state.jsonのDisks）に足す。保存先への登録は、設定画面で行う。
# 結果：MountPoint（Linuxの環境の中）、ContainerPath（設定画面で登録するパス）、Propagation（再作成なしでコンテナから見えるか）
function Invoke-MiruneAddDisk {
  param([Parameter(Mandatory)][string]$Distro, [Parameter(Mandatory)][ValidateSet('ring', 'archive')][string]$Purpose, [Parameter(Mandatory)]$Choice)
  $names = Get-MiruneNames $Distro
  if (-not (Test-MiruneDistro $Distro)) { Stop-Mirune "Linuxの環境「$Distro」がありません。先にMiruneをインストールしてください。" }
  $found = Find-MiruneRecordingDisk $Distro
  if (-not $found.Ready) { Stop-Mirune '最初の録画用のディスクがマウントされていません。先にMiruneのインストールを完了してください。' }
  $user = Resolve-DistroUser $Distro
  $root = '{0}/mirune/{1}' -f $names.MountPoint, $Purpose
  $s = Invoke-DistroPrepare -Distro $Distro -Arguments @('slot', $root, (Get-MiruneExtraLabelHead $names.Label $Purpose))
  Assert-Prepare $s '追加するディスクのマウント先を決めることが'
  $slot = [string]$s.Values['slot']
  $label = [string]$s.Values['label']
  $mp = '{0}/{1}' -f $root, $slot
  if ($Choice.Kind -eq 'vhd' -and -not $Choice.Path) { Stop-Mirune 'ファイルの場所が指定されていません。' }
  $disk = Initialize-MiruneRecordingDisk -Distro $Distro -Choice $Choice -Label $label -MountPoint $mp -NoRestart
  $m = Invoke-DistroPrepare -Distro $Distro -Arguments @('mount-now', $mp, $user) -Stream
  Assert-Prepare $m '追加したディスクをマウントすることが'
  foreach ($kv in @(@('Label', $label), @('MountPoint', $mp), @('Purpose', $Purpose))) { $disk | Add-Member -NotePropertyName $kv[0] -NotePropertyValue $kv[1] -Force }
  $state = Get-MiruneState $Distro
  Set-MiruneStateValue $state 'Disks' (@(@(Get-MiruneStateValue $state 'Disks' | Where-Object { $_ }) + $disk))
  Save-MiruneState $state
  Write-MiruneLog ("録画用のディスクを追加しました（Linuxの環境の中の {0}）。" -f $mp) 'Ok'
  [pscustomobject]@{
    MountPoint    = $mp
    ContainerPath = '/srv/mirune/{0}/{1}' -f $Purpose, $slot
    Propagation   = ($m.Values['propagation'] -eq 'yes')
    Disk          = $disk
  }
}

# --- カードリーダー（usbipd-win。以前の版で渡したものを戻すためのみ） ----------------

function Get-UsbipdPath {
  $c = Get-Command usbipd.exe -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $p = Join-Path $env:ProgramFiles 'usbipd-win\usbipd.exe'
  if (Test-Path -LiteralPath $p) { return $p }
  return $null
}

# usbipd stateのJSONを読む（試験しやすいように分ける）
function ConvertFrom-UsbipdState([string]$Json) {
  $list = @()
  if (-not $Json -or $Json.Trim() -eq '') { return $list }
  $j = $Json | ConvertFrom-Json
  foreach ($d in @($j.Devices)) {
    if (-not $d.BusId) { continue }
    $vidpid = $null
    if ([string]$d.InstanceId -match 'VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})') { $vidpid = ('{0}:{1}' -f $Matches[1], $Matches[2]).ToLowerInvariant() }
    $desc = [string]$d.Description
    $list += [pscustomobject]@{
      BusId        = [string]$d.BusId
      VidPid       = $vidpid
      InstanceId   = [string]$d.InstanceId
      Description  = $desc
      Shared       = [bool]$d.PersistedGuid
      Attached     = [bool]$d.ClientIPAddress
      IsCardReader = ($desc -match '(?i)smart ?card|スマート ?カード|ccid|usbccid|card reader')
    }
  }
  return $list
}

function Get-MiruneUsbDevices {
  $exe = Get-UsbipdPath
  if (-not $exe) { return @() }
  $ErrorActionPreference = 'Continue'
  $json = & $exe state 2>$null | Out-String
  return ConvertFrom-UsbipdState $json
}

# 以前の版でWSLに渡したカードリーダー（state.jsonのCardReader）を、Windowsに戻す（detach。Miruneがbindしたものはunbind）。
# 復号はチューナーPCで行うため、再インストールのときに戻して、記録を消す。起動のタスクは、記録がなければ何もしない
function Disconnect-MiruneCardReader($Reader) {
  if (-not $Reader -or $null -eq $Reader.PSObject.Properties['BusId'] -or -not $Reader.BusId) { return }
  $exe = Get-UsbipdPath
  if (-not $exe) { return }
  $ErrorActionPreference = 'Continue'
  $bus = [string]$Reader.BusId
  # 差し込む口が変わっていれば、機器のID（InstanceId）から探し直す
  $iid = $null
  if ($null -ne $Reader.PSObject.Properties['InstanceId']) { $iid = [string]$Reader.InstanceId }
  if ($iid) {
    $d = @(Get-MiruneUsbDevices | Where-Object { $_.InstanceId -eq $iid })
    if ($d.Count -eq 1) { $bus = $d[0].BusId }
  }
  & $exe detach --busid $bus 2>&1 | Out-Null
  if ($null -ne $Reader.PSObject.Properties['BoundByMirune'] -and $Reader.BoundByMirune) { & $exe unbind --busid $bus 2>&1 | Out-Null }
}

# --- リポジトリ、起動のタスク、インストーラー ----------------------------------------

function Copy-MiruneRepo {
  param([string]$Distro, [string]$User)
  $win = $script:RepoRoot
  $r = Invoke-DistroScript -Distro $Distro -Script ("wslpath -a " + (ConvertTo-ShQuoted $win))
  $lin = ($r.Output | Select-Object -Last 1)
  if ($r.Code -ne 0 -or -not $lin) { Stop-Mirune "Windowsのリポジトリの場所をLinuxの環境からの読み取りに失敗しました（$win）。" }
  $c = Invoke-DistroPrepare -Distro $Distro -Arguments @('copy-repo', $lin, $User) -Stream
  Assert-Prepare $c 'リポジトリをLinuxの環境の中に用意することが'
}

# 起動のタスクを登録する。中身は %ProgramData%\Mirune\mirune-boot.ps1（管理者だけが書ける場所に写す）
# Windows側のファイルの指紋と版を、state.jsonと、画面が読む場所（Linuxの環境の中）に記録する（docs/design/release-update.md §11）。
# $Command：'windows-state'は記録のみ。'windows-update'は、Linuxの環境の中の deploy/windows をWindows側へ写してから記録する
function Invoke-MiruneWindowsState {
  param([string]$Distro, [string]$User, $State, [ValidateSet('windows-state', 'windows-update')][string]$Command = 'windows-state')
  $win = $script:RepoRoot
  $r = Invoke-DistroScript -Distro $Distro -Script ("wslpath -a " + (ConvertTo-ShQuoted $win))
  $lin = ($r.Output | Select-Object -Last 1)
  if ($r.Code -ne 0 -or -not $lin) { Stop-Mirune "Windowsのリポジトリの場所をLinuxの環境からの読み取りに失敗しました（$win）。" }
  $c = Invoke-DistroPrepare -Distro $Distro -Arguments @($Command, $lin, $User) -Stream
  Assert-Prepare $c 'Windows側のファイルを記録することが'
  if ($c.Values['hash']) {
    Set-MiruneStateValue $State 'WindowsHost' ([pscustomobject]@{ Hash = [string]$c.Values['hash']; Version = [string]$c.Values['version'] })
    Save-MiruneState $State
  }
}

# 登録済みの起動のタスクの起こし方。登録し直すときに、前の選択を保つ
function Get-MiruneBootTrigger([string]$Distro) {
  $existing = Get-ScheduledTask -TaskName (Get-MiruneNames $Distro).TaskName -ErrorAction SilentlyContinue
  if ($existing -and @($existing.Triggers)[0].CimClass.CimClassName -match 'Boot') { return 'Startup' }
  return 'Logon'
}

function Register-MiruneBootTask {
  param([string]$Distro, [ValidateSet('Logon', 'Startup')][string]$Trigger = 'Logon')
  $names = Get-MiruneNames $Distro
  Initialize-MiruneProgramData
  $src = Join-Path $script:WindowsDir 'tasks\mirune-boot.ps1'
  $dst = Join-Path $script:ProgramDataDir 'mirune-boot.ps1'
  $copy = $true
  if (Test-Path -LiteralPath $dst) { $copy = ((Get-FileHash -LiteralPath $src).Hash -ne (Get-FileHash -LiteralPath $dst).Hash) }
  if ($copy) { Copy-Item -LiteralPath $src -Destination $dst -Force }
  # SSHなどのネットワークのログオンではUSERDOMAINがワークグループの名前になるので、いまの資格情報の名前を使う
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $arg = ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Distro {1}' -f $dst, $Distro)
  $existing = Get-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue
  if ($existing -and -not $copy) {
    $a = @($existing.Actions)[0]
    $tr = @($existing.Triggers)[0]
    $kind = 'Logon'
    if ($tr.CimClass.CimClassName -match 'Boot') { $kind = 'Startup' }
    if ($a.Arguments -eq $arg -and $kind -eq $Trigger) { Write-MiruneLog "起動のタスク「$($names.TaskName)」はすでにあります。" 'Ok'; return $false }
  }
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Argument $arg
  if ($Trigger -eq 'Startup') { $t = New-ScheduledTaskTrigger -AtStartup } else { $t = New-ScheduledTaskTrigger -AtLogOn -User $user }
  # S4U：画面に窓を出さず、ログオンしていない間（タスクの手動の実行など）にも動く。パスワードは保存しない
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
  $null = Register-ScheduledTask -TaskName $names.TaskName -Action $action -Trigger $t -Principal $principal -Settings $settings -Description 'Mirune：録画用のディスクをWSLに渡し、Linuxの環境を起こして保ちます。' -Force
  Write-MiruneLog "起動のタスク「$($names.TaskName)」を登録しました（$(if ($Trigger -eq 'Startup') { 'Windowsの起動時' } else { 'ログオン時' })に動きます）。" 'Ok'
  return $true
}

function Start-MiruneBootTask([string]$Distro) {
  $names = Get-MiruneNames $Distro
  $t = Get-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue
  if (-not $t) { return $false }
  if ($t.State -ne 'Running') { Start-ScheduledTask -TaskName $names.TaskName; Start-Sleep -Seconds 8 }
  $t = Get-ScheduledTask -TaskName $names.TaskName
  return ($t.State -eq 'Running')
}

# インストールの最後の案内（画面と文字だけの両方）。このPCにはチューナーがないため、チューナーPCを登録する
function Get-MiruneTunerPcHint {
  return 'チューナーPCのURLを、初期設定の手順2で登録してください。チューナーPCは、チューナーのあるLinuxのマシンで ./deploy/install/install.sh --tuner-pc を実行して用意します（B-CASのカードリーダーもチューナーPCに接続します）。'
}

# install.shに渡す答え（--set）。GUIで先に聞いた答えから作る。質問はしない（--yes）。
# チューナーもカードリーダーもこのPCには接続しない（チューナーPCで復号する）ので、LOCAL_TUNERS=no、CARD_READER=no
function Get-MiruneInstallerArguments {
  param([string]$MountPoint, [bool]$Nvidia, [bool]$Asr = $false, [string[]]$Extra = @())
  $a = @('--yes',
    '--set', "RING_ROOT=$MountPoint/mirune/ring",
    '--set', "ARCHIVE_ROOT=$MountPoint/mirune/archive",
    '--set', "BACKUP_ROOT=$MountPoint/mirune/backup",
    '--set', 'CARD_READER=no',
    '--set', ('GPU=' + $(if ($Nvidia) { 'nvidia' } else { 'none' })),
    # 音声の文字起こし。WSL2のDockerからCUDAで動くかが未確認のため、画面の質問ができるまでは、聞かずに追加しない（docs/runbook/install-windows.mdの10）
    '--set', ('ASR=' + $(if ($Asr) { 'yes' } else { 'no' })),
    '--set', 'LOCAL_TUNERS=no')
  return [string[]]($a + $Extra)
}

# Linuxの環境の中のインストーラー（deploy/install/install.sh）を動かす。終了コード（0=完了、2=確認してほしい点あり、1=止まった）
function Invoke-MiruneDistroInstaller {
  param([string]$Distro, [string]$User, [string[]]$Arguments)
  $on = Invoke-DistroPrepare -Distro $Distro -Arguments @('sudo-on', $User)
  Assert-Prepare $on 'インストーラーの準備が'
  try {
    $cmd = 'cd "$HOME/mirune" && ./deploy/install/install.sh ' + (($Arguments | ForEach-Object { ConvertTo-ShQuoted $_ }) -join ' ')
    $r = Invoke-DistroScript -Distro $Distro -User $User -Script $cmd -Stream
    return $r.Code
  } finally {
    $null = Invoke-DistroPrepare -Distro $Distro -Arguments @('sudo-off')
  }
}

function Enable-MiruneTailscaleServe([int]$Port) {
  $ts = Get-MiruneTailscale
  $target = "http://127.0.0.1:$Port"
  if (-not $ts.Installed -or -not $ts.Running) {
    Write-MiruneLog ("Tailscaleにログインしていないため、HTTPSで開く設定（tailscale serve）は飛ばしました。ログインしたあと、管理者のPowerShellでtailscale serve --bg --https=443 {0} を実行してください。" -f $target) 'Warn'
    return 'skipped'
  }
  if ($ts.ServeProxies -contains $target) { Write-MiruneLog 'HTTPSで開く設定（tailscale serve）は済んでいます。' 'Ok'; return 'exists' }
  if (-not $ts.HttpsReady) {
    Write-MiruneLog ("TailscaleのHTTPS証明書が有効になっていないため、HTTPSで開く設定（tailscale serve）は飛ばしました。{0}有効にしたあと、管理者のPowerShellでtailscale serve --bg --https=443 {1} を実行してください。" -f (Get-TailscaleHttpsHint), $target) 'Warn'
    return 'no-https'
  }
  if ($ts.Serve443) {
    Write-MiruneLog ("Tailscaleのhttps（443）は、ほかの用途に使われています（{0}）。上書きしません。" -f ($ts.ServeProxies -join '、')) 'Warn'
    return 'conflict'
  }
  $ErrorActionPreference = 'Continue'
  & $ts.Path serve --bg --https=443 $target 2>&1 | ForEach-Object { Write-MiruneLog ("$_".Trim()) 'Detail' }
  if ($LASTEXITCODE -ne 0) { Write-MiruneLog ("HTTPSで開く設定（tailscale serve）ができませんでした。{0}" -f (Get-TailscaleHttpsHint)) 'Warn'; return 'failed' }
  Write-MiruneLog 'HTTPSで開く設定（tailscale serve）をしました。' 'Ok'
  return 'set'
}

function Test-MiruneWebFromWindows([int]$Port) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 10
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

# --- OSの設定の案内（変えない） --------------------------------------------------

function Get-MiruneOsAdvice {
  $items = @()
  $ErrorActionPreference = 'Continue'
  $q = & powercfg.exe /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 2>$null
  $ac = $null
  foreach ($l in @($q)) { if ("$l" -match 'AC' -and "$l" -match '0x([0-9a-fA-F]+)\s*$') { $ac = [Convert]::ToInt32($Matches[1], 16) } }
  if ($null -ne $ac -and $ac -gt 0) {
    $items += New-CheckItem 'sleep' 'スリープ' 'warn' ("電源につないでいるとき、{0}分でスリープします。スリープの間は録画が止まります。" -f [int]($ac / 60)) '設定 → システム → 電源 → 画面とスリープ で「スリープ」を「なし」にしてください。'
  } elseif ($null -ne $ac) {
    $items += New-CheckItem 'sleep' 'スリープ' 'ok' 'スリープしない設定です'
  }
  $ah = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings' -ErrorAction SilentlyContinue
  if ($ah -and $null -ne $ah.PSObject.Properties['ActiveHoursStart']) {
    $items += New-CheckItem 'active-hours' 'Windows Updateのアクティブ時間' 'info' ("{0}時〜{1}時は、更新のための再起動をしません。録画を止めたくない時間帯に合わせてください（再起動のあとは全録が自動で戻ります）。" -f $ah.ActiveHoursStart, $ah.ActiveHoursEnd) '設定 → Windows Update → 詳細オプション → アクティブ時間'
  }
  $wl = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction SilentlyContinue
  if ($wl -and $null -ne $wl.PSObject.Properties['AutoAdminLogon'] -and $wl.AutoAdminLogon -eq '1') {
    $items += New-CheckItem 'autologon' '自動ログオン' 'ok' '設定されています。画面のロックも設定してください。'
  } else {
    $items += New-CheckItem 'autologon' '自動ログオン' 'info' 'Windowsを再起動したあと、ログオンするまで全録は戻りません。自動ログオンと画面のロックを設定してください。' '手順書「自動ログオンと画面のロック」を見てください。'
  }
  return $items
}

# --- インストールの通し ---------------------------------------------------------------
# $Plan（ハッシュテーブル）：
#   Distro、User（空なら決める）、RootfsPath、ApplyWslConfig（同意を得てwsl --shutdownするか）、
#   Disk（$null=済み、@{Kind='vhd';Path='...';SizeGB=n}（既定）か @{Kind='physical';Number=n}）、
#   TailscaleServe（既定は$false。選んだときのみ、tailscale serveでHTTPSを付ける）、
#   DockerNoBridge、BootTrigger（Logon/Startup）、
#   InstallerExtra（install.shに足す引数。試験の --checkなど）、SkipInstaller
# 結果：Ok、Step（止まった手順）、Message、Url（このPCのブラウザで開くアドレス http://localhost:<ポート>/）、
#   TailscaleUrl（tailscale serveを設定したときの https://<名前>/。なければ$null）、WebPort、InstallerCode

function Get-PlanValue($Plan, [string]$Name, $Default = $null) {
  if ($Plan -is [hashtable]) { if ($Plan.ContainsKey($Name) -and $null -ne $Plan[$Name]) { return $Plan[$Name] } }
  elseif ($null -ne $Plan.PSObject.Properties[$Name] -and $null -ne $Plan.$Name) { return $Plan.$Name }
  return $Default
}

function Invoke-MiruneInstall {
  param([Parameter(Mandatory)]$Plan)
  $distro = Get-PlanValue $Plan 'Distro' 'mirune'
  $names = Get-MiruneNames $distro
  $result = [pscustomobject]@{ Ok = $false; Step = ''; Message = ''; Url = $null; TailscaleUrl = $null; WebPort = 8730; InstallerCode = $null }
  $step = ''
  try {
    $state = Get-MiruneState $distro
    Set-MiruneStateValue $state 'RepoPath' $script:RepoRoot

    $step = 'Linuxの環境を用意する'
    Write-MiruneLog "WSLのLinuxの環境「$distro」を用意します" 'Step'
    if (New-MiruneDistro -Distro $distro -RootfsPath (Get-PlanValue $Plan 'RootfsPath' '')) {
      Set-MiruneStateValue $state 'CreatedDistro' $true
      Set-MiruneStateValue $state 'Location' $names.Location
    }
    Save-MiruneState $state

    $step = 'Linuxの環境の中を整える'
    Write-MiruneLog 'Linuxの環境の中を整えます（必要なプログラム、ユーザー、起動の設定）' 'Step'
    $user = Get-PlanValue $Plan 'User' ''
    if (-not $user) { $user = Resolve-DistroUser $distro }
    Set-MiruneStateValue $state 'User' $user
    $b = Invoke-DistroPrepare -Distro $distro -Arguments @('base', $user) -Stream
    Assert-Prepare $b 'Linuxの環境の中を整えることが'
    if (@($b.Values['changed']) -contains 'wsl.conf') { Restart-MiruneDistro $distro }
    $st = Get-DistroStatus -Distro $distro -User $user
    if ($st['systemd'] -ne 'yes') { Stop-Mirune 'Linuxの環境の中でsystemdが動いていません。WSLを更新（wsl --update）してから、もう一度実行してください。' }
    Write-MiruneLog "Linuxの環境の中のユーザー：$user（systemdあり）" 'Ok'
    Save-MiruneState $state

    $step = 'WSLの設定'
    Write-MiruneLog 'WSLの設定（.wslconfig）' 'Step'
    $changes = @(Set-MiruneWslConfig)
    if ($changes.Count -gt 0) {
      $prev = @(Get-MiruneStateValue $state 'WslConfig')
      Set-MiruneStateValue $state 'WslConfig' (@($prev | Where-Object { $_ }) + $changes)
      Save-MiruneState $state
      if (Get-PlanValue $Plan 'ApplyWslConfig' $false) {
        Write-MiruneLog 'WSLの設定を反映するため、WSL全体を止めます（wsl --shutdown。ほかのLinuxの環境とDocker Desktopも止まります）。'
        $null = Invoke-Wsl -Arguments @('--shutdown')
        Start-Sleep -Seconds 3
        $null = Invoke-Wsl -Arguments @('-d', $distro, '-u', 'root', '-e', 'true')
        Write-MiruneLog 'WSLの設定を反映しました。' 'Ok'
      } else {
        Write-MiruneLog 'WSLの設定は、次にWindowsを再起動したときに反映されます。それまでは、起動のタスクがLinuxの環境を起こしたまま保ちます。' 'Info'
      }
    }

    $step = 'Dockerを入れる'
    Write-MiruneLog 'Docker EngineをLinuxの環境の中に入れます' 'Step'
    $dockerArgs = @('docker', $user)
    if (Get-PlanValue $Plan 'DockerNoBridge' $false) { $dockerArgs += 'no-bridge' }
    $st = Get-DistroStatus -Distro $distro -User $user
    if ($st['docker'] -and $st['compose'] -and $st['live_restore'] -eq 'true' -and $st['docker_group'] -eq 'yes') {
      Write-MiruneLog ("Docker Engine {0}、Compose {1}（済み）" -f $st['docker'], $st['compose']) 'Ok'
    } else {
      $d = Invoke-DistroPrepare -Distro $distro -Arguments $dockerArgs -Stream
      Assert-Prepare $d 'Docker Engineを入れることが'
      Write-MiruneLog 'Docker Engineを入れました。' 'Ok'
    }
    $nvidia = (Get-NvidiaInfo).Driver
    if ($nvidia) {
      if ($st['toolkit'] -eq 'yes' -and $st['nvidia_runtime'] -eq 'yes') { Write-MiruneLog 'NVIDIA Container Toolkit（済み）' 'Ok' }
      else {
        $t = Invoke-DistroPrepare -Distro $distro -Arguments @('toolkit') -Stream
        Assert-Prepare $t 'NVIDIA Container Toolkitを入れることが'
        Write-MiruneLog 'NVIDIA Container Toolkitを入れました（ドライバはWindows側のものを使います）。' 'Ok'
      }
    }

    $step = '録画用のディスク'
    Write-MiruneLog '録画用のディスク' 'Step'
    $choice = Get-PlanValue $Plan 'Disk' $null
    $found = Find-MiruneRecordingDisk $distro
    if ($found.Ready) {
      Write-MiruneLog ("録画用のディスクは用意済みです（{0}）。" -f $names.MountPoint) 'Ok'
      # 記録がなければ（手で用意した環境など）、起動のタスクとアンインストールのために、見つけたディスクを記録する
      if (-not (Get-MiruneStateValue $state 'Disk') -and $found.Kind -eq 'physical') {
        $wd = Get-Disk -Number $found.Number
        Set-MiruneStateValue $state 'Disk' ([pscustomobject]@{ Kind = 'physical'; Number = $wd.Number; UniqueId = [string]$wd.UniqueId; SerialNumber = ([string]$wd.SerialNumber).Trim(); Name = ([string]$wd.FriendlyName).Trim(); Label = $names.Label; FoundExisting = $true })
        Save-MiruneState $state
      }
    } elseif ($found.Fstab -and $found.Device -and -not $found.MountedSystem) {
      Restart-MiruneDistro $distro
    } elseif ($choice) {
      $disk = Initialize-MiruneRecordingDisk -Distro $distro -Choice $choice
      $disk | Add-Member -NotePropertyName Label -NotePropertyValue $names.Label -Force
      Set-MiruneStateValue $state 'Disk' $disk
      Save-MiruneState $state
    } else {
      Stop-Mirune '録画用のディスクが選ばれていません。'
    }

    # 以前の版でカードリーダーをWSLに渡していたら、Windowsに戻して記録を消す（復号はチューナーPCで行う）
    $prevCr = Get-MiruneStateValue $state 'CardReader'
    if ($prevCr) {
      $step = 'カードリーダー'
      Write-MiruneLog 'カードリーダー' 'Step'
      Disconnect-MiruneCardReader $prevCr
      Set-MiruneStateValue $state 'CardReader' $null
      Save-MiruneState $state
      Write-MiruneLog 'WSLに渡していたカードリーダーを、Windowsに戻しました。復号はチューナーPCで行います（カードリーダーはチューナーPCに接続してください）。' 'Ok'
    }

    $step = 'リポジトリ'
    Write-MiruneLog 'MiruneのファイルをLinuxの環境の中に用意します' 'Step'
    Copy-MiruneRepo -Distro $distro -User $user
    # 画面の「Windows側のファイルの更新が必要です。」の判定に使う記録。失敗してもインストールは続ける
    try { Invoke-MiruneWindowsState -Distro $distro -User $user -State $state }
    catch { Write-MiruneLog $_.Exception.Message 'Warn' }

    $step = '起動の設定'
    Write-MiruneLog '起動の設定（タスク）' 'Step'
    $null = Register-MiruneBootTask -Distro $distro -Trigger (Get-PlanValue $Plan 'BootTrigger' 'Logon')
    Set-MiruneStateValue $state 'Task' $names.TaskName
    Save-MiruneState $state
    if (Start-MiruneBootTask $distro) { Write-MiruneLog '起動のタスクを動かしました（Linuxの環境を起こしたまま保ちます）。' 'Ok' }
    else { Write-MiruneLog '起動のタスクが動いていません。タスク スケジューラで「' + $names.TaskName + '」の状態を確かめてください。' 'Warn' }

    if (Get-PlanValue $Plan 'SkipInstaller' $false) {
      $result.Ok = $true; $result.Message = 'インストーラーの実行は飛ばしました。'; return $result
    }
    $step = 'Miruneのインストール'
    Write-MiruneLog 'MiruneをLinuxの環境の中にインストールします（ビルドに10〜30分ほどかかります）' 'Step'
    $iargs = Get-MiruneInstallerArguments -MountPoint $names.MountPoint -Nvidia ([bool]$nvidia) -Asr ([bool](Get-PlanValue $Plan 'Asr' $false)) -Extra (Get-PlanValue $Plan 'InstallerExtra' @())
    $code = Invoke-MiruneDistroInstaller -Distro $distro -User $user -Arguments $iargs
    $result.InstallerCode = $code
    if ($code -eq 1) { Stop-Mirune 'Linuxの環境の中のインストーラーが止まりました。上の記録の「要対応」を直してから、もう一度実行してください。' }
    $st = Get-DistroStatus -Distro $distro -User $user
    $port = 8730
    if ($st['web_port']) { $port = [int]$st['web_port'] }
    $result.WebPort = $port

    $step = 'HTTPSで開く設定'
    Write-MiruneLog 'HTTPSで開く設定（tailscale serve）' 'Step'
    $sr = ''
    if (Get-PlanValue $Plan 'TailscaleServe' $false) {
      $sr = Enable-MiruneTailscaleServe -Port $port
      if ($sr -eq 'set') { Set-MiruneStateValue $state 'Tailscale' ([pscustomobject]@{ Port = $port; SetByMirune = $true }) }
      elseif ($sr -eq 'exists') {
        $prevTs = Get-MiruneStateValue $state 'Tailscale'
        if (-not $prevTs) { Set-MiruneStateValue $state 'Tailscale' ([pscustomobject]@{ Port = $port; SetByMirune = $false }) }
      }
      Save-MiruneState $state
    } else {
      Write-MiruneLog ("設定しませんでした（なくても、このPCのブラウザでアクセスできます）。HTTPSで開くときは、Tailscaleにログインしたあと、管理者のPowerShellでtailscale serve --bg --https=443 http://127.0.0.1:{0} を実行してください。" -f $port) 'Info'
    }
    if (Test-MiruneWebFromWindows $port) { Write-MiruneLog "WindowsからMiruneの画面（127.0.0.1:$port）に届きます。" 'Ok' }
    elseif ($null -ne $code -and (Get-PlanValue $Plan 'InstallerExtra' @()) -notcontains '--check') {
      Write-MiruneLog "WindowsからMiruneの画面（127.0.0.1:$port）に届きません。WSLの設定（localhostForwarding）を確かめてください。" 'Warn'
    }
    # WSL2のNATでは、LANのほかの端末からはWindowsのアドレスで届かない。このPCのブラウザは localhost で開ける
    $result.Url = "http://localhost:$port/"
    if ($sr -eq 'set' -or $sr -eq 'exists') {
      $ts = Get-MiruneTailscale
      if ($ts.DnsName) { $result.TailscaleUrl = "https://$($ts.DnsName)/" }
    }
    $result.Ok = $true
    $result.Message = 'インストールが終わりました。'
  } catch {
    $result.Step = $step
    $result.Message = $_.Exception.Message
    Write-MiruneLog ("止まりました（{0}）：{1}" -f $step, $_.Exception.Message) 'Error'
  }
  return $result
}

# --- 確認だけ（-Check） ---------------------------------------------------------
# いまの状態を項目ごとに「ok（済み）」「todo（まだ）」「fail（要対応）」「warn」「info」で返す。何も変えない

function Get-MiruneInstallStatus {
  param([string]$Distro = 'mirune')
  $names = Get-MiruneNames $Distro
  $items = @(Get-MirunePrerequisites -Distro $Distro)
  if (-not (Test-MiruneDistro $Distro)) {
    $items += New-CheckItem 'distro' "Linuxの環境「$Distro」" 'todo' 'まだありません。インストールで作ります。'
    $items += Get-WslConfigStatusItem
    return $items + (Get-MiruneOsAdvice)
  }
  $user = Resolve-DistroUser $Distro
  $st = Get-DistroStatus -Distro $Distro -User $user
  $items += New-CheckItem 'distro' "Linuxの環境「$Distro」" 'ok' 'あります'
  if ($st['systemd'] -eq 'yes' -and $st['wslconf_user'] -and $st['interop'] -eq 'yes') { $items += New-CheckItem 'base' 'Linuxの環境の中の設定' 'ok' "systemdあり、ユーザー$user" }
  elseif ($st['systemd'] -eq 'yes' -and $st['wslconf_user']) { $items += New-CheckItem 'base' 'Linuxの環境の中の設定' 'todo' "systemdあり、ユーザー$user。Windowsのプログラムを動かす設定（interop）がまだです。" }
  else { $items += New-CheckItem 'base' 'Linuxの環境の中の設定' 'todo' '起動の設定（systemd、既定のユーザー）がまだです。' }
  $items += Get-WslConfigStatusItem
  if ($st['docker'] -and $st['compose'] -and $st['live_restore'] -eq 'true') { $items += New-CheckItem 'docker' 'Docker Engine' 'ok' ("{0}、Compose {1}、live-restoreあり" -f $st['docker'], $st['compose']) }
  elseif ($st['docker']) { $items += New-CheckItem 'docker' 'Docker Engine' 'todo' ("{0}（live-restore：{1}、Compose：{2}）" -f $st['docker'], $st['live_restore'], $st['compose']) }
  else { $items += New-CheckItem 'docker' 'Docker Engine' 'todo' 'まだ入っていません。' }
  if ((Get-NvidiaInfo).Driver) {
    if ($st['toolkit'] -eq 'yes' -and $st['nvidia_runtime'] -eq 'yes') { $items += New-CheckItem 'toolkit' 'NVIDIA Container Toolkit' 'ok' '入っています' }
    else { $items += New-CheckItem 'toolkit' 'NVIDIA Container Toolkit' 'todo' 'まだ入っていません。' }
  }
  $disk = Find-MiruneRecordingDisk $Distro
  if ($disk.Ready) {
    $what = $names.MountPoint
    $short = [int64]0; $letter = ''
    if ($disk.Kind -eq 'physical') { $what = ("ディスク{0}（{1}、{2}）を丸ごと使っています → {3}" -f $disk.Number, $disk.Name, (Format-Bytes $disk.Size), $names.MountPoint) }
    elseif ($disk.Kind -eq 'vhd') {
      $letter = $disk.VhdPath.Substring(0, 1).ToUpperInvariant()
      $what = ("ドライブ{0}:のファイル（{1}）→ {2}" -f $letter, $disk.VhdPath, $names.MountPoint)
      # 可変の大きさのファイルが、これから大きくなる分の空きがドライブにあるか
      $sd = Get-MiruneStateValue (Get-MiruneState $Distro) 'Disk'
      $max = [int64]0
      if ($sd -and $null -ne $sd.PSObject.Properties['SizeGB'] -and $sd.SizeGB) { $max = [int64]$sd.SizeGB * 1GB }
      $file = Get-Item -LiteralPath $disk.VhdPath -ErrorAction SilentlyContinue
      $vol = Get-Volume -DriveLetter $letter -ErrorAction SilentlyContinue
      if ($max -gt 0 -and $file -and $vol) { $short = Get-MiruneVhdShortfall -MaxBytes $max -FileBytes $file.Length -FreeBytes $vol.SizeRemaining }
      if ($short -gt 0) {
        $what += ("。ドライブ{0}:の空き（{1}）が、このファイルがこれから大きくなる分（{2}）より少なくなっています" -f $letter, (Format-Bytes $vol.SizeRemaining), (Format-Bytes ($max - $file.Length)))
      }
    }
    if ($short -gt 0) { $items += New-CheckItem 'disk' '録画用のディスク' 'warn' $what ("ドライブ{0}:のほかのファイルを整理して、空きを増やしてください。空きがなくなると、録画が止まります。" -f $letter) }
    else { $items += New-CheckItem 'disk' '録画用のディスク' 'ok' $what }
  } elseif ($disk.Fstab -and -not $disk.Device) {
    $items += New-CheckItem 'disk' '録画用のディスク' 'todo' 'マウントの設定はありますが、ディスクがWSLに渡っていません（起動のタスクが渡します）。'
  } elseif ($disk.Fstab -and -not $disk.MountedSystem) {
    $items += New-CheckItem 'disk' '録画用のディスク' 'fail' 'ディスクは渡っていますが、Dockerを動かす側から見えません。' "Linuxの環境を起動し直してください（wsl --terminate $Distro）。"
  } else {
    $items += New-CheckItem 'disk' '録画用のディスク' 'todo' 'まだ用意されていません。' 'インストールの途中で、今あるドライブに作る（中身は消えません）か、空いているディスクを丸ごと使う（中身はすべて消えます）かを選びます。'
  }
  $state = Get-MiruneState $Distro
  # 復号はチューナーPCで行う。以前の版でWSLに渡したカードリーダーの記録が残っていれば、再インストールで戻すと知らせる
  $cr = Get-MiruneStateValue $state 'CardReader'
  if ($cr) {
    $items += New-CheckItem 'card' 'カードリーダー' 'warn' '以前の版で、カードリーダーをWSLに渡しています。この版では使用しません（復号はチューナーPCで行います）。' 'もう一度インストールすると、カードリーダーをWindowsに戻します。カードはチューナーPCに接続してください。'
  } else {
    $items += New-CheckItem 'card' 'カードリーダー' 'info' 'このPCには不要です。復号はチューナーPCで行います（カードリーダーはチューナーPCに接続します）。'
  }
  if ($st['repo']) { $items += New-CheckItem 'repo' 'Miruneのファイル（Linuxの環境の中）' 'ok' $st['repo'] }
  else { $items += New-CheckItem 'repo' 'Miruneのファイル（Linuxの環境の中）' 'todo' 'まだありません。' }
  $task = Get-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue
  if ($task) { $items += New-CheckItem 'task' '起動のタスク' 'ok' ("「{0}」（状態：{1}）" -f $names.TaskName, $task.State) }
  else { $items += New-CheckItem 'task' '起動のタスク' 'todo' "「$($names.TaskName)」はまだ登録されていません。" }
  if ($st['install_completed'] -eq 'yes') {
    $items += New-CheckItem 'install' 'Miruneのインストール' 'ok' ("完了（動いているもの{0}個）" -f $st['mirune_running'])
  } elseif ([int]('0' + $st['mirune_running']) -gt 0) {
    $items += New-CheckItem 'install' 'Miruneのインストール' 'todo' ("動いていますが、インストーラーの完了の印がありません（動いているもの{0}個）。" -f $st['mirune_running'])
  } else {
    $items += New-CheckItem 'install' 'Miruneのインストール' 'todo' 'まだです。'
  }
  $port = 8730
  if ($st['web_port']) { $port = [int]$st['web_port'] }
  $ts = Get-MiruneTailscale
  if ($ts.ServeProxies -contains "http://127.0.0.1:$port") { $items += New-CheckItem 'serve' 'HTTPSで開く設定（tailscale serve）' 'ok' "https://$($ts.DnsName)/ → 127.0.0.1:$port" }
  else { $items += New-CheckItem 'serve' 'HTTPSで開く設定（tailscale serve）' 'info' "設定していません（任意。設定するときは127.0.0.1:${port}へ転送します）。" }
  if (Test-MiruneWebFromWindows $port) { $items += New-CheckItem 'web' 'Miruneの画面' 'ok' "このPCのブラウザで http://localhost:${port}/ にアクセスできます" }
  return $items + (Get-MiruneOsAdvice)
}

function Get-WslConfigStatusItem {
  $plan = Get-MiruneWslConfigPlan (Read-TextLines (Get-WslConfigPath))
  if ($plan.Changes.Count -eq 0) { return (New-CheckItem 'wslconfig' 'WSLの設定（.wslconfig）' 'ok' 'アイドルで止めない設定があります') }
  return (New-CheckItem 'wslconfig' 'WSLの設定（.wslconfig）' 'todo' ('足す項目：' + (($plan.Changes | ForEach-Object { "[$($_.Section)] $($_.Key)=$($_.Value)" }) -join '、')))
}

# --- アンインストール --------------------------------------------------------------

function New-UninstallItem([string]$Id, [string]$Title, [string]$Detail, [bool]$Required, [bool]$Irreversible) {
  [pscustomobject]@{ Id = $Id; Title = $Title; Detail = $Detail; Required = $Required; Irreversible = $Irreversible }
}

function Get-MiruneKeepAliveProcesses([string]$Distro) {
  $pat = '-d\s+' + [regex]::Escape($Distro) + '(\s|$)'
  return @(Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match $pat -and $_.CommandLine -match 'sleep\s+infinity' })
}

# 削除するものの一覧。Required（Miruneが作ったもの。必ず削除する）と、項目ごとに選ぶもの
function Get-MiruneUninstallItems {
  param([string]$Distro = 'mirune')
  $names = Get-MiruneNames $Distro
  $state = Get-MiruneState $Distro
  $items = @()
  $hasDistro = Test-MiruneDistro $Distro
  if (Get-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue) {
    $items += New-UninstallItem 'task' '起動のタスク' "タスク スケジューラの「$($names.TaskName)」" $true $false
  }
  if ((Get-MiruneKeepAliveProcesses $Distro).Count -gt 0) {
    $items += New-UninstallItem 'keepalive' 'Linuxの環境を起こしたまま保つ処理' '動いている処理を止めます' $true $false
  }
  $port = 8730
  $tsState = Get-MiruneStateValue $state 'Tailscale'
  if ($tsState -and $tsState.Port) { $port = [int]$tsState.Port }
  elseif ($hasDistro) { $st = Get-DistroStatus -Distro $Distro -User (Resolve-DistroUser $Distro); if ($st['web_port']) { $port = [int]$st['web_port'] } }
  $ts = Get-MiruneTailscale
  if ($ts.ServeProxies -contains "http://127.0.0.1:$port") {
    $items += New-UninstallItem 'tailscale' 'HTTPSで開く設定（tailscale serve）' "httpsの443 → 127.0.0.1:${port}を外します" $true $false
  }
  $cr = Get-MiruneStateValue $state 'CardReader'
  if ($cr -and $cr.BusId) {
    $items += New-UninstallItem 'card' 'カードリーダーのWSLへの受け渡し' ("USB {0}をWindowsに戻します" -f $cr.BusId) $true $false
  }
  $disk = Get-MiruneStateValue $state 'Disk'
  $allDisks = @(Get-MiruneAllDisks $state)
  $extraText = ''
  if ($allDisks.Count -gt 1) { $extraText = ('（追加したディスク{0}台を含む）' -f ($allDisks.Count - 1)) }
  if ($disk) {
    if ($disk.Kind -eq 'vhd') { $what = ("ドライブ{0}:のファイル（{1}）" -f $disk.Path.Substring(0, 1).ToUpperInvariant(), $disk.Path) } else { $what = ("ディスク（{0}）" -f $disk.Name) }
    $items += New-UninstallItem 'disk-mount' '録画用のディスクのWSLへの接続' ("{0}{1}をWSLから外します（中身はそのまま）" -f $what, $extraText) $true $false
  }
  if ($hasDistro) {
    $items += New-UninstallItem 'distro' "Linuxの環境「$Distro」" 'Miruneの本体、データベース、設定、Docker Engine、NVIDIA Container Toolkitを含むLinuxの環境をまるごと削除します' $true $true
  }
  $wc = @(Get-MiruneStateValue $state 'WslConfig' | Where-Object { $_ })
  if ($wc.Count -gt 0) {
    $items += New-UninstallItem 'wslconfig' 'WSLの設定（.wslconfig）に足した項目' (($wc | ForEach-Object { "[$($_.Section)] $($_.Key)" }) -join '、') $true $false
  }
  if (Test-Path -LiteralPath $script:ProgramDataDir) {
    $items += New-UninstallItem 'programdata' 'Miruneの記録' "$($script:ProgramDataDir)（起動のタスクのスクリプトと記録）" $true $false
  }
  # 項目ごとに選ぶもの
  if ($disk) {
    $items += New-UninstallItem 'recordings' '録画したデータ' '録画用のディスクの中の、全録の録画・変換済みの番組・残した番組・バックアップを削除します' $false $true
    $phys = @($allDisks | Where-Object { $_.Kind -eq 'physical' })
    $vhds = @($allDisks | Where-Object { $_.Kind -eq 'vhd' })
    if ($phys.Count -gt 0) {
      $items += New-UninstallItem 'disk-windows' '録画用のディスクをWindowsで利用できるように戻す' ('ディスク（{0}）の中身をすべて削除して、Windowsのディスク（NTFS）として初期化します。選ばないときは、Windowsからは使用できない形のまま残します' -f (($phys | ForEach-Object { $_.Name }) -join '、')) $false $true
    }
    if ($vhds.Count -gt 0) {
      $items += New-UninstallItem 'vhd-file' '録画用のディスクのファイル' ('作ったファイル（{0}）を削除します。中の録画もすべて消えます。ドライブのほかのファイルはそのままです' -f (($vhds | ForEach-Object { $_.Path }) -join '、')) $false $true
    }
  }
  if (Get-UsbipdPath) {
    $items += New-UninstallItem 'usbipd' 'usbipd-win' 'USBの機器をWSLに渡すソフトをアンインストールします（ほかの用途で使っていれば、そちらも使用できなくなります）' $false $false
  }
  $others = @(Get-WslDistros | Where-Object { $_ -ne $Distro })
  $wslDetail = 'WindowsのWSLをアンインストールします'
  if ($others.Count -gt 0) { $wslDetail += ('。ほかのLinuxの環境（{0}）も使用できなくなります' -f ($others -join '、')) }
  $items += New-UninstallItem 'wsl' 'WSL（WindowsでLinuxを動かす仕組み）' $wslDetail $false $true
  return $items
}

function Invoke-MiruneUninstall {
  param([string]$Distro = 'mirune', [string[]]$Selected = @())
  $names = Get-MiruneNames $Distro
  $state = Get-MiruneState $Distro
  $items = @(Get-MiruneUninstallItems -Distro $Distro)
  $do = @{}
  foreach ($i in $items) { if ($i.Required -or $Selected -contains $i.Id) { $do[$i.Id] = $true } }
  $ErrorActionPreference = 'Continue'
  function Note-Problem([string]$m) { Write-MiruneLog $m 'Warn'; $script:UninstallProblems++ }
  $script:UninstallProblems = 0

  if ($do['task']) {
    Write-MiruneLog '起動のタスク' 'Step'
    Stop-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $names.TaskName -Confirm:$false -ErrorAction SilentlyContinue
    if (Get-ScheduledTask -TaskName $names.TaskName -ErrorAction SilentlyContinue) { Note-Problem '起動のタスクを削除できませんでした。' } else { Write-MiruneLog '削除しました。' 'Ok' }
  }
  foreach ($p in Get-MiruneKeepAliveProcesses $Distro) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }

  $disk = Get-MiruneStateValue $state 'Disk'
  if ($do['recordings'] -and -not $do['disk-windows'] -and -not $do['vhd-file'] -and (Test-MiruneDistro $Distro)) {
    Write-MiruneLog '録画したデータ' 'Step'
    $r = Invoke-DistroScript -Distro $Distro -Script ("if mountpoint -q {0}; then rm -rf {0}/mirune && echo removed; else echo not-mounted; fi" -f (ConvertTo-ShQuoted $names.MountPoint))
    if (($r.Output -join ' ') -match 'removed') { Write-MiruneLog '録画用のディスクの中のMiruneのデータを削除しました。' 'Ok' }
    else { Note-Problem '録画用のディスクがマウントされていないため、録画したデータを削除できませんでした。' }
  }

  if ($do['tailscale']) {
    Write-MiruneLog 'HTTPSで開く設定（tailscale serve）' 'Step'
    $ts = Get-MiruneTailscale
    & $ts.Path serve --https=443 off 2>&1 | ForEach-Object { Write-MiruneLog ("$_".Trim()) 'Detail' }
    if ($LASTEXITCODE -eq 0) { Write-MiruneLog '外しました。' 'Ok' } else { Note-Problem 'tailscale serveの設定を外せませんでした。管理者のPowerShellでtailscale serve --https=443 offを実行してください。' }
  }

  if (Test-MiruneDistro $Distro) { $null = Invoke-Wsl -Arguments @('--terminate', $Distro) }

  if ($do['card']) {
    Write-MiruneLog 'カードリーダー' 'Step'
    $cr = Get-MiruneStateValue $state 'CardReader'
    $exe = Get-UsbipdPath
    if ($exe) {
      & $exe detach --busid $cr.BusId 2>&1 | Out-Null
      if ($cr.BoundByMirune) { & $exe unbind --busid $cr.BusId 2>&1 | Out-Null }
      Write-MiruneLog 'カードリーダーをWindowsに戻しました。' 'Ok'
    }
  }

  $allDisks = @(Get-MiruneAllDisks $state)
  if ($do['disk-mount'] -and $disk) {
    Write-MiruneLog '録画用のディスクの接続' 'Step'
    foreach ($d in $allDisks) {
      if ($d.Kind -eq 'vhd') { $r = Invoke-Wsl -Arguments @('--unmount', $d.Path) }
      else {
        $wd = Resolve-MiruneWindowsDisk $d
        if ($wd) { $r = Invoke-Wsl -Arguments @('--unmount', ('\\.\PHYSICALDRIVE{0}' -f $wd.Number)) } else { $r = [pscustomobject]@{ Code = 0; Output = @() } }
      }
      if ($r.Code -eq 0) { Write-MiruneLog 'WSLから外しました。' 'Ok' } else { Write-MiruneLog ('WSLから外せませんでした（もう外れているか、Windowsの再起動で外れます）。' + ($r.Output -join ' ')) 'Info' }
    }
  }

  if ($do['distro']) {
    Write-MiruneLog "Linuxの環境「$Distro」" 'Step'
    $loc = $null
    $reg = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue | ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DistributionName -eq $Distro }
    if ($reg) { $loc = ([string]$reg.BasePath) -replace '^\\\\\?\\', '' }
    $r = Invoke-Wsl -Arguments @('--unregister', $Distro) -Stream
    if ($r.Code -eq 0 -and -not (Test-MiruneDistro $Distro)) {
      Write-MiruneLog '削除しました。' 'Ok'
      if ($loc -and (Test-Path -LiteralPath $loc) -and $loc -like "*$Distro*") { Remove-Item -LiteralPath $loc -Recurse -Force -ErrorAction SilentlyContinue }
    } else { Note-Problem ('Linuxの環境を削除できませんでした。' + ($r.Output -join ' ')) }
  }

  if ($do['wslconfig']) {
    Write-MiruneLog 'WSLの設定（.wslconfig）' 'Step'
    $path = Get-WslConfigPath
    $lines = Read-TextLines $path
    foreach ($c in @(Get-MiruneStateValue $state 'WslConfig' | Where-Object { $_ })) {
      if ($c.Existed) { $lines = (Set-IniValue -Lines $lines -Section $c.Section -Key $c.Key -Value $c.Previous).Lines }
      else { $lines = Remove-IniValue -Lines $lines -Section $c.Section -Key $c.Key }
    }
    if (@($lines | Where-Object { $_.Trim() -ne '' -and $_ -notmatch '^\s*\[' }).Count -eq 0) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    else { Write-TextLines $path $lines }
    Write-MiruneLog 'Miruneが足した項目を戻しました（反映は次のWSLの起動から）。' 'Ok'
  }

  foreach ($d in @($allDisks | Where-Object { $_.Kind -eq 'physical' })) {
    if (-not $do['disk-windows']) { Write-MiruneLog ('録画用のディスク（{0}）は、Windowsからは使用できない形（ext4、オフライン）のまま残しました。' -f $d.Name) 'Info'; continue }
    Write-MiruneLog ('録画用のディスク（{0}）をWindowsに戻す' -f $d.Name) 'Step'
    $wd = Resolve-MiruneWindowsDisk $d
    if (-not $wd) { Note-Problem ('録画用のディスク（{0}）が見つかりません。' -f $d.Name); continue }
    try {
      Set-Disk -Number $wd.Number -IsOffline $false -ErrorAction Stop
      Set-Disk -Number $wd.Number -IsReadOnly $false -ErrorAction SilentlyContinue
      Clear-Disk -Number $wd.Number -RemoveData -RemoveOEM -Confirm:$false -ErrorAction Stop
      Initialize-Disk -Number $wd.Number -PartitionStyle GPT -ErrorAction Stop
      $part = New-Partition -DiskNumber $wd.Number -UseMaximumSize -AssignDriveLetter -ErrorAction Stop
      $null = Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel 'Data' -Confirm:$false -ErrorAction Stop
      Write-MiruneLog ("ディスク{0}をWindowsのディスク（{1}:）にしました。" -f $wd.Number, $part.DriveLetter) 'Ok'
    } catch { Note-Problem ('ディスクをWindowsに戻すことができませんでした：' + $_.Exception.Message) }
  }
  if ($do['vhd-file']) {
    foreach ($d in @($allDisks | Where-Object { $_.Kind -eq 'vhd' })) {
      Remove-Item -LiteralPath $d.Path -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $d.Path) { Note-Problem "録画用のディスクのファイル（$($d.Path)）を削除できませんでした。" } else { Write-MiruneLog "録画用のディスクのファイル（$($d.Path)）を削除しました。" 'Ok' }
    }
  }
  if ($do['usbipd']) {
    Write-MiruneLog 'usbipd-win' 'Step'
    $w = Get-Command winget.exe -ErrorAction SilentlyContinue
    if ($w) { & $w.Source uninstall --exact --id dorssel.usbipd-win --silent 2>&1 | ForEach-Object { Write-MiruneLog ("$_".Trim()) 'Detail' } }
    if (Get-UsbipdPath) { Note-Problem 'usbipd-winをアンインストールできませんでした。「設定 → アプリ」からアンインストールしてください。' } else { Write-MiruneLog 'アンインストールしました。' 'Ok' }
  }
  if ($do['wsl']) {
    Write-MiruneLog 'WSL' 'Step'
    $r = Invoke-Wsl -Arguments @('--uninstall') -Stream
    if ($r.Code -eq 0) { Write-MiruneLog 'WSLをアンインストールしました。Windowsを再起動すると終わります。' 'Ok' } else { Note-Problem 'WSLをアンインストールできませんでした。「設定 → アプリ」から「Windows Subsystem for Linux」をアンインストールしてください。' }
  }
  if ($do['programdata']) {
    $others = @(Get-ChildItem -LiteralPath $script:ProgramDataDir -Filter 'state*.json' -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $names.StateFile })
    if ($others.Count -gt 0) {
      Remove-Item -LiteralPath $names.StateFile -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $names.BootLog -Force -ErrorAction SilentlyContinue
      Write-MiruneLog 'ほかのLinuxの環境の記録があるため、このLinuxの環境の記録だけを削除しました。' 'Ok'
    } else {
      Remove-Item -LiteralPath $script:ProgramDataDir -Recurse -Force -ErrorAction SilentlyContinue
      Write-MiruneLog "$($script:ProgramDataDir)を削除しました。" 'Ok'
    }
  }
  return [pscustomobject]@{ Ok = ($script:UninstallProblems -eq 0); Problems = $script:UninstallProblems }
}
