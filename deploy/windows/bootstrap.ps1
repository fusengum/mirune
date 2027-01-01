# MiruneのWindows版インストーラー。install-windows.cmd（ダブルクリック）から、管理者のPowerShellで起動する。
#   install-windows.cmd                 画面（ウィザード）でインストールする
#   install-windows.cmd -Check          いまの状態を確かめるだけ（何も変えない）
#   install-windows.cmd -NoGui          画面を出さず、質問に答えながらインストールする（文字だけ）
#   install-windows.cmd -AddDisk        インストールのあとに、録画用のディスクを追加する（文字だけ。docs/design/disk-wizard.md §9）
#   install-windows.cmd -Update         Linuxの環境の中のMiruneから、Windows側のファイルを写して、起動のタスクを登録し直す
#                                       （文字だけ。docs/design/release-update.md §11）
# Windows側の下ごしらえ（WSLのdistro、Docker Engine、録画用のディスク、起動のタスク、
# 選んだときのみtailscale serve）をして、Linuxの環境の中の deploy/install/install.sh に引き渡す。何度実行してもよい（済んだものは飛ばす）。
# 設計は docs/design/windows.md §4、手順書は docs/runbook/install-windows.md。このファイルはUTF-8（BOMつき）。
# チューナーとB-CASのカードリーダーは、このPCには接続しない。チューナーPCで復号する（docs/design/tuner-pc-decode.md §6）。
[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$NoGui,
  # Windows側のファイルの更新（docs/design/release-update.md §11）
  [switch]$Update,
  # 録画用のディスクの追加。-Purpose（ring：全録の録画先、archive：変換済みの保存先）と、-DiskNumberか-VhdPath・-VhdSizeGB
  [switch]$AddDisk,
  [ValidateSet('', 'ring', 'archive')][string]$Purpose = '',
  [string]$Distro = 'mirune',
  # 画面なしで流すときの答え。録画用のディスクは、既定で今あるドライブにファイルで作る（-VhdPath。省くと空きの多いドライブ）。
  # -DiskNumberは、空いているディスクを丸ごと使う（中身はすべて消える）
  [int]$DiskNumber = -1,
  [string]$VhdPath = '',
  [int]$VhdSizeGB = 0,
  # 以前の版の引数（カードリーダーをWSLに渡す）。今は使用しない。指定されたら、その旨を表示して続ける
  [string]$CardReader = '',
  [switch]$NoCardReader,
  [switch]$InstallUsbipd,
  [switch]$ApplyWslConfig,
  # Tailscaleのhttpsでもアクセスできるようにする（tailscale serve）。選んだときのみ設定する。未ログインなら、ログインのアドレスを出して完了を待つ
  [switch]$TailscaleServe,
  [ValidateSet('Logon', 'Startup')][string]$BootTrigger = 'Logon',
  [switch]$Yes,
  # 検証用
  [string]$RootfsPath = '',
  # distroの中のインストーラーを、前提の確認（--check）だけにする（引き渡しの確かめ用）
  [switch]$InstallerCheckOnly,
  [switch]$SkipInstaller,
  [switch]$DockerNoBridge,
  [string]$Screenshot = '',
  # install-windows.cmdが管理者の新しい窓で起こしたとき。文字だけのときは、終わったらEnterを待つ（読めるように）
  [switch]$PauseAtEnd
)

$ErrorActionPreference = 'Stop'
if ($CardReader -or $NoCardReader -or $InstallUsbipd) {
  Write-Host '-CardReader・-NoCardReader・-InstallUsbipdは、この版では使用しません（カードリーダーはチューナーPCに接続し、チューナーPCで復号します）。指定は無視して続けます。' -ForegroundColor Yellow
}
$InstallerArgs = @()
if ($InstallerCheckOnly) { $InstallerArgs = @('--check') }
. (Join-Path $PSScriptRoot 'lib.ps1')
Initialize-MiruneConsole

function Exit-Mirune([int]$Code) {
  if ($PauseAtEnd) { [void](Read-Host '終わりました。Enterキーを押すと閉じます') }
  exit $Code
}

if ($Screenshot) {
  . (Join-Path $PSScriptRoot 'gui.ps1')
  Save-MiruneWizardScreens -Distro $Distro -OutDir $Screenshot
  Exit-Mirune 0
}

if ($Check) {
  Write-Host "Miruneのインストールの状態（Linuxの環境：$Distro）。何も変えません。"
  $items = Get-MiruneInstallStatus -Distro $Distro
  foreach ($i in $items) {
    $mark = @{ ok = '済み    '; todo = 'まだ    '; fail = '要対応  '; warn = '確認    '; info = '情報    ' }[$i.Status]
    $color = @{ ok = 'Green'; todo = 'Yellow'; fail = 'Red'; warn = 'Yellow'; info = 'Gray' }[$i.Status]
    Write-Host ("  {0}{1}：{2}" -f $mark, $i.Title, $i.Detail) -ForegroundColor $color
    if ($i.Fix) { Write-Host ("          {0}" -f $i.Fix) }
  }
  $fails = @($items | Where-Object { $_.Status -eq 'fail' }).Count
  $todos = @($items | Where-Object { $_.Status -eq 'todo' }).Count
  Write-Host ''
  if ($fails -gt 0) { Write-Host "要対応が${fails}件あります。"; Exit-Mirune 1 }
  if ($todos -gt 0) { Write-Host "まだの項目が${todos}件あります。install-windows.cmdでインストールすると、済んでいないものだけを行います。"; Exit-Mirune 2 }
  Write-Host 'すべて済んでいます。'
  Exit-Mirune 0
}

# インストールの記録（%ProgramData%\Mirune\install.log）。確認だけのとき（-Check）は書かない
Initialize-MiruneProgramData
Set-MiruneLogFile (Join-Path $env:ProgramData 'Mirune\install.log')

# --- Windows側のファイルの更新（文字だけ） ---------------------------------------------------------

if ($Update) {
  if ($script:RepoRoot.StartsWith('\\')) { Write-Host 'Windowsのドライブに取得したMiruneのフォルダーから実行してください。' -ForegroundColor Red; Exit-Mirune 1 }
  if (-not (Test-MiruneDistro $Distro)) { Write-Host "Linuxの環境「$Distro」がありません。先にMiruneをインストールしてください。" -ForegroundColor Red; Exit-Mirune 1 }
  try {
    $state = Get-MiruneState $Distro
    $user = Get-MiruneStateValue $state 'User'
    if (-not $user) { $user = Resolve-DistroUser $Distro }
    Set-MiruneStateValue $state 'RepoPath' $script:RepoRoot
    Write-Host 'Windows側のファイルを更新します。録画は中断しません。' -ForegroundColor Cyan
    Invoke-MiruneWindowsState -Distro $Distro -User $user -State $state -Command 'windows-update'
    # ここからは、写した新しいファイルの関数で行う
    . (Join-Path $PSScriptRoot 'lib.ps1')
    Set-MiruneLogFile (Join-Path $env:ProgramData 'Mirune\install.log')
    $changes = @(Set-MiruneWslConfig)
    if ($changes.Count -gt 0) {
      $prev = @(Get-MiruneStateValue $state 'WslConfig')
      Set-MiruneStateValue $state 'WslConfig' (@($prev | Where-Object { $_ }) + $changes)
      Write-Host 'WSLの設定は、次にWindowsを再起動したときに反映されます。'
    }
    $null = Register-MiruneBootTask -Distro $Distro -Trigger (Get-MiruneBootTrigger $Distro)
    Save-MiruneState $state
  } catch {
    Write-Host ('止まりました：' + $_.Exception.Message) -ForegroundColor Red
    Exit-Mirune 1
  }
  Write-Host 'Windows側のファイルを更新しました。' -ForegroundColor Green
  Exit-Mirune 0
}

# --- 録画用のディスクの追加（文字だけ） -----------------------------------------------------------

if ($AddDisk) {
  function Read-AddYesNo([string]$Question) {
    if ($Yes) { return $true }
    return ((Read-Host "$Question [y/N]") -match '^(y|yes|はい)$')
  }
  Write-Host '録画用のディスクを追加します。全録は中断しません。'
  if (-not (Test-MiruneDistro $Distro)) { Write-Host "Linuxの環境「$Distro」がありません。先にMiruneをインストールしてください。" -ForegroundColor Red; Exit-Mirune 1 }
  if (-not $Purpose) {
    Write-Host '用途：'
    Write-Host '  1. 全録の録画先'
    Write-Host '  2. 変換済みの保存先（DR（放送画質）のまま残すMiruneでは、DRの保存先）'
    $Purpose = if ((Read-Host '番号を選択してください [2]') -eq '1') { 'ring' } else { 'archive' }
  }
  $names = Get-MiruneNames $Distro
  $head = Get-MiruneExtraLabelHead $names.Label $Purpose
  $choice = $null
  if ($DiskNumber -lt 0 -and -not $VhdPath -and -not $Yes) {
    Write-Host ''
    Write-Host '追加するディスクの用意のしかた：'
    Write-Host '  1. 今あるドライブに、録画用の場所を作る（中身は消えません）'
    Write-Host '  2. 空いているディスクを丸ごとMirune専用にする（中身はすべて消えます。録画に一番向いています）'
    if ((Read-Host '番号を選択してください [2]') -ne '1') { $DiskNumber = -2 }
  }
  if ($DiskNumber -ne -1) {
    $cands = @(Get-MiruneDiskCandidates)
    Write-Host ''
    Write-Host '追加するディスクの候補：'
    foreach ($d in $cands) {
      $st = if ($d.Usable) { '使用できます' } else { $d.Reason }
      Write-Host ("  {0}：{1}  {2}  ドライブ {3}  — {4}" -f $d.Number, $d.Name, (Format-Bytes $d.Size), $(if ($d.DriveLetters.Count) { $d.DriveLetters -join ',' } else { 'なし' }), $st)
    }
    if ($DiskNumber -lt 0) { $DiskNumber = [int](Read-Host '使用するディスクの番号') }
    $d = @($cands | Where-Object { $_.Number -eq $DiskNumber })
    if ($d.Count -ne 1 -or -not $d[0].Usable) { Write-Host "ディスク${DiskNumber}は使用できません。"; Exit-Mirune 1 }
    Write-Host ''
    Write-Host ("ディスク{0}（{1}、{2}）の中身は、すべて削除されます。取り消しできません。" -f $d[0].Number, $d[0].Name, (Format-Bytes $d[0].Size)) -ForegroundColor Red
    if (-not $Yes) {
      if (-not (Read-AddYesNo '削除してよいですか？')) { Write-Host '何も変更せずに終了します。'; Exit-Mirune 1 }
      if ((Read-Host 'もう一度、削除してよいディスクの番号を入力してください') -ne [string]$d[0].Number) { Write-Host '番号が一致しません。何も変更せずに終了します。'; Exit-Mirune 1 }
    }
    $choice = [pscustomobject]@{ Kind = 'physical'; Number = $d[0].Number }
  } else {
    $vols = @(Get-MiruneVolumeCandidates)
    if (-not $VhdPath) {
      foreach ($v in $vols) {
        $st = if (-not $v.Usable) { $v.Reason } elseif ($v.IsSystem) { 'Windowsのドライブ' } else { '使用できます' }
        Write-Host ("  {0}:  空き{1}（全体{2}）  — {3}" -f $v.Letter, (Format-Bytes $v.Free), (Format-Bytes $v.Size), $st)
      }
      $def = Select-MiruneDefaultVolume $vols
      $letter = if ($def) { $def.Letter } else { '' }
      if (-not $Yes) { $a = Read-Host ('ドライブの文字' + $(if ($letter) { " [$letter]" } else { '' })); if ($a) { $letter = $a.Trim().TrimEnd(':', '\').ToUpperInvariant() } }
      if (-not $letter) { Write-Host 'ファイルを置けるドライブが見つかりません。-VhdPathでファイルの場所を指定してください。'; Exit-Mirune 1 }
      # ラベルはLinuxの環境の中で決まるため、ファイル名は用途とドライブの中で重ならない名前にする
      $n = 2
      do { $VhdPath = Get-MiruneExtraVhdPath $letter ($head + $n); $n++ } while ((Test-Path -LiteralPath $VhdPath) -and $n -le 99)
    }
    if ($VhdSizeGB -le 0) {
      $vol = @($vols | Where-Object { $_.Letter -eq $VhdPath.Substring(0, 1).ToUpperInvariant() })
      if ($vol.Count) { $VhdSizeGB = $vol[0].DefaultSizeGB }
      if (-not $Yes) { $a = Read-Host ('最大の大きさ（GB）' + $(if ($VhdSizeGB -gt 0) { " [$VhdSizeGB]" } else { '' })); if ($a) { $VhdSizeGB = [int]$a } }
    }
    $err = Test-MiruneVhdChoice -Path $VhdPath -SizeGB $VhdSizeGB -Volumes $vols
    if ($err) { Write-Host $err; Exit-Mirune 1 }
    $choice = [pscustomobject]@{ Kind = 'vhd'; Path = $VhdPath; SizeGB = $VhdSizeGB }
  }
  try {
    $res = Invoke-MiruneAddDisk -Distro $Distro -Purpose $Purpose -Choice $choice
  } catch {
    Write-Host ('止まりました：' + $_.Exception.Message) -ForegroundColor Red
    Exit-Mirune 1
  }
  Write-Host ''
  Write-Host ("録画用のディスクを追加しました（Linuxの環境の中の {0}）。" -f $res.MountPoint) -ForegroundColor Green
  if (-not $res.Propagation) {
    Write-Host 'この録画サーバーでは、追加したディスクを再起動なしで認識できません。Linuxの環境の中で、次を実行してください（全録が約85秒中断します）。' -ForegroundColor Yellow
    Write-Host '  cd ~/mirune/deploy && ./update/update.sh --include-recording'
  }
  Write-Host ("設定画面の「保存先と自動削除」の「ディスクを追加」→「詳細設定（パスを入力して追加）」で、{0} を登録してください。" -f $res.ContainerPath)
  Exit-Mirune 0
}

if (-not $NoGui) {
  . (Join-Path $PSScriptRoot 'gui.ps1')
  if ($PauseAtEnd) { Hide-MiruneConsole }
  try {
    Show-MiruneInstallWizard -Distro $Distro -DockerNoBridge:$DockerNoBridge -RootfsPath $RootfsPath -InstallerArgs $InstallerArgs
  } catch {
    Show-MiruneError $_
    Exit-Mirune 1
  }
  exit 0
}

# --- 文字だけのインストール -----------------------------------------------------------------

function Read-YesNo([string]$Question, [bool]$Default) {
  if ($Yes) { return $Default }
  $hint = if ($Default) { 'Y/n' } else { 'y/N' }
  $a = Read-Host "$Question [$hint]"
  if ($a -eq '') { return $Default }
  return ($a -match '^(y|yes|はい)$')
}

Write-Host 'MiruneをWindowsにインストールします。'
Write-Host '前提の確認' -ForegroundColor Cyan
$pre = Get-MirunePrerequisites -Distro $Distro
foreach ($i in $pre) {
  Write-Host ("  {0}：{1}" -f $i.Title, $i.Detail)
  if ($i.Fix) { Write-Host ("    → {0}" -f $i.Fix) }
}
if (@($pre | Where-Object { $_.Status -eq 'fail' }).Count -gt 0) { Write-Host '足りないものがあります。上の → に従って直してから、もう一度実行してください。' -ForegroundColor Red; Exit-Mirune 1 }

$plan = @{ Distro = $Distro; RootfsPath = $RootfsPath; InstallerExtra = $InstallerArgs; SkipInstaller = [bool]$SkipInstaller; DockerNoBridge = [bool]$DockerNoBridge; BootTrigger = $BootTrigger; TailscaleServe = $false }

# WSLの設定
$wplan = Get-MiruneWslConfigPlan (Read-TextLines (Get-WslConfigPath))
if ($wplan.Changes.Count -gt 0) {
  Write-Host ''
  Write-Host 'WSLの設定（.wslconfig）に、次の項目を足します（ほかの項目は変えません）：'
  foreach ($c in $wplan.Changes) { Write-Host ("  [{0}] {1}={2}（{3}）" -f $c.Section, $c.Key, $c.Value, $c.Title) }
  $running = @(Get-WslRunningDistros)
  Write-Host 'すぐに反映するには、WSL全体を止めます（wsl --shutdown）。動いているほかのLinuxの環境とDocker Desktopも止まります。'
  if ($running.Count -gt 0) { Write-Host ('  いま動いているもの：' + ($running -join '、')) }
  Write-Host '反映しなくても、起動のタスクがLinuxの環境を起こしたまま保つので、Miruneは動きます（次のWindowsの再起動で反映されます）。'
  $plan.ApplyWslConfig = [bool]$ApplyWslConfig -or (-not $Yes -and (Read-YesNo 'いまWSL全体を止めて反映しますか？' $false))
}

# 録画用のディスク
$found = $null
$mode = $null
if (Test-MiruneDistro $Distro) { $found = Find-MiruneRecordingDisk $Distro }
if ($found -and ($found.Ready -or $found.Fstab)) {
  Write-Host '録画用のディスクは用意済みです。'
} else {
  # 作り方：1. 今あるドライブにファイルで作る（既定。中身は消えない）／2. 空いているディスクを丸ごと使う（中身はすべて消える）
  $mode = 'vhd'
  if ($DiskNumber -ge 0) { $mode = 'physical' }
  elseif (-not $VhdPath -and -not $Yes) {
    Write-Host ''
    Write-Host '録画用のディスクの用意のしかた：'
    Write-Host '  1. 今あるドライブに、録画用の場所を作る（中身は消えません）'
    Write-Host '  2. 空いているディスクを丸ごとMirune専用にする（中身はすべて消えます。録画に一番向いています）'
    $a = Read-Host '番号を選んでください [1]'
    if ($a -eq '2') { $mode = 'physical' }
  }
  if ($mode -eq 'vhd') {
    $vols = @(Get-MiruneVolumeCandidates)
    if (-not $VhdPath) {
      $def = Select-MiruneDefaultVolume $vols
      Write-Host ''
      Write-Host '録画用のディスクのファイルを置くドライブの候補（空きの多い順。日数は、空きの8割を使うときの目安。地デジ1局のDR（放送画質）は1日約180 GB）：'
      foreach ($v in $vols) {
        $state = if (-not $v.Usable) { $v.Reason } elseif ($v.IsSystem) { 'Windowsのドライブ' } else { '使用できます' }
        $days = if ($v.Usable) { Get-MiruneRecordingDaysText ([int64]$v.DefaultSizeGB * 1GB) } else { '—' }
        Write-Host ("  {0}:  {1}  空き{2}（全体{3}）  {4}  — {5}" -f $v.Letter, (Get-MiruneMediaText $v.MediaType), (Format-Bytes $v.Free), (Format-Bytes $v.Size), $days, $state)
      }
      $letter = ''
      if ($def) { $letter = $def.Letter }
      if (-not $Yes) {
        $a = Read-Host ('ドライブの文字' + $(if ($letter) { " [$letter]" } else { '' }))
        if ($a) { $letter = $a.Trim().TrimEnd(':', '\').ToUpperInvariant() }
      }
      if (-not $letter) { Write-Host '録画用のディスクのファイルを置けるドライブが見つかりません。-VhdPathでファイルの場所を指定するか、-DiskNumberでディスクを指定してください。'; Exit-Mirune 1 }
      $VhdPath = Get-MiruneVhdPath $letter $Distro
    }
    $vol = @($vols | Where-Object { $_.Letter -eq $VhdPath.Substring(0, 1).ToUpperInvariant() })
    if ($VhdSizeGB -le 0) {
      $defSize = 0
      if ($vol.Count) { $defSize = $vol[0].DefaultSizeGB }
      $VhdSizeGB = $defSize
      if (-not $Yes) {
        Write-Host '使った分だけ大きくなります。あとから最大の大きさを変えることはできないため、ここで決めてください。'
        $a = Read-Host ('最大の大きさ（GB）' + $(if ($defSize -gt 0) { " [$defSize]" } else { '' }))
        if ($a) { $VhdSizeGB = [int]$a }
      }
    }
    $err = Test-MiruneVhdChoice -Path $VhdPath -SizeGB $VhdSizeGB -Volumes $vols
    if ($err) { Write-Host $err; Exit-Mirune 1 }
    Write-Host ("ドライブ{0}:に、録画用のディスクをファイルで作ります（{1}、最大{2}。{3}）。ドライブの中身は消えません。" -f $VhdPath.Substring(0, 1).ToUpperInvariant(), $VhdPath, (Format-Bytes ([int64]$VhdSizeGB * 1GB)), (Get-MiruneRecordingDaysText ([int64]$VhdSizeGB * 1GB)))
    Write-Host '同じドライブのほかのファイルと、読み書きと空きを分け合います（ドライブの空きがなくなると、録画が止まります）。'
    $plan.Disk = @{ Kind = 'vhd'; Path = $VhdPath; SizeGB = $VhdSizeGB }
  }
}
if ($mode -eq 'physical' -and -not $plan.ContainsKey('Disk')) {
  $cands = @(Get-MiruneDiskCandidates)
  Write-Host ''
  Write-Host '録画用のディスクの候補：'
  foreach ($d in $cands) {
    $state = if ($d.Usable) { '使用できます' } else { $d.Reason }
    Write-Host ("  {0}：{1}  {2}  ドライブ {3}  使用 {4}  — {5}" -f $d.Number, $d.Name, (Format-Bytes $d.Size), $(if ($d.DriveLetters.Count) { $d.DriveLetters -join ',' } else { 'なし' }), (Format-Bytes $d.UsedBytes), $state)
  }
  if ($DiskNumber -lt 0) {
    $a = Read-Host '使うディスクの番号'
    $DiskNumber = [int]$a
  }
  if ($DiskNumber -ge 0) {
    $d = @($cands | Where-Object { $_.Number -eq $DiskNumber })
    if ($d.Count -ne 1 -or -not $d[0].Usable) { Write-Host "ディスク${DiskNumber}は使用できません。"; Exit-Mirune 1 }
    Write-Host ''
    Write-Host ("ディスク{0}（{1}、{2}）の中身は、すべて消えます。取り消しできません。" -f $d[0].Number, $d[0].Name, (Format-Bytes $d[0].Size)) -ForegroundColor Red
    if (-not $Yes) {
      if (-not (Read-YesNo '本当に消してよいですか？' $false)) { Write-Host '何も変えずに終わります。'; Exit-Mirune 1 }
      $again = Read-Host 'もう一度、消してよいディスクの番号を入力してください'
      if ($again -ne [string]$d[0].Number) { Write-Host '番号が合いません。何も変えずに終わります。'; Exit-Mirune 1 }
    }
    $plan.Disk = @{ Kind = 'physical'; Number = $d[0].Number }
  }
}

# HTTPSで開く設定（tailscale serve）。Tailscaleは任意。入っていなければ聞かない。ログイン済みなら、既定は設定する
$tsInfo = Get-MiruneTailscale
if ($tsInfo.Installed) {
  $wantServe = [bool]$TailscaleServe
  if (-not $TailscaleServe -and -not $Yes) {
    $wantServe = Read-YesNo 'Tailscaleに接続した端末（スマホ、ほかのPC）から、HTTPSでアクセスできるようにしますか？（tailscale serve）' ([bool]$tsInfo.Running)
  }
  if ($wantServe -and -not $tsInfo.Running) {
    Write-Host 'Tailscaleにログインしていないため、先にログインします。'
    $logged = Wait-MiruneTailscaleLogin -Exe $tsInfo.Path -TimeoutSec 600 -OnUrl {
      param($url)
      Write-Host 'ブラウザで次のアドレスを開き、画面の案内に従ってログインしてください。'
      Write-Host ("  {0}" -f $url)
      Write-Host 'ログインの完了待ちです…（最長10分）'
    }
    if ($logged) { $tsInfo = Get-MiruneTailscale; Write-Host 'Tailscaleにログインしました。' -ForegroundColor Green }
    else {
      Write-Host 'ログインが完了しなかったため、tailscale serveの設定は飛ばします。あとで、ログインしたうえで、管理者のPowerShellで次を実行してください。' -ForegroundColor Yellow
      Write-Host '  tailscale serve --bg --https=443 http://127.0.0.1:<ポート>'
      $wantServe = $false
    }
  }
  if ($wantServe -and -not $tsInfo.HttpsReady) {
    Write-Host ('TailscaleのHTTPS証明書が有効になっていません。' + (Get-TailscaleHttpsHint)) -ForegroundColor Yellow
    Write-Host '有効にしたあと、もう一度実行するか、インストールのあとに管理者のPowerShellでtailscale serveを設定してください。' -ForegroundColor Yellow
  }
  $plan.TailscaleServe = $wantServe
} elseif ($TailscaleServe) {
  Write-Host 'Tailscaleが入っていないため、tailscale serveは設定しません（https://tailscale.com/download からWindows版を入れてください）。' -ForegroundColor Yellow
}

Write-Host ''
if (-not (Read-YesNo 'この内容でインストールを始めますか？' $true)) { Write-Host '何も変えずに終わります。'; Exit-Mirune 1 }
$res = Invoke-MiruneInstall -Plan $plan
Write-Host ''
if (-not $res.Ok) { Write-Host ("止まりました（{0}）：{1}" -f $res.Step, $res.Message) -ForegroundColor Red; Exit-Mirune 1 }
Write-Host $res.Message -ForegroundColor Green
if ($res.Url) { Write-Host ("このPCのブラウザで {0} を開くと、初期設定が始まります。" -f $res.Url) }
if ($res.TailscaleUrl) { Write-Host ("Tailscaleに接続した端末からは {0} でアクセスできます（HTTPSなので、PWAとしてインストールできます）。" -f $res.TailscaleUrl) }
Write-Host (Get-MiruneTunerPcHint)
foreach ($a in Get-MiruneOsAdvice) { if ($a.Status -ne 'ok') { Write-Host ("  {0}：{1} {2}" -f $a.Title, $a.Detail, $a.Fix) } }
if ($res.InstallerCode -eq 2) { Exit-Mirune 2 }
Exit-Mirune 0
