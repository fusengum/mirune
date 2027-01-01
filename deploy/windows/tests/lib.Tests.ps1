# lib.ps1の判定と生成の関数の試験（Pester 5）。Windowsの機器やWSLには触れない関数だけを確かめる。
#   Invoke-Pester -Path deploy/windows/tests
# 手元にWindowsがないときは、PowerShellのコンテナで流せる（docs/design/installer.md §13）。

BeforeAll {
  if (-not $env:ProgramData) { $env:ProgramData = [IO.Path]::GetTempPath() }
  if (-not $env:LOCALAPPDATA) { $env:LOCALAPPDATA = [IO.Path]::GetTempPath() }
  . (Join-Path $PSScriptRoot '..\lib.ps1')
}

Describe 'Set-IniValue（.wslconfigとwsl.conf）' {
  It '空のファイルに節と鍵を足す' {
    $r = Set-IniValue -Lines @() -Section 'wsl2' -Key 'vmIdleTimeout' -Value '-1'
    $r.Changed | Should -BeTrue
    $r.Existed | Should -BeFalse
    $r.Lines | Should -Be @('[wsl2]', 'vmIdleTimeout=-1')
  }
  It 'ある節の終わり（次の節の前の空行の前）に足し、ほかの項目と注釈は残す' {
    $lines = @('# 手で書いた注釈', '[wsl2]', 'memory=16GB', '', '[experimental]', 'sparseVhd=true')
    $r = Set-IniValue -Lines $lines -Section 'wsl2' -Key 'vmIdleTimeout' -Value '-1'
    $r.Lines | Should -Be @('# 手で書いた注釈', '[wsl2]', 'memory=16GB', 'vmIdleTimeout=-1', '', '[experimental]', 'sparseVhd=true')
  }
  It '違う値は直し、前の値を返す。鍵の大文字小文字は区別しない' {
    $r = Set-IniValue -Lines @('[general]', 'instanceidletimeout = 15000') -Section 'general' -Key 'instanceIdleTimeout' -Value '-1'
    $r.Changed | Should -BeTrue
    $r.Existed | Should -BeTrue
    $r.Previous | Should -Be '15000'
    $r.Lines | Should -Be @('[general]', 'instanceIdleTimeout=-1')
  }
  It '同じ値なら変えない（行もそのまま）' {
    $lines = @('[wsl2]', 'vmIdleTimeout = -1')
    $r = Set-IniValue -Lines $lines -Section 'wsl2' -Key 'vmIdleTimeout' -Value '-1'
    $r.Changed | Should -BeFalse
    $r.Lines | Should -Be $lines
  }
  It 'Remove-IniValueは、その節の鍵だけを削除する' {
    $lines = @('[wsl2]', 'vmIdleTimeout=-1', 'memory=8GB', '[general]', 'vmIdleTimeout=1')
    Remove-IniValue -Lines $lines -Section 'wsl2' -Key 'vmIdleTimeout' | Should -Be @('[wsl2]', 'memory=8GB', '[general]', 'vmIdleTimeout=1')
  }
}

Describe 'Get-MiruneWslConfigPlan' {
  It 'ないときは2つ足す。済んでいれば何もしない' {
    $p = Get-MiruneWslConfigPlan @()
    @($p.Changes).Count | Should -Be 2
    (Get-IniValue -Lines $p.Lines -Section 'general' -Key 'instanceIdleTimeout') | Should -Be '-1'
    $again = Get-MiruneWslConfigPlan $p.Lines
    @($again.Changes).Count | Should -Be 0
  }
  It '求める項目がそろった .wslconfigは済みと判定する' {
    $p = Get-MiruneWslConfigPlan @('[wsl2]', 'vmIdleTimeout=-1', '', '[general]', 'instanceIdleTimeout=-1')
    @($p.Changes).Count | Should -Be 0
  }
}

Describe 'Get-MiruneNames' {
  It '既定のdistroは、固定の名前（mirune-hdd、/srv/mirune-hdd、Mirune boot）' {
    $n = Get-MiruneNames 'mirune'
    $n.Label | Should -Be 'mirune-hdd'
    $n.MountPoint | Should -Be '/srv/mirune-hdd'
    $n.TaskName | Should -Be 'Mirune boot'
    $n.StateFile | Should -Match 'state\.json$'
  }
  It 'ほかの名前のdistroは、ラベルとタスクと記録を分ける（ラベルは16文字まで）' {
    $n = Get-MiruneNames 'mirune-try'
    $n.Label | Should -Be 'mirune-try-hdd'
    $n.TaskName | Should -Be 'Mirune boot (mirune-try)'
    $n.StateFile | Should -Match 'state-mirune-try\.json$'
    (Get-MiruneNames 'mirune-very-long-name').Label.Length | Should -BeLessOrEqual 16
  }
  It '名前の形が違えば止まる' {
    { Get-MiruneNames 'bad name' } | Should -Throw
    { Get-MiruneNames '-x' } | Should -Throw
  }
}

Describe 'ConvertTo-LinuxUserName' {
  It 'Windowsのユーザー名から、Linuxで使える名前を作る' {
    ConvertTo-LinuxUserName 'Taro Yamada' | Should -Be 'taroyamada'
    ConvertTo-LinuxUserName '山田' | Should -Be 'mirune'
    ConvertTo-LinuxUserName '1user' | Should -Be 'mirune1user'
    ConvertTo-LinuxUserName 'root' | Should -Be 'mirune'
  }
}

Describe 'ConvertFrom-UsbipdState' {
  It 'カードリーダーと、共有・接続の状態を読む' {
    $json = @'
{ "Devices": [
  { "BusId": "1-3", "ClientIPAddress": null, "Description": "USB Input Device", "InstanceId": "USB\\VID_045E&PID_07B2\\5&1", "PersistedGuid": null },
  { "BusId": "1-4", "ClientIPAddress": "192.0.2.10", "Description": "Microsoft Usbccid Smartcard Reader (WUDF), Realtek USB 2.0 Card Reader", "InstanceId": "USB\\VID_0BDA&PID_0169\\2007", "PersistedGuid": "732bdcff-0000-0000-0000-000000000000" },
  { "BusId": null, "ClientIPAddress": null, "Description": "Disconnected", "InstanceId": "USB\\VID_1111&PID_2222\\x", "PersistedGuid": "x" }
] }
'@
    $d = @(ConvertFrom-UsbipdState $json)
    $d.Count | Should -Be 2
    $d[0].IsCardReader | Should -BeFalse
    $d[1].IsCardReader | Should -BeTrue
    $d[1].VidPid | Should -Be '0bda:0169'
    $d[1].Shared | Should -BeTrue
    $d[1].Attached | Should -BeTrue
  }
  It '空なら何もない' { @(ConvertFrom-UsbipdState '').Count | Should -Be 0 }
}

Describe 'ConvertFrom-TailscaleServeJson' {
  It '設定がなければ空' {
    $p = ConvertFrom-TailscaleServeJson '{}'
    @($p.Proxies).Count | Should -Be 0
    $p.Uses443 | Should -BeFalse
  }
  It 'httpsの443と行き先を読む' {
    $j = '{"TCP":{"443":{"HTTPS":true}},"Web":{"box.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3001"}}}}}'
    $p = ConvertFrom-TailscaleServeJson $j
    $p.Uses443 | Should -BeTrue
    $p.Proxies | Should -Be @('http://127.0.0.1:3001')
  }
}

Describe 'ConvertFrom-TailscaleStatusJson（Tailscaleの状態）' {
  It 'ログイン済みなら、Running、名前（末尾のドットなし）、HTTPS証明書の有無を読む' {
    $j = '{"Version":"1.80.0","BackendState":"Running","Self":{"DNSName":"box.example.ts.net.","HostName":"box"},"CertDomains":["box.example.ts.net"],"Peer":{}}'
    $s = ConvertFrom-TailscaleStatusJson $j
    $s.State | Should -Be 'Running'
    $s.Running | Should -BeTrue
    $s.DnsName | Should -Be 'box.example.ts.net'
    $s.HttpsReady | Should -BeTrue
  }
  It '未ログイン（NeedsLogin）は、Runningではない。Selfがnullでも読める' {
    $s = ConvertFrom-TailscaleStatusJson '{"BackendState":"NeedsLogin","Self":null,"CertDomains":null}'
    $s.State | Should -Be 'NeedsLogin'
    $s.Running | Should -BeFalse
    $s.DnsName | Should -BeNullOrEmpty
    $s.HttpsReady | Should -BeFalse
  }
  It 'CertDomainsが空（nullや[]）ならHTTPS証明書は無効、ほかの状態（Stopped）もRunningではない' {
    $s = ConvertFrom-TailscaleStatusJson '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."},"CertDomains":[]}'
    $s.Running | Should -BeTrue
    $s.HttpsReady | Should -BeFalse
    (ConvertFrom-TailscaleStatusJson '{"BackendState":"Running","Self":{"DNSName":"a."},"CertDomains":null}').HttpsReady | Should -BeFalse
    (ConvertFrom-TailscaleStatusJson '{"BackendState":"Stopped"}').Running | Should -BeFalse
  }
  It '空や壊れた出力は、すべて空の結果（例外にしない）' {
    foreach ($j in @('', '   ', 'not json', '{}')) {
      $s = ConvertFrom-TailscaleStatusJson $j
      $s.Running | Should -BeFalse
      $s.HttpsReady | Should -BeFalse
      $s.DnsName | Should -BeNullOrEmpty
    }
  }
  It 'tailscale.exeがなければ、Get-MiruneTailscaleStatusはすべて空の結果' {
    $s = Get-MiruneTailscaleStatus ''
    $s.Running | Should -BeFalse
    $s.State | Should -Be ''
  }
  It 'HTTPS証明書の案内は、MagicDNSとHTTPS証明書の有効化とTailscaleの管理画面を示す' {
    $h = Get-TailscaleHttpsHint
    $h | Should -Match 'MagicDNS'
    $h | Should -Match 'HTTPS証明書'
    $h | Should -Match 'https://login\.tailscale\.com/admin/dns'
  }
}

Describe 'Tailscaleのログイン（tailscale loginの出力のアドレス）' {
  It 'tailscale up / loginの出力から、ログインのアドレスを取り出す' {
    $out = "`nTo authenticate, visit:`n`n`thttps://login.tailscale.com/a/1a2b3c4d5e6f`n"
    Get-TailscaleLoginUrl $out | Should -Be 'https://login.tailscale.com/a/1a2b3c4d5e6f'
  }
  It 'アドレスがなければ$null。Tailscale以外のアドレスは取り出さない' {
    Get-TailscaleLoginUrl '' | Should -BeNullOrEmpty
    Get-TailscaleLoginUrl 'Logged in.' | Should -BeNullOrEmpty
    Get-TailscaleLoginUrl 'visit https://login.tailscale.com.evil.example/a/x' | Should -Not -Be 'https://login.tailscale.com.evil.example/a/x'
    Get-TailscaleLoginUrl 'visit https://evil.example/login.tailscale.com/a/x' | Should -BeNullOrEmpty
  }
  It '出力のファイルに出たアドレスを見つけて、覚える（動いているプロセスが書いているファイルも読める）' {
    $out = Join-Path $TestDrive 'login.out.txt'
    $err = Join-Path $TestDrive 'login.err.txt'
    $login = [pscustomobject]@{ Process = $null; OutFile = $out; ErrFile = $err; Url = $null; Started = Get-Date }
    Update-MiruneTailscaleLoginUrl $login | Should -BeNullOrEmpty
    Set-Content -LiteralPath $err -Value "To authenticate, visit:`n`thttps://login.tailscale.com/a/abc"
    Update-MiruneTailscaleLoginUrl $login | Should -Be 'https://login.tailscale.com/a/abc'
    $login.Url | Should -Be 'https://login.tailscale.com/a/abc'
  }
  Context '偽のtailscale（Linuxのシェルスクリプト）で、ログインの完了を待つ' -Skip:([Environment]::OSVersion.Platform -ne 'Unix') {
    BeforeEach {
      $script:fakeDir = Join-Path $TestDrive ('ts-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $script:fakeDir | Out-Null
      $script:fakeStatus = Join-Path $script:fakeDir 'status.json'
      $script:fakeRunning = Join-Path $script:fakeDir 'running.json'
      Set-Content -LiteralPath $script:fakeStatus -Value '{"BackendState":"NeedsLogin","Self":null,"CertDomains":null}'
      Set-Content -LiteralPath $script:fakeRunning -Value '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."},"CertDomains":["box.example.ts.net"]}'
      $script:fakeExe = Join-Path $script:fakeDir 'tailscale'
      # login：アドレスを標準エラーに出す。LOGIN_COMPLETEがあれば1秒後に接続した状態にして終わる。なければ待ち続ける
      Set-Content -LiteralPath $script:fakeExe -Value @(
        '#!/bin/sh',
        'case "$1" in',
        '  status) cat "$FAKE_TS_STATUS" ;;',
        '  login)',
        '    printf "\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n" >&2',
        '    if [ -n "$FAKE_TS_COMPLETE" ]; then sleep 1; cp "$FAKE_TS_RUNNING" "$FAKE_TS_STATUS"; exit 0; fi',
        '    sleep 60 ;;',
        'esac'
      )
      & chmod +x $script:fakeExe
      $env:FAKE_TS_STATUS = $script:fakeStatus
      $env:FAKE_TS_RUNNING = $script:fakeRunning
    }
    AfterEach {
      Remove-Item Env:\FAKE_TS_STATUS, Env:\FAKE_TS_RUNNING, Env:\FAKE_TS_COMPLETE -ErrorAction SilentlyContinue
    }
    It 'ログインのアドレスを1回だけ知らせ、Runningになったらtrueを返す' {
      $env:FAKE_TS_COMPLETE = '1'
      $seen = New-Object System.Collections.ArrayList
      $ok = Wait-MiruneTailscaleLogin -Exe $script:fakeExe -TimeoutSec 30 -PollSec 1 -OnUrl { param($u) [void]$seen.Add($u) }
      $ok | Should -BeTrue
      @($seen) | Should -Be @('https://login.tailscale.com/a/abc123')
    }
    It '上限を過ぎてもログインされなければfalseを返し、tailscale loginを止める' {
      $seen = New-Object System.Collections.ArrayList
      $ok = Wait-MiruneTailscaleLogin -Exe $script:fakeExe -TimeoutSec 3 -PollSec 1 -OnUrl { param($u) [void]$seen.Add($u) }
      $ok | Should -BeFalse
      @($seen).Count | Should -Be 1
    }
  }
}

Describe 'Get-DiskUnusableReason' {
  It '起動ディスク、Windowsのドライブ、USB、小さいディスクは使えない' {
    $base = @{ IsBoot = $false; IsSystem = $false; BusType = 'SATA'; Size = 4TB }
    Get-DiskUnusableReason -Disk ([pscustomobject]$base) | Should -BeNullOrEmpty
    $boot = [pscustomobject]@{ IsBoot = $true; IsSystem = $true; BusType = 'NVMe'; Size = 1TB }
    Get-DiskUnusableReason -Disk $boot | Should -Match '起動'
    $c = [pscustomobject]@{ IsBoot = $false; IsSystem = $false; BusType = 'NVMe'; Size = 1TB }
    Get-DiskUnusableReason -Disk $c -DriveLetters @('C', 'D') | Should -Match 'Windowsが入っている'
    $usb = [pscustomobject]@{ IsBoot = $false; IsSystem = $false; BusType = 'USB'; Size = 6TB }
    Get-DiskUnusableReason -Disk $usb | Should -Match 'USB'
    $small = [pscustomobject]@{ IsBoot = $false; IsSystem = $false; BusType = 'SATA'; Size = 32GB }
    Get-DiskUnusableReason -Disk $small | Should -Match '小さすぎ'
  }
}

Describe '録画用のディスクを、今あるドライブにファイルで作る（既定の作り方）' {
  It '最大の大きさの既定は空きの8割。Windowsのドライブは、さらに64 GBを残す。64 GBに届かなければ0' {
    Get-MiruneVhdDefaultSizeGB -FreeBytes 2000GB | Should -Be 1600
    Get-MiruneVhdDefaultSizeGB -FreeBytes 2000GB -IsSystem $true | Should -Be 1600
    Get-MiruneVhdDefaultSizeGB -FreeBytes 200GB -IsSystem $true | Should -Be 136
    Get-MiruneVhdDefaultSizeGB -FreeBytes 79GB | Should -Be 0
    Get-MiruneVhdDefaultSizeGB -FreeBytes 80GB | Should -Be 64
    Get-MiruneVhdDefaultSizeGB -FreeBytes 120GB -IsSystem $true | Should -Be 0
  }
  It '何日分入るか（地デジ1局で1日約180 GB）' {
    Get-MiruneRecordingDays 1600GB | Should -Be 8
    Get-MiruneRecordingDays 100GB | Should -Be 0
    Get-MiruneRecordingDaysText 1600GB | Should -Be '地デジ1局で約8日分'
    Get-MiruneRecordingDaysText 100GB | Should -Be '地デジ1局で1日分未満'
  }
  It 'NTFS・ReFS以外、USB、空きの足りないドライブは使えない' {
    $ok = [pscustomobject]@{ FileSystem = 'NTFS'; BusType = 'SATA'; IsSystem = $false; DefaultSizeGB = 1600 }
    Get-VolumeUnusableReason $ok | Should -BeNullOrEmpty
    Get-VolumeUnusableReason ([pscustomobject]@{ FileSystem = 'ReFS'; BusType = 'NVMe'; IsSystem = $false; DefaultSizeGB = 64 }) | Should -BeNullOrEmpty
    Get-VolumeUnusableReason ([pscustomobject]@{ FileSystem = 'exFAT'; BusType = 'SATA'; IsSystem = $false; DefaultSizeGB = 1600 }) | Should -Match 'NTFS'
    Get-VolumeUnusableReason ([pscustomobject]@{ FileSystem = 'NTFS'; BusType = 'USB'; IsSystem = $false; DefaultSizeGB = 1600 }) | Should -Match 'USB'
    Get-VolumeUnusableReason ([pscustomobject]@{ FileSystem = 'NTFS'; BusType = 'SATA'; IsSystem = $false; DefaultSizeGB = 0 }) | Should -Match '80 GB'
    Get-VolumeUnusableReason ([pscustomobject]@{ FileSystem = 'NTFS'; BusType = 'NVMe'; IsSystem = $true; DefaultSizeGB = 0 }) | Should -Match '128 GB'
  }
  It '既定で選ぶのは、Windowsのドライブ以外で空きが一番多い、使えるドライブ。なければ選ばない' {
    $c = [pscustomobject]@{ Letter = 'C'; Free = 3TB; IsSystem = $true; Usable = $true }
    $d = [pscustomobject]@{ Letter = 'D'; Free = 1TB; IsSystem = $false; Usable = $true }
    $e = [pscustomobject]@{ Letter = 'E'; Free = 2TB; IsSystem = $false; Usable = $true }
    $u = [pscustomobject]@{ Letter = 'F'; Free = 5TB; IsSystem = $false; Usable = $false }
    (Select-MiruneDefaultVolume @($c, $d, $e, $u)).Letter | Should -Be 'E'
    Select-MiruneDefaultVolume @($c, $u) | Should -BeNullOrEmpty
  }
  It 'ファイルの場所は、ドライブの直下のMiruneフォルダーに、ラベルの名前で' {
    Get-MiruneVhdPath 'd' | Should -Be 'D:\Mirune\mirune-hdd.vhdx'
    Get-MiruneVhdPath 'E' 'mirune-try' | Should -Be 'E:\Mirune\mirune-try-hdd.vhdx'
  }
  It '答えの確かめ：場所の形、一覧にないドライブ、使えないドライブ、64 GB未満、空きより大きい' {
    $vols = @(
      [pscustomobject]@{ Letter = 'D'; Free = 1TB; Usable = $true; Reason = $null },
      [pscustomobject]@{ Letter = 'F'; Free = 1TB; Usable = $false; Reason = 'USBでつないだドライブは使用できません' }
    )
    Test-MiruneVhdChoice -Path 'D:\Mirune\mirune-hdd.vhdx' -SizeGB 800 -Volumes $vols | Should -BeNullOrEmpty
    Test-MiruneVhdChoice -Path 'Mirune.vhdx' -SizeGB 800 -Volumes $vols | Should -Match '\.vhdx'
    Test-MiruneVhdChoice -Path 'G:\Mirune\x.vhdx' -SizeGB 800 -Volumes $vols | Should -Match 'ドライブG:は使用できません'
    Test-MiruneVhdChoice -Path 'F:\Mirune\x.vhdx' -SizeGB 800 -Volumes $vols | Should -Match 'USB'
    Test-MiruneVhdChoice -Path 'D:\Mirune\x.vhdx' -SizeGB 32 -Volumes $vols | Should -Match '64 GB'
    Test-MiruneVhdChoice -Path 'D:\Mirune\x.vhdx' -SizeGB 2048 -Volumes $vols | Should -Match '空き'
  }
  It 'ファイルがこれから大きくなる分に、ドライブの空きが足りないか' {
    Get-MiruneVhdShortfall -MaxBytes 1000GB -FileBytes 200GB -FreeBytes 900GB | Should -Be 0
    Get-MiruneVhdShortfall -MaxBytes 1000GB -FileBytes 200GB -FreeBytes 500GB | Should -Be 300GB
    Get-MiruneVhdShortfall -MaxBytes 100GB -FileBytes 120GB -FreeBytes 0 | Should -Be 0
  }
}

Describe 'install.shに渡す答え' {
  It '質問なし（--yes）で、置き場は録画用のディスクの下、GPUは画面の答え。チューナーとカードリーダーはいつも「なし」（チューナーPCで復号する）' {
    $a = Get-MiruneInstallerArguments -MountPoint '/srv/mirune-hdd' -Nvidia $true
    $a[0] | Should -Be '--yes'
    ($a -join ' ') | Should -Match 'RING_ROOT=/srv/mirune-hdd/mirune/ring'
    ($a -join ' ') | Should -Match 'BACKUP_ROOT=/srv/mirune-hdd/mirune/backup'
    ($a -join ' ') | Should -Match 'CARD_READER=no'
    ($a -join ' ') | Should -Not -Match 'CARD_READER=yes|CARD_REMOTE|CARD_USBIP'
    ($a -join ' ') | Should -Match 'LOCAL_TUNERS=no'
    ($a -join ' ') | Should -Match 'GPU=nvidia'
    ($a -join ' ') | Should -Match 'ASR=no'
    ((Get-MiruneInstallerArguments -MountPoint '/srv/x' -Nvidia $true -Asr $true) -join ' ') | Should -Match 'ASR=yes'
    $b = Get-MiruneInstallerArguments -MountPoint '/srv/x' -Nvidia $false -Extra @('--check')
    ($b -join ' ') | Should -Match 'CARD_READER=no'
    ($b -join ' ') | Should -Match 'GPU=none'
    $b[-1] | Should -Be '--check'
  }
  It '最後の案内は、チューナーPCの用意と、初期設定の手順2での登録を示す' {
    $h = Get-MiruneTunerPcHint
    $h | Should -Match 'install\.sh --tuner-pc'
    $h | Should -Match '手順2'
    $h | Should -Match 'カードリーダー'
  }
}

Describe '以前の版でWSLに渡したカードリーダーを戻す（Disconnect-MiruneCardReader）' {
  BeforeEach {
    $global:MiruneUsbipdCalls = @()
    Mock Get-UsbipdPath { 'usbipd-stub' }
    Mock Get-MiruneUsbDevices { @([pscustomobject]@{ BusId = '2-1'; InstanceId = 'USB\VID_0BDA&PID_0169\X'; Attached = $true }) }
    function global:usbipd-stub { $global:MiruneUsbipdCalls += , ($args -join ' ') }
  }
  AfterEach { Remove-Item function:global:usbipd-stub -ErrorAction SilentlyContinue }
  It 'Miruneがbindしたものは、detachしてunbindする。口が変わっていればInstanceIdで探し直す' {
    Disconnect-MiruneCardReader ([pscustomobject]@{ BusId = '1-4'; InstanceId = 'USB\VID_0BDA&PID_0169\X'; BoundByMirune = $true })
    $global:MiruneUsbipdCalls | Should -Be @('detach --busid 2-1', 'unbind --busid 2-1')
  }
  It 'Miruneがbindしていなければ、detachのみ' {
    Disconnect-MiruneCardReader ([pscustomobject]@{ BusId = '1-4'; InstanceId = 'other'; BoundByMirune = $false })
    $global:MiruneUsbipdCalls | Should -Be @('detach --busid 1-4')
  }
  It '記録がなければ何もしない' {
    Disconnect-MiruneCardReader $null
    Disconnect-MiruneCardReader ([pscustomobject]@{ Other = 1 })
    @($global:MiruneUsbipdCalls).Count | Should -Be 0
  }
}

Describe '小さな道具' {
  It 'ConvertTo-ShQuotedは、引用符を含む文字列もshで1つの引数にする' {
    ConvertTo-ShQuoted "it's" | Should -Be "'it'\''s'"
  }
  It 'ConvertFrom-KeyValueLinesは、鍵=値と、それ以外の行を分ける' {
    $r = ConvertFrom-KeyValueLines @('disk=sda|1', 'disk=sdb|2', 'メッセージ', 'result=ok')
    @($r.Values['disk']).Count | Should -Be 2
    $r.Values['result'] | Should -Be 'ok'
    $r.Messages | Should -Be @('メッセージ')
  }
  It 'Format-Bytes' {
    Format-Bytes 4000787030016 | Should -Be '3.6 TB'
    Format-Bytes (500GB) | Should -Be '500 GB'
  }
}

Describe '録画用のディスクの追加（docs/design/disk-wizard.md §9）' {
  It 'ラベルの頭は、最初のディスクのラベルから作り、番号を付けても16文字以内' {
    Get-MiruneExtraLabelHead 'mirune-hdd' 'ring' | Should -Be 'mirune-r'
    Get-MiruneExtraLabelHead 'mirune-hdd' 'archive' | Should -Be 'mirune-a'
    $h = Get-MiruneExtraLabelHead 'mirune-try-lon' 'archive'
    ($h + '99').Length | Should -BeLessOrEqual 16
  }
  It 'VHDXのファイルは、最初のディスクと同じフォルダーに、ラベルの名前で作る' {
    Get-MiruneExtraVhdPath 'd' 'mirune-a2' | Should -Be 'D:\Mirune\mirune-a2.vhdx'
  }
  It '起動のタスクが渡すディスクは、最初のディスクと追加したディスク' {
    $s = [pscustomobject]@{ Distro = 'mirune'; Disk = [pscustomobject]@{ Kind = 'vhd'; Path = 'D:\Mirune\mirune-hdd.vhdx' } }
    @(Get-MiruneAllDisks $s).Count | Should -Be 1
    $s | Add-Member -NotePropertyName Disks -NotePropertyValue @([pscustomobject]@{ Kind = 'physical'; Name = 'X'; Label = 'mirune-a2' })
    $all = @(Get-MiruneAllDisks $s)
    $all.Count | Should -Be 2
    $all[1].Label | Should -Be 'mirune-a2'
    @(Get-MiruneAllDisks ([pscustomobject]@{ Distro = 'mirune' })).Count | Should -Be 0
  }
}

Describe 'Invoke-MiruneWindowsState（Windows側のファイルの記録）' {
  BeforeEach {
    Mock Invoke-DistroScript { [pscustomobject]@{ Code = 0; Output = @('/mnt/c/Users/u/mirune') } }
    Mock Assert-Prepare { }
    Mock Save-MiruneState { }
  }
  It '指紋と版をstate.jsonに記録する' {
    Mock Invoke-DistroPrepare { [pscustomobject]@{ Ok = $true; Values = @{ hash = 'abc'; version = '0.12.0' }; Messages = @(); Code = 0 } }
    $state = [pscustomobject]@{ Distro = 'mirune' }
    Invoke-MiruneWindowsState -Distro 'mirune' -User 'u' -State $state -Command 'windows-update'
    $state.WindowsHost.Hash | Should -Be 'abc'
    $state.WindowsHost.Version | Should -Be '0.12.0'
    Should -Invoke Invoke-DistroPrepare -ParameterFilter { $Arguments[0] -eq 'windows-update' -and $Arguments[1] -eq '/mnt/c/Users/u/mirune' }
  }
  It '本体が古く指紋が返らないときは記録しない' {
    Mock Invoke-DistroPrepare { [pscustomobject]@{ Ok = $true; Values = @{}; Messages = @(); Code = 0 } }
    $state = [pscustomobject]@{ Distro = 'mirune' }
    Invoke-MiruneWindowsState -Distro 'mirune' -User 'u' -State $state
    $state.PSObject.Properties['WindowsHost'] | Should -BeNullOrEmpty
  }
}
