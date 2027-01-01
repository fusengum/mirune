# Windows版のインストーラーのPowerShellの確かめ：構文、PSScriptAnalyzer、Pester。check.shがコンテナの中で動かす。
# 外している規則：Write-Host（利用者への表示に使う）、ShouldProcess（確認は画面と文字の流れで取る）、名詞の単数形と
# 動詞の一覧（関数の名前を利用者の言葉に寄せている）、位置の引数、BOM（BOMつきで保存している）、
# 空のcatch（表示や記録の失敗でインストールを止めないため、わざと握りつぶしている）
param([switch]$NoInstall)
$ErrorActionPreference = 'Stop'
$root = '/src/deploy/windows'
$bad = 0
foreach ($f in Get-ChildItem -Path $root -Recurse -Filter *.ps1) {
  $tokens = $null; $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errors)
  if ($errors) { $bad++; foreach ($e in $errors) { "PARSE {0}:{1} {2}" -f $f.Name, $e.Extent.StartLineNumber, $e.Message } }
}
"parse errors: $bad"
if (-not $NoInstall) {
  Set-PSRepository PSGallery -InstallationPolicy Trusted
  Install-Module PSScriptAnalyzer -Scope CurrentUser -Force | Out-Null
  Install-Module Pester -MinimumVersion 5.5 -Scope CurrentUser -Force -SkipPublisherCheck | Out-Null
}
Import-Module PSScriptAnalyzer
$exclude = 'PSAvoidUsingWriteHost','PSUseShouldProcessForStateChangingFunctions','PSUseSingularNouns','PSUseApprovedVerbs','PSAvoidUsingPositionalParameters','PSUseBOMForUnicodeEncodedFile','PSAvoidGlobalVars','PSAvoidUsingEmptyCatchBlock'
$rules = @(Invoke-ScriptAnalyzer -Path $root -Recurse -Severity Warning,Error -ExcludeRule $exclude)
$rules | Format-Table -AutoSize RuleName, ScriptName, Line, Message | Out-String -Width 250
"analyzer findings: $(@($rules).Count)"
Import-Module Pester -MinimumVersion 5.5
$cfg = New-PesterConfiguration
$cfg.Run.Path = "$root/tests"
$cfg.Output.Verbosity = 'Detailed'
$cfg.Run.PassThru = $true
$r = Invoke-Pester -Configuration $cfg
"pester: passed $($r.PassedCount) failed $($r.FailedCount)"
if ($bad -gt 0 -or @($rules).Count -gt 0 -or $r.FailedCount -gt 0) { exit 1 }
