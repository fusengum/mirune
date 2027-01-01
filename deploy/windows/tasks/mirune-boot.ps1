# Miruneの起動のタスクの本体。Windowsのインストーラーが %ProgramData%\Mirune に写し、タスク スケジューラに登録する
# （既定はログオン時。管理者の権限、画面に窓を出さない）。このファイルだけで動く（lib.ps1は読まない）。
#   1. 録画用のディスク（今あるドライブに作ったファイルか、丸ごと使うディスク。追加したディスクも）をWSLに渡す（wsl --mount --bare。Windowsの再起動で外れるため）
#   2. カードリーダーをWSLに渡す（usbipd attach。再起動で外れるため）。以前の版でWSLに渡した記録（state.jsonのCardReader）が
#      あるときのみ。復号はチューナーPCで行うため、今の版の導入では記録を作らず、再インストールで記録を消す（docs/design/tuner-pc-decode.md §6）
#   3. Linuxの環境を起こし、起こしたまま保つ（wsl -d <distro> -- sleep infinity。Linuxの環境は使われていないと止まるため）
#   4. HTTPSで開く設定（tailscale serve）があるか確かめる（変えない）
# Linuxの環境が止まったら（wsl --shutdownなど）、少し待って1からやり直す。記録は %ProgramData%\Mirune\boot.log。
# 設計は docs/design/windows.md §4.4。このファイルはUTF-8（BOMつき）で保存する。
param([string]$Distro = 'mirune', [switch]$Once)

$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

$dir = Join-Path $env:ProgramData 'Mirune'
if ($Distro -eq 'mirune') { $logName = 'boot.log'; $stateName = 'state.json' } else { $logName = "boot-$Distro.log"; $stateName = "state-$Distro.json" }
$log = Join-Path $dir $logName
$stateFile = Join-Path $dir $stateName

function Write-BootLog([string]$Message) {
  try {
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 1MB) { Move-Item -LiteralPath $log -Destination "$log.old" -Force }
    Add-Content -LiteralPath $log -Value ('{0} {1}' -f (Get-Date -Format 's'), $Message) -Encoding UTF8
  } catch { }
}

function Invoke-WslQuiet([string[]]$Arguments) {
  $out = & wsl.exe @Arguments 2>&1 | ForEach-Object { ("$_" -replace "`0", '').Trim() } | Where-Object { $_ -ne '' }
  [pscustomobject]@{ Code = $LASTEXITCODE; Output = (@($out) -join ' ') }
}

function Read-State {
  if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
  try { return (Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Get-Prop($Obj, [string]$Name) {
  if ($null -ne $Obj -and $null -ne $Obj.PSObject.Properties[$Name]) { return $Obj.$Name }
  return $null
}

function Mount-RecordingDisk($Disk) {
  if (-not $Disk) { return }
  if ($Disk.Kind -eq 'vhd') {
    if (-not (Test-Path -LiteralPath $Disk.Path)) { Write-BootLog "録画用のディスクのファイルが見つかりません：$($Disk.Path)"; return }
    $r = Invoke-WslQuiet @('--mount', '--vhd', $Disk.Path, '--bare')
  } else {
    $all = @(Get-Disk -ErrorAction SilentlyContinue)
    $d = @($all | Where-Object { (Get-Prop $Disk 'UniqueId') -and [string]$_.UniqueId -eq $Disk.UniqueId })
    if ($d.Count -ne 1) { $d = @($all | Where-Object { (Get-Prop $Disk 'SerialNumber') -and ([string]$_.SerialNumber).Trim() -eq $Disk.SerialNumber }) }
    if ($d.Count -ne 1) { Write-BootLog "録画用のディスクが見つかりません（$(Get-Prop $Disk 'Name')）"; return }
    if (-not $d[0].IsOffline) { Set-Disk -Number $d[0].Number -IsOffline $true -ErrorAction SilentlyContinue }
    $r = Invoke-WslQuiet @('--mount', ('\\.\PHYSICALDRIVE{0}' -f $d[0].Number), '--bare')
  }
  if ($r.Code -eq 0) { Write-BootLog '録画用のディスクをWSLに渡しました' }
  elseif ($r.Output -match 'ALREADY|既に|already') { Write-BootLog '録画用のディスクはWSLに渡っています' }
  else { Write-BootLog "録画用のディスクをWSLに渡せませんでした：$($r.Output)" }
}

function Connect-CardReader($Reader) {
  if (-not $Reader -or -not (Get-Prop $Reader 'BusId')) { return }
  $exe = Join-Path $env:ProgramFiles 'usbipd-win\usbipd.exe'
  $c = Get-Command usbipd.exe -ErrorAction SilentlyContinue
  if ($c) { $exe = $c.Source }
  if (-not (Test-Path -LiteralPath $exe)) { Write-BootLog 'usbipd-winが見つかりません'; return }
  $bus = $Reader.BusId
  # 差し込む口が変わっていれば、機器のID（InstanceId）から探し直す
  try {
    $st = (& $exe state 2>$null | Out-String) | ConvertFrom-Json
    $dev = @($st.Devices | Where-Object { $_.InstanceId -eq (Get-Prop $Reader 'InstanceId') -and $_.BusId })
    if ($dev.Count -eq 1) {
      $bus = $dev[0].BusId
      if ($dev[0].ClientIPAddress) { Write-BootLog "カードリーダー（$bus）はWSLに渡っています"; return }
    }
  } catch { }
  $out = & $exe attach --wsl $Distro --busid $bus 2>&1 | Out-String
  if ($LASTEXITCODE -eq 0) { Write-BootLog "カードリーダー（$bus）をWSLに渡しました" } else { Write-BootLog ("カードリーダー（$bus）をWSLに渡せませんでした：" + $out.Trim()) }
}

function Test-Serve($State) {
  $ts = Get-Prop $State 'Tailscale'
  if (-not $ts) { return }
  $exe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (-not (Test-Path -LiteralPath $exe)) { return }
  $s = & $exe serve status --json 2>$null | Out-String
  if ($s -match [regex]::Escape("127.0.0.1:$($ts.Port)")) { Write-BootLog "HTTPSで開く設定（tailscale serve → 127.0.0.1:$($ts.Port)）があります" }
  else { Write-BootLog "HTTPSで開く設定（tailscale serve → 127.0.0.1:$($ts.Port)）が見つかりません" }
}

Write-BootLog "起動のタスクを始めます（Linuxの環境：$Distro）"
$round = 0
while ($true) {
  $round++
  $state = Read-State
  Mount-RecordingDisk (Get-Prop $state 'Disk')
  # 追加した録画用のディスク（docs/design/disk-wizard.md §9）。Linuxの環境の中では /etc/fstab でマウントされる
  foreach ($extra in @(Get-Prop $state 'Disks')) { if ($extra) { Mount-RecordingDisk $extra } }
  Connect-CardReader (Get-Prop $state 'CardReader')
  $r = Invoke-WslQuiet @('-d', $Distro, '-u', 'root', '-e', 'true')
  if ($r.Code -ne 0) { Write-BootLog "Linuxの環境を起こせませんでした：$($r.Output)" }
  else { Write-BootLog 'Linuxの環境を起こしました' }
  if ($round -eq 1) { Test-Serve $state }
  if ($Once) { break }
  # 起こしたまま保つ。Linuxの環境が止まると戻ってくる
  & wsl.exe -d $Distro -u root -e sleep infinity 2>&1 | Out-Null
  Write-BootLog 'Linuxの環境が止まりました。30秒後に起こし直します'
  Start-Sleep -Seconds 30
}
