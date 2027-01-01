# MiruneのWindows版アンインストーラー。uninstall-windows.cmd（ダブルクリック）から、管理者のPowerShellで起動する。
#   uninstall-windows.cmd                      画面で、削除するものを選んでアンインストールする
#   uninstall-windows.cmd -Check               削除するものの一覧を出すだけ（何も変えない）
#   uninstall-windows.cmd -NoGui               画面を出さず、1つずつ確かめながらアンインストールする
#   uninstall-windows.cmd -NoGui -Yes -Remove recordings,usbipd
#                                              確かめずに、Miruneが作ったものと、指定した項目を削除する
# Miruneが作ったもの（起動のタスク、distroとその中のすべて、tailscale serveの設定、カードリーダーの受け渡し（以前の版の記録があるときのみ）、
# 録画用のディスクの接続、.wslconfigに足した項目、%ProgramData%\Mirune）は必ず削除する。録画したデータ、ディスクを
# Windowsに戻すこと（ディスクを丸ごと使ったとき）か、録画用のディスクのファイル（今あるドライブに作ったとき）、
# usbipd-win、WSLそのものは、項目ごとに選ぶ。このファイルはUTF-8（BOMつき）。
[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$NoGui,
  [string]$Distro = 'mirune',
  [string[]]$Remove = @(),
  [switch]$Yes,
  [string]$Screenshot = '',
  # install-windows.cmdが管理者の新しい窓で起こしたとき。文字だけのときは、終わったらEnterを待つ（読めるように）
  [switch]$PauseAtEnd
)

$ErrorActionPreference = 'Stop'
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

$items = @(Get-MiruneUninstallItems -Distro $Distro)
$Remove = @($Remove | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($r in $Remove) {
  if (-not (@($items | Where-Object { -not $_.Required } | ForEach-Object { $_.Id }) -contains $r)) {
    Write-Host ("知らない項目か、このPCにない項目です：{0}（選択できる項目：{1}）" -f $r, ((@($items | Where-Object { -not $_.Required }) | ForEach-Object { $_.Id }) -join ', '))
    Exit-Mirune 1
  }
}

function Show-Items {
  Write-Host "Miruneのアンインストール（Linuxの環境：$Distro）"
  Write-Host ''
  Write-Host '必ず削除するもの（Miruneが作ったもの）：'
  foreach ($i in $items | Where-Object { $_.Required }) {
    $c = 'Gray'; if ($i.Irreversible) { $c = 'Red' }
    Write-Host ("  {0}：{1}" -f $i.Title, $i.Detail) -ForegroundColor $c
  }
  Write-Host ''
  Write-Host '選んで削除するもの：'
  foreach ($i in $items | Where-Object { -not $_.Required }) {
    $mark = '残す'; if ($Remove -contains $i.Id) { $mark = '削除' }
    $c = 'Gray'; if ($i.Irreversible) { $c = 'Red' }
    Write-Host ("  [{0}] {1}（{2}）：{3}" -f $mark, $i.Title, $i.Id, $i.Detail) -ForegroundColor $c
  }
}

if ($Check) {
  Show-Items
  Write-Host ''
  Write-Host '確認だけのため、何も変えていません。'
  Exit-Mirune 0
}

if (-not $NoGui) {
  . (Join-Path $PSScriptRoot 'gui.ps1')
  Set-MiruneLogFile (Join-Path $env:TEMP 'mirune-uninstall.log')
  if ($PauseAtEnd) { Hide-MiruneConsole }
  try {
    Show-MiruneUninstallWizard -Distro $Distro
  } catch {
    Show-MiruneError $_
    Exit-Mirune 1
  }
  exit 0
}

Set-MiruneLogFile (Join-Path $env:TEMP 'mirune-uninstall.log')
Show-Items
if (-not $Yes) {
  Write-Host ''
  foreach ($i in $items | Where-Object { -not $_.Required -and $Remove -notcontains $_.Id }) {
    $verb = '削除'; if (@('usbipd', 'wsl') -contains $i.Id) { $verb = 'アンインストール' }
    $a = Read-Host ("{0}を{1}しますか？{2} [y/N]" -f $i.Title, $verb, $(if ($i.Irreversible) { '（取り消しできません）' } else { '' }))
    if ($a -match '^(y|yes|はい)$') { $Remove += $i.Id }
  }
  Write-Host ''
  Write-Host 'この操作は取り消しできません。' -ForegroundColor Red
  $a = Read-Host "続けるには、環境の名前（$Distro）を入力してください"
  if ($a -ne $Distro) { Write-Host '名前が合いません。何も変えずに終わります。'; Exit-Mirune 1 }
}
$res = Invoke-MiruneUninstall -Distro $Distro -Selected $Remove
Write-Host ''
if ($res.Ok) { Write-Host 'アンインストールが終わりました。' -ForegroundColor Green; Exit-Mirune 0 }
Write-Host ("アンインストールは終わりましたが、削除できなかったものが{0}件あります（記録：{1}）。" -f $res.Problems, (Join-Path $env:TEMP 'mirune-uninstall.log')) -ForegroundColor Yellow
Exit-Mirune 2
