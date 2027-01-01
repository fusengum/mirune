# MiruneのWindows版インストーラーとアンインストーラーの画面（ウィザード）。WPF（Windowsに標準で入っている
# Windows PowerShell 5.1と .NET Frameworkのもの）で、Windows 11の見た目（Fluent）に寄せる。部品の形（角の丸い
# ボタン・入力・カード・一覧、丸みのあるチェックとラジオ、細いスクロールバー）は、下のXAMLのリソースに自前で書く。
# 窓の背景はMica（Windows 11 22H2以降）を使い、使えなければ淡い単色。ライトとダークはWindowsの「アプリのモード」に従う。
# 中の処理はlib.ps1の関数を使う。インストールとアンインストールの処理は、画面が固まらないよう別の実行空間（runspace）で動かし、
# 記録をタイマーで画面に写す。lib.ps1を先に読み込んでおくこと。-STAで動かすこと（install-windows.cmdが付ける）。
# このファイルはUTF-8（BOMつき）で保存する。文言は利用者向け（ですます調）。docs/design/ui-wording.md の考え方で、
# 内部の名前は出さない。

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml

if (-not ('Mirune.Native' -as [type])) {
  Add-Type -Namespace Mirune -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);
[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(System.IntPtr hwnd, int attribute, ref int value, int size);
[StructLayout(LayoutKind.Sequential)] public struct Margins { public int Left; public int Right; public int Top; public int Bottom; }
[DllImport("dwmapi.dll")] public static extern int DwmExtendFrameIntoClientArea(System.IntPtr hwnd, ref Margins margins);
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
}

# 高DPI（125%、150%）でぼやけないよう、窓を作る前にDPIを自分で扱うと宣言する（Per-Monitor v2、だめならシステム）
if (-not (Test-Path variable:script:MiruneDpiSet)) {
  $script:MiruneDpiSet = $true
  try { if (-not [Mirune.Native]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][Mirune.Native]::SetProcessDPIAware() } } catch { }
}

$script:MiruneBackdrop = '未設定'

# --- 窓まわり ---------------------------------------------------------------------

# install-windows.cmdが開いた黒い窓（コンソール）を隠す。止まったときはShow-MiruneErrorが出し直す
function Hide-MiruneConsole {
  try {
    $h = [Mirune.Native]::GetConsoleWindow()
    if ($h -ne [IntPtr]::Zero) { [void][Mirune.Native]::ShowWindow($h, 0) }
  } catch { }
}

function Show-MiruneError($ErrorRecord) {
  try {
    $h = [Mirune.Native]::GetConsoleWindow()
    if ($h -ne [IntPtr]::Zero) { [void][Mirune.Native]::ShowWindow($h, 5) }
  } catch { }
  $msg = "画面を表示できませんでした。`r`n`r`n" + $ErrorRecord.Exception.Message + "`r`n`r`n文字だけで進めるには、install-windows.cmd -NoGuiを実行してください。"
  Write-Host $msg -ForegroundColor Red
  Write-Host ($ErrorRecord.ScriptStackTrace)
  try { [void][System.Windows.MessageBox]::Show($msg, 'Mirune', 'OK', 'Error') } catch { }
}

# --- 色（ライトとダーク） ------------------------------------------------------------

# Windowsの「アプリのモード」（設定 → 個人用設定 → 色）。読めなければライト
function Get-MiruneThemeMode {
  $v = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -ErrorAction SilentlyContinue
  if ($v -and $null -ne $v.PSObject.Properties['AppsUseLightTheme'] -and $v.AppsUseLightTheme -eq 0) { return 'Dark' }
  return 'Light'
}

# Windowsのアクセントカラー（ABGRのDWORD）。読めなければWindowsの既定の青
function Get-MiruneAccentRgb {
  $v = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\DWM' -ErrorAction SilentlyContinue
  if ($v -and $null -ne $v.PSObject.Properties['AccentColor']) {
    $c = [uint32]([int64]$v.AccentColor -band 0xFFFFFFFF)
    return @([int]($c -band 0xFF), [int](($c -shr 8) -band 0xFF), [int](($c -shr 16) -band 0xFF))
  }
  return @(0, 120, 212)
}

function ConvertTo-HexColor([int[]]$Rgb) { '#{0:X2}{1:X2}{2:X2}' -f [Math]::Max(0, [Math]::Min(255, $Rgb[0])), [Math]::Max(0, [Math]::Min(255, $Rgb[1])), [Math]::Max(0, [Math]::Min(255, $Rgb[2])) }

# $Rgbと$Toward（白か黒）を$Tの割合で混ぜる
function Join-Rgb([int[]]$Rgb, [int[]]$Toward, [double]$T) {
  @([int]($Rgb[0] + ($Toward[0] - $Rgb[0]) * $T), [int]($Rgb[1] + ($Toward[1] - $Rgb[1]) * $T), [int]($Rgb[2] + ($Toward[2] - $Rgb[2]) * $T))
}

# 色の表。Windows 11のFluentの色（WinUIの既定のテーマの値）に寄せる。$Modeが空ならWindowsの設定に従う
function Get-MiruneTheme([string]$Mode = '') {
  if (-not $Mode) { $Mode = Get-MiruneThemeMode }
  $a = Get-MiruneAccentRgb
  $white = @(255, 255, 255); $black = @(0, 0, 0)
  if ($Mode -eq 'Dark') {
    # ダークでは、アクセントを明るくして黒い文字を載せる（Windows 11の「アクセントLight 2」相当）
    $acc = Join-Rgb $a $white 0.45
    return @{
      Mode = 'Dark'; Accent = (ConvertTo-HexColor $acc); AccentHover = (ConvertTo-HexColor (Join-Rgb $acc $black 0.08)); AccentPressed = (ConvertTo-HexColor (Join-Rgb $acc $black 0.18)); OnAccent = '#000000'
      WindowBg = '#202020'; LayerBg = '#4D3A3A3A'; FooterBg = '#33000000'; CardBg = '#2B2B2B'; CardBorder = '#1C1C1C'
      Text = '#FFFFFF'; TextSecondary = '#C8C8C8'; TextTertiary = '#9D9D9D'; Divider = '#3A3A3A'
      ControlBg = '#2D2D2D'; ControlHover = '#323232'; ControlPressed = '#272727'; ControlBorder = '#3A3A3A'; ControlBottom = '#4C4C4C'
      ControlStrong = '#9A9A9A'; ControlAltBg = '#1E1E1E'; FocusedBg = '#1F1F1F'; SubtleHover = '#0FFFFFFF'; SubtleSelected = '#15FFFFFF'
      ScrollThumb = '#8A8A8A'; ProgressTrack = '#5A5A5A'; DisabledBg = '#28FFFFFF'; DisabledText = '#87FFFFFF'; Smoke = '#99000000'
      Ok = '#6CCB5F'; Warn = '#FCE100'; Fail = '#FF99A4'; Danger = '#E6575F'; OnDanger = '#000000'
      SuccessBg = '#393D1B'; WarningBg = '#433519'; ErrorBg = '#442726'; InfoBg = '#2D2D2D'
    }
  }
  # ライトでは、アクセントを少し暗くして白い文字を載せる（「アクセントDark 1」相当）
  $acc = Join-Rgb $a $black 0.2
  return @{
    Mode = 'Light'; Accent = (ConvertTo-HexColor $acc); AccentHover = (ConvertTo-HexColor (Join-Rgb $acc $white 0.1)); AccentPressed = (ConvertTo-HexColor (Join-Rgb $acc $white 0.2)); OnAccent = '#FFFFFF'
    WindowBg = '#F3F3F3'; LayerBg = '#B3FFFFFF'; FooterBg = '#80F3F3F3'; CardBg = '#FFFFFF'; CardBorder = '#E5E5E5'
    Text = '#1B1B1B'; TextSecondary = '#5F5F5F'; TextTertiary = '#8A8A8A'; Divider = '#E5E5E5'
    ControlBg = '#FBFBFB'; ControlHover = '#F6F6F6'; ControlPressed = '#F2F2F2'; ControlBorder = '#E5E5E5'; ControlBottom = '#C7C7C7'
    ControlStrong = '#8A8A8A'; ControlAltBg = '#F9F9F9'; FocusedBg = '#FFFFFF'; SubtleHover = '#0A000000'; SubtleSelected = '#0F000000'
    ScrollThumb = '#9A9A9A'; ProgressTrack = '#D1D1D1'; DisabledBg = '#37000000'; DisabledText = '#FFFFFF'; Smoke = '#4D000000'
    Ok = '#0F7B0F'; Warn = '#9D5D00'; Fail = '#C42B1C'; Danger = '#C42B1C'; OnDanger = '#FFFFFF'
    SuccessBg = '#DFF6DD'; WarningBg = '#FFF4CE'; ErrorBg = '#FDE7E9'; InfoBg = '#F6F6F6'
  }
}

# --- 部品の形（XAMLのリソース） ------------------------------------------------------

$script:MiruneStylesXaml = @'
<ResourceDictionary xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                    xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
  <FontFamily x:Key="UiFont">Segoe UI Variable Text, Segoe UI, Yu Gothic UI</FontFamily>
  <FontFamily x:Key="IconFont">Segoe Fluent Icons, Segoe MDL2 Assets</FontFamily>
  <FontFamily x:Key="MonoFont">Cascadia Mono, Consolas, Yu Gothic UI</FontFamily>
  %BRUSHES%

  <Style TargetType="Button">
    <Setter Property="Foreground" Value="{StaticResource Text}"/>
    <Setter Property="Background" Value="{StaticResource ControlBg}"/>
    <Setter Property="BorderBrush" Value="{StaticResource ControlBorder}"/>
    <Setter Property="BorderThickness" Value="1"/>
    <Setter Property="Padding" Value="16,5,16,6"/>
    <Setter Property="MinWidth" Value="104"/>
    <Setter Property="MinHeight" Value="32"/>
    <Setter Property="FontSize" Value="14"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="Button">
          <Border x:Name="Bd" CornerRadius="4" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                  BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}" SnapsToDevicePixels="True">
            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" RecognizesAccessKey="True"/>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource ControlHover}"/></Trigger>
            <Trigger Property="IsPressed" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource ControlPressed}"/><Setter Property="Foreground" Value="{StaticResource TextSecondary}"/></Trigger>
            <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Bd" Property="BorderBrush" Value="{StaticResource Text}"/><Setter TargetName="Bd" Property="BorderThickness" Value="2"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Bd" Property="Opacity" Value="0.45"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style x:Key="AccentButton" TargetType="Button" BasedOn="{StaticResource {x:Type Button}}">
    <Setter Property="Foreground" Value="{StaticResource OnAccent}"/>
    <Setter Property="Background" Value="{StaticResource Accent}"/>
    <Setter Property="BorderBrush" Value="{StaticResource Accent}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="Button">
          <Border x:Name="Bd" CornerRadius="4" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}"
                  BorderThickness="1" Padding="{TemplateBinding Padding}" SnapsToDevicePixels="True">
            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" RecognizesAccessKey="True"/>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource AccentHover}"/><Setter TargetName="Bd" Property="BorderBrush" Value="{StaticResource AccentHover}"/></Trigger>
            <Trigger Property="IsPressed" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource AccentPressed}"/><Setter TargetName="Bd" Property="BorderBrush" Value="{StaticResource AccentPressed}"/></Trigger>
            <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Bd" Property="BorderBrush" Value="{StaticResource Text}"/><Setter TargetName="Bd" Property="BorderThickness" Value="2"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Bd" Property="Background" Value="{StaticResource DisabledBg}"/><Setter TargetName="Bd" Property="BorderBrush" Value="{StaticResource DisabledBg}"/><Setter Property="Foreground" Value="{StaticResource DisabledText}"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style x:Key="DangerButton" TargetType="Button" BasedOn="{StaticResource AccentButton}">
    <Setter Property="Foreground" Value="{StaticResource OnDanger}"/>
    <Setter Property="Background" Value="{StaticResource Danger}"/>
    <Setter Property="BorderBrush" Value="{StaticResource Danger}"/>
  </Style>

  <Style x:Key="LinkButton" TargetType="Button">
    <Setter Property="Foreground" Value="{StaticResource Accent}"/>
    <Setter Property="FontSize" Value="14"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="Button">
          <Border x:Name="Bd" CornerRadius="4" Background="Transparent" Padding="8,4">
            <ContentPresenter/>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource SubtleHover}"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="TextBox">
    <Setter Property="Foreground" Value="{StaticResource Text}"/>
    <Setter Property="Background" Value="{StaticResource ControlBg}"/>
    <Setter Property="BorderBrush" Value="{StaticResource ControlBorder}"/>
    <Setter Property="CaretBrush" Value="{StaticResource Text}"/>
    <Setter Property="SelectionBrush" Value="{StaticResource Accent}"/>
    <Setter Property="FontSize" Value="14"/>
    <Setter Property="Padding" Value="10,5,10,6"/>
    <Setter Property="MinHeight" Value="32"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="TextBox">
          <Border x:Name="Bd" CornerRadius="4" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" SnapsToDevicePixels="True">
            <Grid>
              <ScrollViewer x:Name="PART_ContentHost" Margin="{TemplateBinding Padding}" VerticalAlignment="{TemplateBinding VerticalContentAlignment}"/>
              <Border x:Name="Line" Height="1" VerticalAlignment="Bottom" Background="{StaticResource ControlBottom}" CornerRadius="0,0,4,4" Margin="1,0,1,0"/>
            </Grid>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource ControlHover}"/></Trigger>
            <Trigger Property="IsKeyboardFocusWithin" Value="True">
              <Setter TargetName="Bd" Property="Background" Value="{StaticResource FocusedBg}"/>
              <Setter TargetName="Line" Property="Height" Value="2"/>
              <Setter TargetName="Line" Property="Background" Value="{StaticResource Accent}"/>
            </Trigger>
            <Trigger Property="IsReadOnly" Value="True"><Setter TargetName="Line" Property="Visibility" Value="Collapsed"/><Setter TargetName="Bd" Property="Background" Value="{StaticResource CardBg}"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter TargetName="Bd" Property="Opacity" Value="0.5"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="CheckBox">
    <Setter Property="Foreground" Value="{StaticResource Text}"/>
    <Setter Property="FontSize" Value="14"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="CheckBox">
          <Grid Background="Transparent">
            <Grid.ColumnDefinitions><ColumnDefinition Width="Auto"/><ColumnDefinition Width="*"/></Grid.ColumnDefinitions>
            <Border x:Name="Box" Width="20" Height="20" CornerRadius="4" VerticalAlignment="Top" Margin="0,1,0,0"
                    Background="{StaticResource ControlAltBg}" BorderBrush="{StaticResource ControlStrong}" BorderThickness="1" SnapsToDevicePixels="True">
              <Path x:Name="Mark" Data="M 4.5,10 L 8.5,14 L 15.5,6" Stroke="{StaticResource OnAccent}" StrokeThickness="1.6"
                    StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" Visibility="Collapsed" Margin="-1"/>
            </Border>
            <ContentPresenter Grid.Column="1" Margin="12,0,0,0" VerticalAlignment="Center" RecognizesAccessKey="True"/>
          </Grid>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Box" Property="Background" Value="{StaticResource ControlHover}"/></Trigger>
            <Trigger Property="IsChecked" Value="True">
              <Setter TargetName="Box" Property="Background" Value="{StaticResource Accent}"/>
              <Setter TargetName="Box" Property="BorderBrush" Value="{StaticResource Accent}"/>
              <Setter TargetName="Mark" Property="Visibility" Value="Visible"/>
            </Trigger>
            <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Box" Property="BorderBrush" Value="{StaticResource Text}"/><Setter TargetName="Box" Property="BorderThickness" Value="2"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.55"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="RadioButton">
    <Setter Property="Foreground" Value="{StaticResource Text}"/>
    <Setter Property="FontSize" Value="14"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="RadioButton">
          <Grid Background="Transparent">
            <Grid.ColumnDefinitions><ColumnDefinition Width="Auto"/><ColumnDefinition Width="*"/></Grid.ColumnDefinitions>
            <Grid Width="20" Height="20" VerticalAlignment="Top" Margin="0,1,0,0">
              <Ellipse x:Name="Outer" Fill="{StaticResource ControlAltBg}" Stroke="{StaticResource ControlStrong}" StrokeThickness="1"/>
              <Ellipse x:Name="Dot" Width="10" Height="10" Fill="{StaticResource OnAccent}" Visibility="Collapsed"/>
            </Grid>
            <ContentPresenter Grid.Column="1" Margin="12,0,0,0" VerticalAlignment="Center" RecognizesAccessKey="True"/>
          </Grid>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Outer" Property="Fill" Value="{StaticResource ControlHover}"/></Trigger>
            <Trigger Property="IsChecked" Value="True">
              <Setter TargetName="Outer" Property="Fill" Value="{StaticResource Accent}"/>
              <Setter TargetName="Outer" Property="Stroke" Value="{StaticResource Accent}"/>
              <Setter TargetName="Dot" Property="Visibility" Value="Visible"/>
            </Trigger>
            <Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="Outer" Property="StrokeThickness" Value="2"/><Setter TargetName="Outer" Property="Stroke" Value="{StaticResource Text}"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter Property="Opacity" Value="0.55"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="ListBox">
    <Setter Property="Background" Value="Transparent"/>
    <Setter Property="BorderThickness" Value="0"/>
    <Setter Property="Padding" Value="4"/>
    <Setter Property="ScrollViewer.HorizontalScrollBarVisibility" Value="Disabled"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
  </Style>
  <Style TargetType="ListBoxItem">
    <Setter Property="Foreground" Value="{StaticResource Text}"/>
    <Setter Property="Padding" Value="12,8"/>
    <Setter Property="Margin" Value="0,1"/>
    <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
    <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="ListBoxItem">
          <Border x:Name="Bd" CornerRadius="4" Background="Transparent" Padding="{TemplateBinding Padding}" SnapsToDevicePixels="True">
            <Grid>
              <Rectangle x:Name="Pill" Width="3" Height="16" RadiusX="1.5" RadiusY="1.5" Fill="{StaticResource Accent}" HorizontalAlignment="Left" Margin="-12,0,0,0" Visibility="Collapsed"/>
              <ContentPresenter/>
            </Grid>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource SubtleHover}"/></Trigger>
            <Trigger Property="IsSelected" Value="True"><Setter TargetName="Bd" Property="Background" Value="{StaticResource SubtleSelected}"/><Setter TargetName="Pill" Property="Visibility" Value="Visible"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter Property="Foreground" Value="{StaticResource TextTertiary}"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="ProgressBar">
    <Setter Property="Height" Value="4"/>
    <Setter Property="Foreground" Value="{StaticResource Accent}"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="ProgressBar">
          <Grid>
            <Border x:Name="PART_Track" Height="1" VerticalAlignment="Center" CornerRadius="0.5" Background="{StaticResource ProgressTrack}"/>
            <Border x:Name="PART_Indicator" HorizontalAlignment="Left" CornerRadius="2" Background="{TemplateBinding Foreground}"/>
          </Grid>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="ScrollBar">
    <Setter Property="Width" Value="12"/>
    <Setter Property="MinWidth" Value="12"/>
    <Setter Property="Template">
      <Setter.Value>
        <ControlTemplate TargetType="ScrollBar">
          <Grid Background="Transparent">
            <Track x:Name="PART_Track" IsDirectionReversed="True">
              <Track.Thumb>
                <Thumb>
                  <Thumb.Template>
                    <ControlTemplate TargetType="Thumb">
                      <Border CornerRadius="3" Width="6" Background="{StaticResource ScrollThumb}" Opacity="0.7"/>
                    </ControlTemplate>
                  </Thumb.Template>
                </Thumb>
              </Track.Thumb>
            </Track>
          </Grid>
        </ControlTemplate>
      </Setter.Value>
    </Setter>
  </Style>

  <Style TargetType="Hyperlink">
    <Setter Property="Foreground" Value="{StaticResource Accent}"/>
    <Setter Property="TextDecorations" Value="{x:Null}"/>
  </Style>
</ResourceDictionary>
'@

function New-MiruneResources([hashtable]$Theme) {
  $brushes = ($Theme.Keys | Where-Object { $_ -ne 'Mode' } | Sort-Object | ForEach-Object { '<SolidColorBrush x:Key="{0}" Color="{1}"/>' -f $_, $Theme[$_] }) -join "`n  "
  $xaml = $script:MiruneStylesXaml.Replace('%BRUSHES%', $brushes)
  return [System.Windows.Markup.XamlReader]::Parse($xaml)
}

# --- 小さな部品 -----------------------------------------------------------------------

function Get-Res([string]$Key) { return $script:MiruneRes[$Key] }

function ConvertTo-Thickness([string]$Text) { return (New-Object System.Windows.ThicknessConverter).ConvertFromString($Text) }

function ConvertTo-GridLength([string]$Text) { return (New-Object System.Windows.GridLengthConverter).ConvertFromString($Text) }

# 文字。Kind：Caption（12）、Body（14）、BodyStrong（14太字）、BodyLarge（18）、Subtitle（20太字）、Title（28太字）
function New-Text([string]$Text, [string]$Kind = 'Body', [string]$Brush = 'Text', [string]$Margin = '0') {
  $t = New-Object System.Windows.Controls.TextBlock
  $t.Text = $Text
  $t.TextWrapping = 'Wrap'
  $t.Margin = ConvertTo-Thickness $Margin
  switch ($Kind) {
    'Caption' { $t.FontSize = 12 }
    'BodyStrong' { $t.FontSize = 14; $t.FontWeight = 'SemiBold' }
    'BodyLarge' { $t.FontSize = 18 }
    'Subtitle' { $t.FontSize = 20; $t.FontWeight = 'SemiBold' }
    'Title' { $t.FontSize = 28; $t.FontWeight = 'SemiBold' }
    default { $t.FontSize = 14 }
  }
  $t.Foreground = Get-Res $Brush
  return $t
}

# 記号（Segoe Fluent Icons）。$Codeは文字の番号（0xE73Eなど）
function New-Glyph([int]$Code, [string]$Brush = 'Text', [double]$Size = 16) {
  $t = New-Object System.Windows.Controls.TextBlock
  $t.Text = [string][char]$Code
  $t.FontFamily = Get-Res 'IconFont'
  $t.FontSize = $Size
  $t.Foreground = Get-Res $Brush
  $t.VerticalAlignment = 'Top'
  return $t
}

function Add-Child($Panel, $Element, [string]$Margin = '') {
  if ($Margin) { $Element.Margin = ConvertTo-Thickness $Margin }
  [void]$Panel.Children.Add($Element)
  return $Element
}

function New-Stack([string]$Orientation = 'Vertical') {
  $s = New-Object System.Windows.Controls.StackPanel
  $s.Orientation = $Orientation
  return $s
}

# 角の丸いカード（Windows 11の設定アプリの行と同じ形）
function New-Card($Child, [string]$Padding = '16,12') {
  $b = New-Object System.Windows.Controls.Border
  $b.CornerRadius = New-Object System.Windows.CornerRadius(6)
  $b.Background = Get-Res 'CardBg'
  $b.BorderBrush = Get-Res 'CardBorder'
  $b.BorderThickness = ConvertTo-Thickness '1'
  $b.Padding = ConvertTo-Thickness $Padding
  $b.Child = $Child
  return $b
}

function New-Button([string]$Text, [string]$Style = '') {
  $b = New-Object System.Windows.Controls.Button
  $b.Content = $Text
  $b.HorizontalAlignment = 'Left'
  if ($Style) { $b.Style = Get-Res $Style }
  return $b
}

function New-Radio([string]$Text, [string]$Group) {
  $r = New-Object System.Windows.Controls.RadioButton
  $r.Content = (New-Text $Text)
  $r.GroupName = $Group
  return $r
}

$script:GlyphOk = 0xE73E; $script:GlyphWarn = 0xE7BA; $script:GlyphFail = 0xEA39; $script:GlyphInfo = 0xE946; $script:GlyphTodo = 0xE823

function Get-StatusGlyph([string]$Status) {
  switch ($Status) {
    'ok' { return @($script:GlyphOk, 'Ok') }
    'warn' { return @($script:GlyphWarn, 'Warn') }
    'fail' { return @($script:GlyphFail, 'Fail') }
    'todo' { return @($script:GlyphTodo, 'Warn') }
    default { return @($script:GlyphInfo, 'TextSecondary') }
  }
}

# Windows 11のInfoBar（知らせの帯）。Severity：Success / Warning / Error / Info
function New-InfoBar([string]$Severity, [string]$Text, [string]$Title = '') {
  $map = @{ Success = @('SuccessBg', $script:GlyphOk, 'Ok'); Warning = @('WarningBg', $script:GlyphWarn, 'Warn'); Error = @('ErrorBg', $script:GlyphFail, 'Fail'); Info = @('InfoBg', $script:GlyphInfo, 'Accent') }
  $m = $map[$Severity]
  $g = New-Object System.Windows.Controls.Grid
  [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength 'Auto') }))
  [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
  $icon = New-Glyph $m[1] $m[2] 16
  $icon.Margin = ConvertTo-Thickness '0,2,12,0'
  [void]$g.Children.Add($icon)
  $s = New-Stack
  if ($Title) { [void]$s.Children.Add((New-Text $Title 'BodyStrong')) }
  [void]$s.Children.Add((New-Text $Text))
  [System.Windows.Controls.Grid]::SetColumn($s, 1)
  [void]$g.Children.Add($s)
  $b = New-Card $g '16,12'
  $b.Background = Get-Res $m[0]
  return $b
}

# 項目（Title、Status、Detail、Fix）の一覧。設定アプリの行のように、1項目1枚のカードで縦に並べる
function New-CheckList([object[]]$Items) {
  $panel = New-Stack
  foreach ($i in $Items) {
    $g = New-Object System.Windows.Controls.Grid
    [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '36') }))
    [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
    $gl = Get-StatusGlyph $i.Status
    $icon = New-Glyph $gl[0] $gl[1] 16
    $icon.Margin = ConvertTo-Thickness '0,2,0,0'
    [void]$g.Children.Add($icon)
    $s = New-Stack
    [void]$s.Children.Add((New-Text $i.Title 'Body'))
    if ($i.Detail) { [void]$s.Children.Add((New-Text $i.Detail 'Caption' 'TextSecondary' '0,2,0,0')) }
    if ($i.Fix) { [void]$s.Children.Add((New-Text $i.Fix 'Caption' 'Accent' '0,4,0,0')) }
    [System.Windows.Controls.Grid]::SetColumn($s, 1)
    [void]$g.Children.Add($s)
    Add-Child $panel (New-Card $g '16,12') '0,0,0,4' | Out-Null
  }
  return $panel
}

# 一覧（カードの中のListBox。見出しなし）。戻り値：@{ Card; List }
function New-ItemList([double]$MaxHeight = 300) {
  $lb = New-Object System.Windows.Controls.ListBox
  $lb.MaxHeight = $MaxHeight
  return @{ Card = (New-Card $lb '0'); List = $lb }
}

# 2段の行（設定アプリの一覧と同じ形）：上に名前、下に補足、右に状態
function New-TwoLineRow([string]$Title, [string]$Caption, [string]$Status, $Tag, [string]$StatusBrush = 'TextSecondary', [switch]$Strong, [switch]$Disabled) {
  $it = New-Object System.Windows.Controls.ListBoxItem
  $g = New-Object System.Windows.Controls.Grid
  [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
  [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength 'Auto') }))
  $main = 'Text'; $sub = 'TextSecondary'
  if ($Disabled) { $main = 'TextTertiary'; $sub = 'TextTertiary'; $StatusBrush = 'TextTertiary'; $it.IsEnabled = $false }
  $kind = 'Body'
  if ($Strong) { $kind = 'BodyStrong' }
  $st = New-Stack
  [void]$st.Children.Add((New-Text $Title $kind $main))
  if ($Caption) { [void]$st.Children.Add((New-Text $Caption 'Caption' $sub '0,2,0,0')) }
  [void]$g.Children.Add($st)
  if ($Status) {
    $t = New-Text $Status 'Caption' $StatusBrush '16,2,0,0'
    $t.MaxWidth = 260
    $t.TextAlignment = 'Right'
    [System.Windows.Controls.Grid]::SetColumn($t, 1)
    [void]$g.Children.Add($t)
  }
  $it.Content = $g
  $it.Tag = $Tag
  return $it
}

# 見出し（節の名前）
function New-SectionHeader([string]$Text) { return (New-Text $Text 'BodyStrong' 'Text' '0,8,0,8') }

# アプリのアイコン（青の角丸の地に、番組表の帯で組んだM）。Webの apps/web/src/app/icon.svg と同じ絵・同じ色で、
# Windowsのアクセントカラーやテーマには合わせない。左上の印と、窓・タスクバーのアイコン（Window.Icon）に使う
$script:AppIconXaml = @'
<DrawingImage xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation">
  <DrawingImage.Drawing>
    <DrawingGroup>
      <GeometryDrawing Brush="#2563EB" Geometry="M113,0 H399 A113,113 0 0 1 512,113 V399 A113,113 0 0 1 399,512 H113 A113,113 0 0 1 0,399 V113 A113,113 0 0 1 113,0 Z"/>
      <GeometryDrawing Brush="#FFFFFF"><GeometryDrawing.Geometry><RectangleGeometry Rect="118,140,76,232" RadiusX="22" RadiusY="22"/></GeometryDrawing.Geometry></GeometryDrawing>
      <GeometryDrawing Brush="#C9D8FA"><GeometryDrawing.Geometry><RectangleGeometry Rect="218,218,76,154" RadiusX="22" RadiusY="22"/></GeometryDrawing.Geometry></GeometryDrawing>
      <GeometryDrawing Brush="#FFFFFF"><GeometryDrawing.Geometry><RectangleGeometry Rect="318,140,76,232" RadiusX="22" RadiusY="22"/></GeometryDrawing.Geometry></GeometryDrawing>
      <GeometryDrawing Brush="#E0A800"><GeometryDrawing.Geometry><RectangleGeometry Rect="218,140,76,56" RadiusX="22" RadiusY="22"/></GeometryDrawing.Geometry></GeometryDrawing>
    </DrawingGroup>
  </DrawingImage.Drawing>
</DrawingImage>
'@

function New-MiruneAppIcon {
  $img = [System.Windows.Markup.XamlReader]::Parse($script:AppIconXaml)
  $img.Freeze()
  return $img
}

# --- 窓の骨組み ---------------------------------------------------------------------

$script:WindowXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Width="1000" Height="700" MinWidth="880" MinHeight="600" WindowStartupLocation="CenterScreen"
        UseLayoutRounding="True" SnapsToDevicePixels="True" TextOptions.TextFormattingMode="Ideal">
  <Grid x:Name="Root">
    <Grid.ColumnDefinitions>
      <ColumnDefinition Width="248"/>
      <ColumnDefinition Width="*"/>
    </Grid.ColumnDefinitions>
    <DockPanel Grid.Column="0" Margin="16,20,12,16" LastChildFill="True">
      <StackPanel DockPanel.Dock="Top" Orientation="Horizontal" Margin="8,4,0,28">
        <Image x:Name="AppIcon" Width="28" Height="28"/>
        <StackPanel Margin="12,0,0,0" VerticalAlignment="Center">
          <TextBlock x:Name="AppName" Text="Mirune" FontSize="14" FontWeight="SemiBold"/>
          <TextBlock x:Name="AppSub" FontSize="12"/>
        </StackPanel>
      </StackPanel>
      <StackPanel x:Name="Steps"/>
    </DockPanel>
    <Border Grid.Column="1" x:Name="Layer" BorderThickness="1,1,0,0" CornerRadius="8,0,0,0">
      <Grid>
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
          <RowDefinition Height="Auto"/>
        </Grid.RowDefinitions>
        <StackPanel Margin="40,32,40,12">
          <TextBlock x:Name="Head" FontSize="28" FontWeight="SemiBold" TextWrapping="Wrap"/>
          <TextBlock x:Name="Sub" FontSize="14" Margin="0,8,0,0" TextWrapping="Wrap"/>
        </StackPanel>
        <ScrollViewer Grid.Row="1" x:Name="Scroll" VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Disabled" Padding="40,8,28,24">
          <Grid x:Name="Host" Margin="0,0,12,0"/>
        </ScrollViewer>
        <Border Grid.Row="2" x:Name="Footer" BorderThickness="0,1,0,0" Padding="24,18" CornerRadius="0">
          <StackPanel Orientation="Horizontal" HorizontalAlignment="Right">
            <Button x:Name="Back" Content="戻る" Margin="0,0,8,0"/>
            <Button x:Name="Next" Content="次へ" Margin="0,0,8,0" MinWidth="120"/>
            <Button x:Name="Cancel" Content="キャンセル"/>
          </StackPanel>
        </Border>
      </Grid>
    </Border>
    <Grid x:Name="Overlay" Grid.ColumnSpan="2" Visibility="Collapsed">
      <Border x:Name="DialogCard" HorizontalAlignment="Center" VerticalAlignment="Center" Width="480" CornerRadius="8" BorderThickness="1">
        <Grid>
          <Grid.RowDefinitions><RowDefinition Height="Auto"/><RowDefinition Height="Auto"/></Grid.RowDefinitions>
          <StackPanel x:Name="DialogBody" Margin="24,24,24,24"/>
          <Border Grid.Row="1" x:Name="DialogFooter" BorderThickness="0,1,0,0" CornerRadius="0,0,8,8" Padding="24">
            <Grid x:Name="DialogButtons">
              <Grid.ColumnDefinitions><ColumnDefinition Width="*"/><ColumnDefinition Width="8"/><ColumnDefinition Width="*"/></Grid.ColumnDefinitions>
            </Grid>
          </Border>
        </Grid>
      </Border>
    </Grid>
  </Grid>
</Window>
'@

# 窓を作る。戻り値は部品の表（Window、Root、StepItems、Head、Sub、Host、Scroll、Back、Next、Cancel、Overlayなど）
function New-WizardWindow([string]$Title, [string]$Subtitle, [string[]]$Steps, [string]$ThemeMode = '') {
  $theme = Get-MiruneTheme $ThemeMode
  $script:MiruneRes = New-MiruneResources $theme
  $win = [System.Windows.Markup.XamlReader]::Parse($script:WindowXaml)
  $win.Resources = $script:MiruneRes
  $win.Title = $Title
  $win.FontFamily = Get-Res 'UiFont'
  $win.Foreground = Get-Res 'Text'
  $win.Background = Get-Res 'WindowBg'
  $n = @{}
  foreach ($name in @('Root', 'Steps', 'AppIcon', 'AppName', 'AppSub', 'Layer', 'Head', 'Sub', 'Scroll', 'Host', 'Footer', 'Back', 'Next', 'Cancel', 'Overlay', 'DialogCard', 'DialogBody', 'DialogFooter', 'DialogButtons')) {
    $n[$name] = $win.FindName($name)
  }
  $n.Root.Background = Get-Res 'WindowBg'
  $icon = New-MiruneAppIcon
  $n.AppIcon.Source = $icon
  $win.Icon = $icon
  $n.AppSub.Text = $Subtitle
  $n.AppSub.Foreground = Get-Res 'TextSecondary'
  $n.Layer.Background = Get-Res 'LayerBg'
  $n.Layer.BorderBrush = Get-Res 'CardBorder'
  $n.Sub.Foreground = Get-Res 'TextSecondary'
  $n.Footer.Background = Get-Res 'FooterBg'
  $n.Footer.BorderBrush = Get-Res 'Divider'
  $n.Next.Style = Get-Res 'AccentButton'
  $n.Overlay.Background = Get-Res 'Smoke'
  $n.DialogCard.Background = Get-Res 'CardBg'
  $n.DialogCard.BorderBrush = Get-Res 'CardBorder'
  $n.DialogFooter.Background = Get-Res 'WindowBg'
  $n.DialogFooter.BorderBrush = Get-Res 'Divider'

  $items = @()
  foreach ($s in $Steps) {
    $b = New-Object System.Windows.Controls.Border
    $b.CornerRadius = New-Object System.Windows.CornerRadius(4)
    $b.Padding = ConvertTo-Thickness '12,9'
    $b.Margin = ConvertTo-Thickness '0,1'
    $g = New-Object System.Windows.Controls.Grid
    [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '28') }))
    [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
    $pill = New-Object System.Windows.Shapes.Rectangle
    $pill.Width = 3; $pill.Height = 16; $pill.RadiusX = 1.5; $pill.RadiusY = 1.5
    $pill.Fill = Get-Res 'Accent'
    $pill.HorizontalAlignment = 'Left'
    $pill.Margin = ConvertTo-Thickness '-12,0,0,0'
    [void]$g.Children.Add($pill)
    $glyph = New-Glyph $script:GlyphOk 'Accent' 12
    $glyph.VerticalAlignment = 'Center'
    [void]$g.Children.Add($glyph)
    $t = New-Text $s 'Body'
    [System.Windows.Controls.Grid]::SetColumn($t, 1)
    [void]$g.Children.Add($t)
    $b.Child = $g
    [void]$n.Steps.Children.Add($b)
    $items += @{ Border = $b; Pill = $pill; Glyph = $glyph; Text = $t }
  }
  $n.Window = $win
  $n.StepItems = $items
  $n.Theme = $theme
  $win.Add_SourceInitialized({ Enable-MiruneBackdrop $script:Wiz })
  return $n
}

# Mica（Windows 11 22H2以降）と、ダークのときの暗いタイトル バー。使えなければ淡い単色のまま
function Enable-MiruneBackdrop($W) {
  try {
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($W.Window)).Handle
    $dark = [int]($W.Theme.Mode -eq 'Dark')
    [void][Mirune.Native]::DwmSetWindowAttribute($hwnd, 20, [ref]$dark, 4)
    if ([Environment]::OSVersion.Version.Build -lt 22621) { $script:MiruneBackdrop = '単色（Windowsのビルドが古いため）'; return }
    $type = 2
    $hr = [Mirune.Native]::DwmSetWindowAttribute($hwnd, 38, [ref]$type, 4)
    if ($hr -ne 0) { $script:MiruneBackdrop = ('単色（Micaを設定できませんでした：0x{0:X8}）' -f $hr); return }
    $m = New-Object Mirune.Native+Margins
    $m.Left = -1; $m.Right = -1; $m.Top = -1; $m.Bottom = -1
    [void][Mirune.Native]::DwmExtendFrameIntoClientArea($hwnd, [ref]$m)
    $src = [System.Windows.Interop.HwndSource]::FromHwnd($hwnd)
    $src.CompositionTarget.BackgroundColor = [System.Windows.Media.Colors]::Transparent
    $W.Window.Background = [System.Windows.Media.Brushes]::Transparent
    $W.Root.Background = [System.Windows.Media.Brushes]::Transparent
    $script:MiruneBackdrop = 'Mica'
  } catch { $script:MiruneBackdrop = '単色（' + $_.Exception.Message + '）' }
}

# 手順の一覧と見出しを切り替え、中身を空にする。$Fill：中身を窓の高さいっぱいに広げる（記録の欄があるページ）
function Set-WizardStep($W, [int]$Index, [string]$Head, [string]$Sub, [switch]$Fill) {
  for ($i = 0; $i -lt $W.StepItems.Count; $i++) {
    $s = $W.StepItems[$i]
    $s.Pill.Visibility = 'Collapsed'
    $s.Border.Background = [System.Windows.Media.Brushes]::Transparent
    $s.Text.FontWeight = 'Normal'
    if ($i -lt $Index) { $s.Glyph.Visibility = 'Visible'; $s.Text.Foreground = Get-Res 'Text' }
    elseif ($i -eq $Index) { $s.Glyph.Visibility = 'Hidden'; $s.Pill.Visibility = 'Visible'; $s.Border.Background = Get-Res 'SubtleSelected'; $s.Text.FontWeight = 'SemiBold'; $s.Text.Foreground = Get-Res 'Text' }
    else { $s.Glyph.Visibility = 'Hidden'; $s.Text.Foreground = Get-Res 'TextSecondary' }
  }
  $W.Head.Text = $Head
  $W.Sub.Text = $Sub
  $W.Host.Children.Clear()
  $W.Scroll.ScrollToTop()
  if ($Fill) {
    $W.Scroll.VerticalScrollBarVisibility = 'Disabled'
    $W.Content = New-Object System.Windows.Controls.DockPanel
    $W.Content.LastChildFill = $true
  } else {
    $W.Scroll.VerticalScrollBarVisibility = 'Auto'
    $W.Content = New-Stack
    $W.Content.MaxWidth = 860
    $W.Content.HorizontalAlignment = 'Left'
  }
  [void]$W.Host.Children.Add($W.Content)
}

# 窓の中に重ねて出す確認（Windows 11のContentDialogの形）。$Expectedを渡すと、その文字の入力を求める。
# -NoWaitは見た目の確かめ用（出したまま戻る）
function Show-FluentDialog {
  param($W, [string]$Title, [string]$Message, [string]$Primary = 'OK', [string]$Secondary = '', [switch]$Danger, [string]$Expected = '', [switch]$NoWait)
  $W.DialogBody.Children.Clear()
  $W.DialogButtons.Children.Clear()
  [void]$W.DialogBody.Children.Add((New-Text $Title 'Subtitle' 'Text' '0,0,0,12'))
  [void]$W.DialogBody.Children.Add((New-Text $Message 'Body'))
  $tb = $null
  if ($Expected) {
    $tb = New-Object System.Windows.Controls.TextBox
    $tb.Margin = ConvertTo-Thickness '0,16,0,0'
    [void]$W.DialogBody.Children.Add($tb)
  }
  $p = New-Button $Primary 'AccentButton'
  if ($Danger) { $p.Style = Get-Res 'DangerButton' }
  $p.HorizontalAlignment = 'Stretch'
  $state = @{ Result = $false; Frame = $null }
  $p.Tag = $state
  if ($Secondary) {
    $s = New-Button $Secondary
    $s.HorizontalAlignment = 'Stretch'
    $s.Tag = $state
    [System.Windows.Controls.Grid]::SetColumn($p, 0)
    [System.Windows.Controls.Grid]::SetColumn($s, 2)
    [void]$W.DialogButtons.Children.Add($s)
    $s.Add_Click({ $st = $this.Tag; $st.Result = $false; if ($st.Frame) { $st.Frame.Continue = $false } })
    $s.IsDefault = $false
  } else {
    [System.Windows.Controls.Grid]::SetColumnSpan($p, 3)
  }
  [void]$W.DialogButtons.Children.Add($p)
  $p.Add_Click({ $st = $this.Tag; $st.Result = $true; if ($st.Frame) { $st.Frame.Continue = $false } })
  if ($tb) {
    $p.IsEnabled = $false
    $tb.Tag = @{ Button = $p; Expected = $Expected }
    $tb.Add_TextChanged({ $t = $this.Tag; $t.Button.IsEnabled = ($this.Text.Trim() -eq $t.Expected) })
  }
  $W.Overlay.Visibility = 'Visible'
  if ($NoWait) { return $null }
  if ($tb) { [void]$tb.Focus() } elseif ($Secondary) { [void]$s.Focus() } else { [void]$p.Focus() }
  $state.Frame = New-Object System.Windows.Threading.DispatcherFrame
  [System.Windows.Threading.Dispatcher]::PushFrame($state.Frame)
  $W.Overlay.Visibility = 'Collapsed'
  return $state.Result
}

function Show-FluentNotice($W, [string]$Message) { [void](Show-FluentDialog -W $W -Title 'Mirune' -Message $Message -Primary 'OK') }

# 別の実行空間で$Bodyを動かす。記録は$Queueに入る。戻り値：@{ PowerShell; Handle; Queue }
function Start-MiruneBackground([scriptblock]$Body, [hashtable]$Arguments) {
  $queue = New-Object 'System.Collections.Concurrent.ConcurrentQueue[object]'
  $rs = [runspacefactory]::CreateRunspace()
  $rs.ApartmentState = 'STA'
  $rs.Open()
  $ps = [powershell]::Create()
  $ps.Runspace = $rs
  $lib = Join-Path $script:WindowsDir 'lib.ps1'
  $logFile = $script:LogFile
  $null = $ps.AddScript({
      param($Lib, $Queue, $LogFile, $BodyText, $Arguments)
      $ErrorActionPreference = 'Stop'
      . $Lib
      Initialize-MiruneConsole
      Set-MiruneLogFile $LogFile
      $q = $Queue
      Set-MiruneLogSink ({ param($Level, $Message) $q.Enqueue(@($Level, $Message)) }.GetNewClosure())
      $body = [scriptblock]::Create($BodyText)
      & $body $Arguments
    }).AddArgument($lib).AddArgument($queue).AddArgument($logFile).AddArgument($Body.ToString()).AddArgument($Arguments)
  $handle = $ps.BeginInvoke()
  return @{ PowerShell = $ps; Handle = $handle; Queue = $queue }
}

# 記録の1行を、画面の記録の欄に足す
function Add-GuiLogLine($Box, [string]$Level, [string]$Message) {
  $prefix = switch ($Level) { 'Step' { $(if ($Box.Text.Length) { "`r`n■ " } else { '■ ' }) } 'Ok' { '  ✓ ' } 'Warn' { '  ! ' } 'Error' { '  × ' } 'Detail' { '      ' } default { '  ' } }
  $Box.AppendText($prefix + $Message + "`r`n")
  $Box.ScrollToEnd()
}

# 進み具合と記録の欄（インストール・アンインストールのページ）。$W.UIにBar、Now、Logを置く
function Add-ProgressArea($W, [int]$Maximum, [string]$NowText) {
  $ui = $W.UI
  $top = New-Stack
  [System.Windows.Controls.DockPanel]::SetDock($top, 'Top')
  $ui.Now = New-Text $NowText 'BodyStrong' 'Text' '0,0,0,12'
  [void]$top.Children.Add($ui.Now)
  $ui.Bar = New-Object System.Windows.Controls.ProgressBar
  $ui.Bar.Maximum = $Maximum
  $ui.Bar.Margin = ConvertTo-Thickness '0,0,0,20'
  [void]$top.Children.Add($ui.Bar)
  [void]$W.Content.Children.Add($top)
  $ui.Log = New-Object System.Windows.Controls.TextBox
  $ui.Log.IsReadOnly = $true
  $ui.Log.TextWrapping = 'Wrap'
  $ui.Log.AcceptsReturn = $true
  $ui.Log.VerticalScrollBarVisibility = 'Auto'
  $ui.Log.VerticalContentAlignment = 'Top'
  $ui.Log.FontSize = 12
  $ui.Log.Padding = ConvertTo-Thickness '12,10'
  $ui.Log.BorderBrush = Get-Res 'CardBorder'
  [void]$W.Content.Children.Add($ui.Log)
}

function Set-WaitCursor($W, [bool]$On) {
  if ($On) { $W.Window.Cursor = [System.Windows.Input.Cursors]::Wait } else { $W.Window.Cursor = $null }
}

# 時間のかかる処理（前提の確認など）を、画面を描いたあとで動かす
function Invoke-AfterRender($W, [scriptblock]$Action) {
  $W.Window.Dispatcher.Invoke([Action] {}, [System.Windows.Threading.DispatcherPriority]::Background)
  & $Action
}

# 録画用のディスクの画面：選んだ作り方の一覧と入力だけを出す（もう一方は説明の1行のみ）
function Set-DiskModeView($Ui) {
  if ($Ui.DiskMode -eq 'physical') { $Ui.VDetail.Visibility = 'Collapsed'; $Ui.DDetail.Visibility = 'Visible' }
  else { $Ui.VDetail.Visibility = 'Visible'; $Ui.DDetail.Visibility = 'Collapsed' }
}

function Update-VhdDaysText($Ui) {
  if ($Ui.VhdSize -gt 0) { $Ui.Days.Text = Get-MiruneRecordingDaysText ([int64]$Ui.VhdSize * 1GB) } else { $Ui.Days.Text = '' }
}

# --- インストールのウィザード --------------------------------------------------------------

# ブラウザで開くアドレスのリンク（大きめの文字）
function New-LinkBlock([string]$Url, [double]$FontSize = 20, [string]$Margin = '0') {
  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.FontSize = $FontSize
  $tb.FontWeight = 'SemiBold'
  $tb.Margin = ConvertTo-Thickness $Margin
  $link = New-Object System.Windows.Documents.Hyperlink
  $link.NavigateUri = [Uri]$Url
  [void]$link.Inlines.Add($Url)
  $link.Add_RequestNavigate({ Start-Process $_.Uri.AbsoluteUri })
  [void]$tb.Inlines.Add($link)
  return $tb
}

# 「Tailscaleにログイン」を押したとき：tailscale loginを始め、2秒ごとにログインの完了を確認する（上限10分）。
# ログインのアドレスは、見つかったらブラウザで開き、画面にも出す。完了したら（HTTPS証明書も有効なら）自動で次へ進む
function Start-MiruneGuiTailscaleLogin {
  $w = $script:Wiz; $ui = $w.UI
  if ($ui.TsLogin -or $ui.Sample -or -not $ui.Ts -or -not $ui.Ts.Path) { return }
  try { $ui.TsLogin = Start-MiruneTailscaleLogin $ui.Ts.Path }
  catch {
    Show-FluentNotice $w ("Tailscaleのログインを開始できませんでした。タスクバーのTailscaleのアイコンからログインしてください。`r`n" + $_.Exception.Message)
    return
  }
  $ui.TsOpened = $false
  $timer = New-Object System.Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromSeconds(2)
  $timer.Add_Tick({
      $w = $script:Wiz; $ui = $w.UI
      $login = $ui.TsLogin
      if (-not $login) { $ui.TsTimer.Stop(); return }
      $url = Update-MiruneTailscaleLoginUrl $login
      $found = $false
      if ($url -and -not $ui.TsOpened) {
        $ui.TsOpened = $true
        $found = $true
        try { Start-Process $url } catch { }
      }
      $now = Get-MiruneTailscaleStatus $ui.Ts.Path
      $expired = (((Get-Date) - $login.Started).TotalSeconds -gt 600)
      if ($now.Running -or $expired) {
        $ui.TsTimer.Stop()
        Stop-MiruneTailscaleLogin $login
        $ui.TsLogin = $null
        $ui.Prereq = $null
        if ($ui.Page -ne 1) { return }
        & $w.Pages[1]
        if (-not $now.Running) {
          Show-FluentNotice $w 'Tailscaleのログインが完了しませんでした。もう一度「Tailscaleにログイン」を押すか、上のチェックを外してください。'
        } elseif ($w.Next.IsEnabled -and $ui.Ts.HttpsReady) {
          $w.Next.RaiseEvent((New-Object System.Windows.RoutedEventArgs([System.Windows.Controls.Primitives.ButtonBase]::ClickEvent)))
        }
        return
      }
      if ($found -and $ui.Page -eq 1) { & $w.Pages[1] }
    })
  $ui.TsTimer = $timer
  $timer.Start()
}

function Show-MiruneInstallWizard {
  param([string]$Distro = 'mirune', [switch]$DockerNoBridge, [string]$RootfsPath = '', [string[]]$InstallerArgs = @(), [switch]$ScreenshotMode, [hashtable]$Sample = $null, [string]$Theme = '')
  $steps = @('ようこそ', '前提の確認', 'WSLの設定', '録画用のディスク', 'チューナーPC', '内容の確認', 'インストール', '完了')
  $w = New-WizardWindow 'Miruneのインストール' 'インストール' $steps $Theme
  $ui = @{
    Page = 0; Distro = $Distro; Prereq = $null; WslPlan = $null; Running = @(); ApplyWsl = $false
    Disks = $null; Volumes = $null; Found = $null; DiskMode = 'vhd'; DiskNumber = -1; VhdLetter = ''; VhdPath = ''; VhdSize = 0; DiskConfirmed = $false
    PrevCard = $false; Job = $null; Result = $null; Timer = $null; StepCount = 0; ForceClose = $false
    DockerNoBridge = [bool]$DockerNoBridge; RootfsPath = $RootfsPath; InstallerArgs = $InstallerArgs; Sample = $Sample
    Ts = $null; TailscaleServe = $null; TsLogin = $null; TsTimer = $null; TsOpened = $false
  }
  # 以前の版でWSLに渡したカードリーダーの記録（インストールのときにWindowsに戻す）
  if (-not $Sample) { $ui.PrevCard = [bool](Get-MiruneStateValue (Get-MiruneState $Distro) 'CardReader') }
  $w.UI = $ui
  $script:Wiz = $w
  $pages = @{}
  $w.Pages = $pages
  $pages[0] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 0 'MiruneをこのPCにインストールします' 'テレビ番組の全録を、このPCで動かします。'
    $c = $w.Content
    Add-Child $c (New-Text 'このインストーラーは、次のことを順に行います。途中で止まっても、もう一度実行すれば続きから進めます。') '0,0,0,16' | Out-Null
    $list = @(
      @(0xE9D9, '前提の確認', 'Windows 11、仮想化、NVIDIAのドライバ（Tailscaleは任意）'),
      @(0xE7F8, 'Mirune用のLinuxの環境', "WSL（WindowsでLinuxを動かす仕組み）の中に、Mirune用の環境「$($ui.Distro)」を作ります"),
      @(0xEDA2, '録画用のディスク', '録画用のディスクを用意します（今あるドライブに作るか、空いているディスクを丸ごと使います）'),
      @(0xE7F4, 'チューナーPC', 'チューナーとB-CASのカードリーダーは、別のLinuxのマシン（チューナーPC）に接続します。このPCには接続しません'),
      @(0xE896, 'インストール', '起動の設定をして、Miruneをインストールします（30分ほどかかります）')
    )
    foreach ($l in $list) {
      $g = New-Object System.Windows.Controls.Grid
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '40') }))
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
      $ic = New-Glyph $l[0] 'Accent' 18
      $ic.Margin = ConvertTo-Thickness '0,2,0,0'
      [void]$g.Children.Add($ic)
      $s = New-Stack
      [void]$s.Children.Add((New-Text $l[1] 'Body'))
      [void]$s.Children.Add((New-Text $l[2] 'Caption' 'TextSecondary' '0,2,0,0'))
      [System.Windows.Controls.Grid]::SetColumn($s, 1)
      [void]$g.Children.Add($s)
      Add-Child $c (New-Card $g) '0,0,0,4' | Out-Null
    }
    Add-Child $c (New-InfoBar 'Info' 'チューナーは、このPCではなく、ネットワークの別のマシン（Mirakurunまたはmirakc）から受け取ります。このPCに直接つないだUSBやPCIeのチューナーは使用できません。') '0,16,0,12' | Out-Null
    Add-Child $c (New-Text '手順書：docs\runbook\install-windows.md' 'Caption' 'TextSecondary') | Out-Null
  }
  $pages[1] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 1 '前提の確認' '足りないものがあれば、理由と入れ方を下に出します。直したら「もう一度確認」を押してください。'
    $c = $w.Content
    if (-not $ui.Prereq) {
      Set-WaitCursor $w $true
      if ($ui.Sample) { $ui.Prereq = $ui.Sample.Prereq; $ui.Ts = $ui.Sample.Tailscale }
      else { $ui.Prereq = @(Get-MirunePrerequisites -Distro $ui.Distro); $ui.Ts = Get-MiruneTailscale }
      Set-WaitCursor $w $false
    }
    $fails = @($ui.Prereq | Where-Object { $_.Status -eq 'fail' }).Count
    if ($fails -gt 0) { Add-Child $c (New-InfoBar 'Error' "足りないものが${fails}件あります。直すと「次へ」を押せます。") '0,0,0,16' | Out-Null }
    Add-Child $c (New-CheckList $ui.Prereq) | Out-Null
    $again = New-Button 'もう一度確認'
    $again.Add_Click({ $script:Wiz.UI.Prereq = $null; & $script:Wiz.Pages[1] })
    Add-Child $c $again '0,12,0,0' | Out-Null

    # HTTPSで開く設定（tailscale serve）。Tailscaleは任意：このPCのブラウザでは、なくても開ける。
    # 選んでいてログインしていなければ、「Tailscaleにログイン」を出し、完了を待って自動で次へ進む
    $ts = $ui.Ts
    $blocked = $false
    Add-Child $c (New-SectionHeader 'HTTPSで開く設定（任意）') | Out-Null
    Add-Child $c (New-Text 'このPCのブラウザでは、Tailscaleなしでアクセスできます。Tailscaleに接続したスマホやほかのPCから、HTTPSでアクセスできるようにするときは、tailscale serveを設定します。' 'Caption' 'TextSecondary' '0,0,0,8') | Out-Null
    if (-not $ts -or -not $ts.Installed) {
      $ui.TailscaleServe = $false
      Add-Child $c (New-Text 'Tailscaleが入っていないため、設定しません。' 'Caption' 'TextSecondary') | Out-Null
    } else {
      if ($null -eq $ui.TailscaleServe) { $ui.TailscaleServe = [bool]$ts.Running }
      $cb = New-Object System.Windows.Controls.CheckBox
      $cb.Content = New-Text 'Tailscaleのhttpsでもアクセスできるようにする（tailscale serve）'
      $cb.IsChecked = [bool]$ui.TailscaleServe
      $cb.Add_Click({
          $wz = $script:Wiz
          $wz.UI.TailscaleServe = [bool]$this.IsChecked
          if (-not $wz.UI.TailscaleServe -and $wz.UI.TsLogin) {
            $wz.UI.TsTimer.Stop()
            Stop-MiruneTailscaleLogin $wz.UI.TsLogin
            $wz.UI.TsLogin = $null
          }
          & $wz.Pages[1]
        })
      Add-Child $c $cb '0,0,0,4' | Out-Null
      if ($ui.TailscaleServe -and -not $ts.Running) {
        $blocked = $true
        if ($ui.TsLogin) {
          Add-Child $c (New-InfoBar 'Info' 'ブラウザでTailscaleにログインしてください。ログインが完了すると、自動で次へ進みます。' 'ログインの完了待ちです…') '0,8,0,0' | Out-Null
          if ($ui.TsLogin.Url) { Add-Child $c (New-LinkBlock $ui.TsLogin.Url 14 '0,8,0,0') | Out-Null }
        } else {
          Add-Child $c (New-InfoBar 'Warning' 'Tailscaleにログインしていません。ログインすると、次へ進めます。ログインしない場合は、上のチェックを外してください。') '0,8,0,8' | Out-Null
          $login = New-Button 'Tailscaleにログイン' 'AccentButton'
          $login.Add_Click({ Start-MiruneGuiTailscaleLogin; & $script:Wiz.Pages[1] })
          Add-Child $c $login | Out-Null
        }
      } elseif ($ui.TailscaleServe -and -not $ts.HttpsReady) {
        $hint = (Get-TailscaleHttpsHint) + '有効にしたあと、「もう一度確認」を押してください。このまま進むと、HTTPSの設定は飛ばします（あとから、管理者のPowerShellでtailscale serveを設定できます）。'
        Add-Child $c (New-InfoBar 'Warning' $hint 'TailscaleのHTTPS証明書が有効になっていません') '0,8,0,0' | Out-Null
      }
    }
    $w.Next.IsEnabled = ($fails -eq 0 -and -not $blocked)
  }
  $pages[2] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 2 'WSLの設定' 'Miruneが止まらないように、WSLの設定（.wslconfig）に項目を足します。ほかの項目は変えません。'
    $c = $w.Content
    if (-not $ui.WslPlan) {
      if ($ui.Sample) { $ui.WslPlan = $ui.Sample.WslPlan; $ui.Running = $ui.Sample.Running }
      else { $ui.WslPlan = Get-MiruneWslConfigPlan (Read-TextLines (Get-WslConfigPath)); $ui.Running = @(Get-WslRunningDistros) }
    }
    if ($ui.WslPlan.Changes.Count -eq 0) {
      Add-Child $c (New-InfoBar 'Success' 'このまま「次へ」を押してください。' '設定は済んでいます') | Out-Null
      return
    }
    Add-Child $c (New-SectionHeader '足す項目') | Out-Null
    foreach ($ch in $ui.WslPlan.Changes) {
      $s = New-Stack
      [void]$s.Children.Add((New-Text $ch.Title 'Body'))
      [void]$s.Children.Add((New-Text ("[{0}] {1}={2}" -f $ch.Section, $ch.Key, $ch.Value) 'Caption' 'TextSecondary' '0,2,0,0'))
      Add-Child $c (New-Card $s) '0,0,0,4' | Out-Null
    }
    $msg = '設定をすぐに反映するには、WSL全体をいったん止めます。動いているほかのLinuxの環境とDocker Desktopも止まり、それらで動いているものは止まります。'
    if ($ui.Running.Count -gt 0) { $msg += "`r`nいま動いているもの：" + ($ui.Running -join '、') }
    Add-Child $c (New-InfoBar 'Warning' $msg) '0,16,0,16' | Out-Null
    $cb = New-Object System.Windows.Controls.CheckBox
    $cb.Content = New-Text 'いまWSL全体を止めて反映する（ほかのLinuxの環境も止まることに同意します）'
    $cb.IsChecked = $ui.ApplyWsl
    $cb.Add_Click({ $script:Wiz.UI.ApplyWsl = [bool]$this.IsChecked })
    Add-Child $c $cb '0,0,0,8' | Out-Null
    Add-Child $c (New-Text '反映しなくても、Miruneは動きます（起動の設定がLinuxの環境を起こしたまま保ちます）。設定は次にWindowsを再起動したときに反映されます。' 'Caption' 'TextSecondary' '32,0,0,0') | Out-Null
  }
  $pages[3] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 3 '録画用のディスク' '全録の録画を置く場所を選びます。今あるドライブに作るか、空いているディスクを丸ごと使います。'
    $c = $w.Content
    if ($null -eq $ui.Disks) {
      Set-WaitCursor $w $true
      if ($ui.Sample) { $ui.Disks = $ui.Sample.Disks; $ui.Volumes = $ui.Sample.Volumes; $ui.Found = $ui.Sample.Found }
      else {
        $ui.Disks = @(Get-MiruneDiskCandidates)
        $ui.Volumes = @(Get-MiruneVolumeCandidates)
        if (Test-MiruneDistro $ui.Distro) { $ui.Found = Find-MiruneRecordingDisk $ui.Distro } else { $ui.Found = $null }
      }
      Set-WaitCursor $w $false
    }
    if ($ui.Found -and ($ui.Found.Ready -or $ui.Found.Fstab)) {
      $what = '用意済みです。'
      if ($ui.Found.Kind -eq 'physical') { $what = ("ディスク{0}（{1}、{2}）を使っています。" -f $ui.Found.Number, $ui.Found.Name, (Format-Bytes $ui.Found.Size)) }
      elseif ($ui.Found.Kind -eq 'vhd') { $what = ("ドライブ{0}:のファイル（{1}）を使っています。" -f $ui.Found.VhdPath.Substring(0, 1).ToUpperInvariant(), $ui.Found.VhdPath) }
      Add-Child $c (New-InfoBar 'Success' $what '録画用のディスクは用意済みです') | Out-Null
      $ui.DiskMode = 'existing'
      return
    }
    # 1つ目（既定）：今あるドライブに、録画用のディスクをファイルで作る。ドライブの中身は消えない
    if (-not $ui.VhdPath) {
      $def = Select-MiruneDefaultVolume $ui.Volumes
      if ($def) { $ui.VhdLetter = $def.Letter; $ui.VhdPath = Get-MiruneVhdPath $def.Letter $ui.Distro; $ui.VhdSize = $def.DefaultSizeGB }
    }
    $rbVhd = New-Radio '今あるドライブに、録画用の場所を作る（中身は消えません）' 'disk'
    Add-Child $c $rbVhd '0,0,0,2' | Out-Null
    Add-Child $c (New-Text 'ドライブの中に、録画用のディスクを1つのファイルとして作ります。ドライブにあるファイルはそのままです。' 'Caption' 'TextSecondary' '32,0,0,8') | Out-Null
    $vDetail = New-Stack
    Add-Child $c $vDetail '32,0,0,0' | Out-Null
    $vt = New-ItemList 168
    foreach ($v in @($ui.Volumes)) {
      if (-not $v) { continue }
      $state = '使用できます'; $brush = 'Ok'
      if (-not $v.Usable) { $state = $v.Reason; $brush = 'TextSecondary' }
      elseif ($v.IsSystem) { $state = 'Windowsのドライブ'; $brush = 'TextSecondary' }
      $name = 'ドライブ{0}:' -f $v.Letter
      if ($v.Label) { $name += '　' + $v.Label }
      $cap = '{0}　・　空き{1}（全体{2}）' -f (Get-MiruneMediaText $v.MediaType), (Format-Bytes $v.Free), (Format-Bytes $v.Size)
      if ($v.Usable) { $cap += '　・　' + (Get-MiruneRecordingDaysText ([int64]$v.DefaultSizeGB * 1GB)) }
      $it = New-TwoLineRow $name $cap $state $v $brush -Disabled:(-not $v.Usable)
      [void]$vt.List.Items.Add($it)
      if ($v.Letter -eq $ui.VhdLetter -and $v.Usable) { $vt.List.SelectedItem = $it }
    }
    Add-Child $vDetail $vt.Card '0,0,0,4' | Out-Null
    $vHint = New-Text '' 'Caption' 'Warn' '0,4,0,0'
    if ($ui.VhdLetter -and @($ui.Volumes | Where-Object { $_.Letter -eq $ui.VhdLetter -and $_.IsSystem }).Count) { $vHint.Text = 'Windowsと同じドライブです。録画の書き込みで、Windowsの動作が遅くなることがあります。' }
    Add-Child $vDetail $vHint | Out-Null
    $form = New-Object System.Windows.Controls.Grid
    [void]$form.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '112') }))
    [void]$form.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
    [void]$form.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength 'Auto') }))
    [void]$form.RowDefinitions.Add((New-Object System.Windows.Controls.RowDefinition))
    [void]$form.RowDefinitions.Add((New-Object System.Windows.Controls.RowDefinition))
    $l1 = New-Text 'ファイルの場所' 'Body' 'Text' '0,6,0,0'
    [void]$form.Children.Add($l1)
    $tbPath = New-Object System.Windows.Controls.TextBox
    $tbPath.Text = $ui.VhdPath
    $tbPath.Add_TextChanged({ $script:Wiz.UI.VhdPath = $this.Text })
    [System.Windows.Controls.Grid]::SetColumn($tbPath, 1)
    [void]$form.Children.Add($tbPath)
    $browse = New-Button '選ぶ…'
    $browse.Margin = ConvertTo-Thickness '8,0,0,0'
    [System.Windows.Controls.Grid]::SetColumn($browse, 2)
    [void]$form.Children.Add($browse)
    $browse.Add_Click({
        $u = $script:Wiz.UI
        $sf = New-Object Microsoft.Win32.SaveFileDialog
        $sf.Filter = '録画用のディスクのファイル (*.vhdx)|*.vhdx'; $sf.FileName = [IO.Path]::GetFileName($u.TbPath.Text)
        if ($sf.ShowDialog($script:Wiz.Window)) { $u.TbPath.Text = $sf.FileName; $u.RbVhd.IsChecked = $true }
      })
    $l2 = New-Text '最大の大きさ' 'Body' 'Text' '0,14,0,0'
    [System.Windows.Controls.Grid]::SetRow($l2, 1)
    [void]$form.Children.Add($l2)
    # 狭い窓では、日数の目安を次の行に送る
    $sizeRow = New-Object System.Windows.Controls.WrapPanel
    $sizeRow.Margin = ConvertTo-Thickness '0,8,0,0'
    $num = New-Object System.Windows.Controls.TextBox
    $num.Width = 96
    if ($ui.VhdSize -gt 0) { $num.Text = [string]$ui.VhdSize }
    [void]$sizeRow.Children.Add($num)
    [void]$sizeRow.Children.Add((New-Text 'GB' 'Body' 'Text' '8,6,0,0'))
    $days = New-Text '' 'Body' 'TextSecondary' '16,6,0,0'
    [void]$sizeRow.Children.Add($days)
    [System.Windows.Controls.Grid]::SetRow($sizeRow, 1)
    [System.Windows.Controls.Grid]::SetColumn($sizeRow, 1)
    [void]$form.Children.Add($sizeRow)
    Add-Child $vDetail (New-Card $form '16,10') '0,4,0,6' | Out-Null
    Add-Child $vDetail (New-Text '日数は、地デジ1局のDR（放送画質）を1日約180 GBとした目安です（一覧は空きの8割を使うとき）。使った分だけ大きくなるため、最初からこの大きさの空きを使うわけではありません。あとから最大の大きさを変えることはできないため、ここで決めてください。同じドライブのほかのファイルと、読み書きと空きを分け合います（ドライブの空きがなくなると、録画が止まります）。' 'Caption' 'TextSecondary' '0,0,0,0') | Out-Null
    $ui.TbPath = $tbPath; $ui.TbSize = $num; $ui.Days = $days; $ui.VHint = $vHint; $ui.RbVhd = $rbVhd; $ui.VDetail = $vDetail
    Update-VhdDaysText $ui
    $num.Add_TextChanged({
        $u = $script:Wiz.UI
        $n = 0
        if ([int]::TryParse($this.Text, [ref]$n) -and $n -gt 0) { $u.VhdSize = $n } else { $u.VhdSize = 0 }
        Update-VhdDaysText $u
      })
    $vt.List.Add_SelectionChanged({
        $u = $script:Wiz.UI
        if (-not $this.SelectedItem) { return }
        $v = $this.SelectedItem.Tag
        $u.VhdLetter = $v.Letter
        $u.TbPath.Text = Get-MiruneVhdPath $v.Letter $u.Distro
        $u.TbSize.Text = [string]$v.DefaultSizeGB
        $u.RbVhd.IsChecked = $true
        if ($v.IsSystem) { $u.VHint.Text = 'Windowsと同じドライブです。録画の書き込みで、Windowsの動作が遅くなることがあります。' } else { $u.VHint.Text = '' }
      })

    # 2つ目：空いているディスクを丸ごと渡す。中身はすべて消える
    $rbDisk = New-Radio '空いているディスクを丸ごとMirune専用にする（中身はすべて消えます）' 'disk'
    Add-Child $c $rbDisk '0,16,0,2' | Out-Null
    Add-Child $c (New-Text '録画に一番向いている方法です（ほかのファイルと読み書きを分け合いません）。選んだディスクは、Windowsからは見えなくなります。' 'Caption' 'TextSecondary' '32,0,0,8') | Out-Null
    $dDetail = New-Stack
    Add-Child $c $dDetail '32,0,0,0' | Out-Null
    $ui.DDetail = $dDetail
    $t = New-ItemList 320
    foreach ($d in $ui.Disks) {
      $state = if (-not $d.Usable) { $d.Reason } elseif ($d.UsedBytes -gt 0) { '使用できます（データあり）' } else { '使用できます' }
      $brush = 'TextSecondary'
      if ($d.Usable -and $d.UsedBytes -gt 0) { $brush = 'Warn' } elseif ($d.Usable) { $brush = 'Ok' }
      $letters = if ($d.DriveLetters.Count) { 'ドライブ ' + ($d.DriveLetters -join ',') + ':' } else { 'ドライブなし' }
      $cap = '{0}　・　{1}　・　使用 {2}' -f (Format-Bytes $d.Size), $letters, (Format-Bytes $d.UsedBytes)
      $it = New-TwoLineRow ('ディスク{0}　{1}' -f $d.Number, $d.Name) $cap $state $d $brush -Disabled:(-not $d.Usable)
      [void]$t.List.Items.Add($it)
      if ($d.Number -eq $ui.DiskNumber -and $d.Usable) { $t.List.SelectedItem = $it }
    }
    Add-Child $dDetail $t.Card '0,0,0,8' | Out-Null
    $hint = New-Text '' 'Caption' 'Fail' '0,0,0,0'
    Add-Child $dDetail $hint | Out-Null
    $ui.Hint = $hint; $ui.RbDisk = $rbDisk
    $t.List.Add_SelectionChanged({
        $u = $script:Wiz.UI
        if (-not $this.SelectedItem) { return }
        $d = $this.SelectedItem.Tag
        $u.DiskNumber = $d.Number; $u.DiskConfirmed = $false; $u.RbDisk.IsChecked = $true; $u.Hint.Text = ''
        if ($d.UsedBytes -gt 0) { $u.Hint.Text = ("このディスクには{0}のデータがあります（ドライブ{1}）。すべて消えます。" -f (Format-Bytes $d.UsedBytes), ($d.DriveLetters -join ',')) }
      })
    if ($ui.DiskMode -eq 'physical') { $rbDisk.IsChecked = $true } else { $rbVhd.IsChecked = $true }
    Set-DiskModeView $ui
    $rbDisk.Add_Checked({ $u = $script:Wiz.UI; $u.DiskMode = 'physical'; Set-DiskModeView $u })
    $rbVhd.Add_Checked({ $u = $script:Wiz.UI; $u.DiskMode = 'vhd'; Set-DiskModeView $u })
  }
  $pages[4] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 4 'チューナーPC' 'このPCには、チューナーもB-CASのカードリーダーも接続しません。'
    $c = $w.Content
    $s = New-Stack
    [void]$s.Children.Add((New-Text 'Windowsで動くMiruneは、チューナーのある別のLinuxのマシン（チューナーPC）から放送を受信します。放送の復号もチューナーPCで行うため、B-CASのカードリーダーはチューナーPCに接続します。' 'Body' 'Text' '0,0,0,12'))
    [void]$s.Children.Add((New-Text 'チューナーPCの用意' 'BodyStrong' 'Text' '0,0,0,4'))
    [void]$s.Children.Add((New-Text 'チューナーとカードリーダーを接続したLinuxのマシンで、Miruneのリポジトリの ./deploy/install/install.sh --tuner-pc を実行します（手順書 docs\runbook\install.md の11章）。' 'Body' 'Text' '0,0,0,12'))
    [void]$s.Children.Add((New-Text 'チューナーPCの登録' 'BodyStrong' 'Text' '0,0,0,4'))
    [void]$s.Children.Add((New-Text 'インストールのあと、ブラウザの初期設定の手順2で、チューナーPCのURLを登録します。チューナーPCはあとから用意してもかまいません。' 'Body'))
    Add-Child $c (New-Card $s '20,16') '0,0,0,16' | Out-Null
    if ($ui.PrevCard) {
      Add-Child $c (New-InfoBar 'Warning' '以前の版で、このPCのカードリーダーをWSLに渡しています。この版では使用しないため、インストールのときにWindowsに戻します。カードはチューナーPCに接続してください。') '0,0,0,0' | Out-Null
    }
  }
  $pages[5] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 5 '内容の確認' 'この内容でインストールします。「インストールを始める」を押すと始まります。'
    $c = $w.Content
    $rows = @(, @('Mirune 用のLinuxの環境', $ui.Distro))
    if ($ui.WslPlan -and $ui.WslPlan.Changes.Count -gt 0) {
      $rows += , @('WSL の設定', $(if ($ui.ApplyWsl) { '足して、いま反映します（WSL全体をいったん止めます）' } else { '足します（反映は次の再起動のとき）' }))
    } else { $rows += , @('WSL の設定', '済んでいます') }
    switch ($ui.DiskMode) {
      'existing' { $rows += , @('録画用のディスク', '用意済みのものを使います') }
      'vhd' {
        $lt = '?'; if ($ui.VhdPath) { $lt = $ui.VhdPath.Substring(0, 1).ToUpperInvariant() }
        $rows += , @('録画用のディスク', ("ドライブ{0}:に、ファイルで作ります（{1}、最大{2}）。ドライブの中身は消えません" -f $lt, $ui.VhdPath, (Format-Bytes ([int64]$ui.VhdSize * 1GB))))
      }
      default {
        $d = @($ui.Disks | Where-Object { $_.Number -eq $ui.DiskNumber })
        if ($d.Count) { $rows += , @('録画用のディスク', ("ディスク{0}（{1}、{2}）を丸ごとMirune専用にします。中身はすべて消えます" -f $d[0].Number, $d[0].Name, (Format-Bytes $d[0].Size))) }
      }
    }
    $rows += , @('チューナーPC', 'インストールのあと、初期設定の手順2でURLを登録します（チューナーとカードリーダーは、このPCには接続しません）')
    if ($ui.PrevCard) { $rows += , @('カードリーダー', '以前の版でWSLに渡したものを、Windowsに戻します') }
    $rows += , @('起動の設定', 'ログオンしたときに、録画用のディスクを渡し、Miruneを起こします')
    $rows += , @('ブラウザで開く', 'このPCのブラウザで http://localhost:8730/ を開きます（ポートが使われているときは、空いているポートにします）')
    if ($ui.TailscaleServe) {
      $tsName = '<このPCのTailscaleの名前>'
      if ($ui.Ts -and $ui.Ts.DnsName) { $tsName = $ui.Ts.DnsName }
      $rows += , @('HTTPSで開く設定', ("Tailscaleに接続した端末から https://{0}/ でアクセスできるようにします（tailscale serve）" -f $tsName))
    } else { $rows += , @('HTTPSで開く設定', '設定しません') }
    foreach ($r in $rows) {
      $g = New-Object System.Windows.Controls.Grid
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '200') }))
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
      [void]$g.Children.Add((New-Text $r[0] 'Body' 'TextSecondary'))
      $v = New-Text $r[1] 'Body'
      [System.Windows.Controls.Grid]::SetColumn($v, 1)
      [void]$g.Children.Add($v)
      Add-Child $c (New-Card $g '16,12') '0,0,0,4' | Out-Null
    }
    Add-Child $c (New-InfoBar 'Info' 'Miruneのインストール（ビルド）に10〜30分ほどかかります。その間、このPCは使用できますが、電源は切らないでください。') '0,16,0,0' | Out-Null
    $w.Next.Content = 'インストールを始める'
  }
  $pages[6] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 6 'インストールしています' '終わるまでお待ちください。進み具合と記録を下に出します。' -Fill
    Add-ProgressArea $w 11 '準備しています…'
    $w.Back.IsEnabled = $false; $w.Next.IsEnabled = $false; $w.Next.Content = '次へ'
    if ($ui.Sample) {
      foreach ($l in $ui.Sample.Log) { Add-GuiLogLine $ui.Log $l[0] $l[1] }
      $ui.Bar.Value = 6; $ui.Now.Text = 'MiruneをLinuxの環境の中にインストールします（ビルドに10〜30分ほどかかります）'
      return
    }
    $plan = @{
      Distro = $ui.Distro; ApplyWslConfig = $ui.ApplyWsl; TailscaleServe = [bool]$ui.TailscaleServe; BootTrigger = 'Logon'
      DockerNoBridge = $ui.DockerNoBridge; RootfsPath = $ui.RootfsPath; InstallerExtra = $ui.InstallerArgs
    }
    if ($ui.DiskMode -eq 'physical') { $plan.Disk = @{ Kind = 'physical'; Number = $ui.DiskNumber } }
    elseif ($ui.DiskMode -eq 'vhd') { $plan.Disk = @{ Kind = 'vhd'; Path = $ui.VhdPath; SizeGB = $ui.VhdSize } }
    $ui.Job = Start-MiruneBackground { param($a) Invoke-MiruneInstall -Plan $a } $plan
    $ui.Timer = New-Object System.Windows.Threading.DispatcherTimer
    $ui.Timer.Interval = [TimeSpan]::FromMilliseconds(300)
    $ui.Timer.Add_Tick({
        $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
        $item = $null
        while ($ui.Job.Queue.TryDequeue([ref]$item)) {
          Add-GuiLogLine $ui.Log $item[0] $item[1]
          if ($item[0] -eq 'Step') { $ui.StepCount++; $ui.Now.Text = $item[1]; $ui.Bar.Value = [Math]::Min($ui.Bar.Maximum, $ui.StepCount) }
        }
        if ($ui.Job.Handle.IsCompleted) {
          $ui.Timer.Stop()
          try { $ui.Result = @($ui.Job.PowerShell.EndInvoke($ui.Job.Handle))[-1] } catch { $ui.Result = [pscustomobject]@{ Ok = $false; Step = ''; Message = $_.Exception.Message; Url = $null; TailscaleUrl = $null; InstallerCode = $null } }
          $ui.Job.PowerShell.Dispose()
          $ui.Bar.Value = $ui.Bar.Maximum
          $w.Next.IsEnabled = $true
          $ui.Page = 7; & $pages[7]
        }
      })
    $ui.Timer.Start()
  }
  $pages[7] = {
    $w = $script:Wiz; $ui = $w.UI
    $r = $ui.Result
    if ($ui.Sample) { $r = $ui.Sample.Result }
    if ($r -and $r.Ok) {
      Set-WizardStep $w 7 'インストールが終わりました' '次は、ブラウザで初期設定を進めます。'
      $c = $w.Content
      if ($r.Url) {
        $s = New-Stack
        [void]$s.Children.Add((New-Text 'このPCのブラウザで次のアドレスを開くと、初期設定のウィザードが始まります。' 'Body' 'Text' '0,0,0,12'))
        [void]$s.Children.Add((New-LinkBlock $r.Url))
        if ($r.TailscaleUrl) {
          [void]$s.Children.Add((New-Text 'Tailscaleに接続した端末（スマホ、ほかのPC）からは、HTTPSの次のアドレスでアクセスできます。' 'Body' 'Text' '0,16,0,12'))
          [void]$s.Children.Add((New-LinkBlock $r.TailscaleUrl))
        } else {
          [void]$s.Children.Add((New-Text 'ほかの端末から開くときは、Tailscaleにログインして、管理者のPowerShellでtailscale serveを設定してください（手順書 docs\runbook\install-windows.md）。' 'Caption' 'TextSecondary' '0,12,0,0'))
        }
        [void]$s.Children.Add((New-Text 'ログインはありません。設定の変更とユーザーの管理は、管理者のみが行います。' 'Caption' 'TextSecondary' '0,8,0,0'))
        Add-Child $c (New-Card $s '20,16') '0,0,0,16' | Out-Null
      }
      Add-Child $c (New-InfoBar 'Info' (Get-MiruneTunerPcHint) 'チューナーPCの登録') '0,0,0,16' | Out-Null
      if ($r.InstallerCode -eq 2) { Add-Child $c (New-InfoBar 'Warning' '確認してほしい点があります。記録の「!」の行を見てください（%ProgramData%\Mirune\install.log）。') '0,0,0,16' | Out-Null }
      Add-Child $c (New-SectionHeader 'Windowsの設定の確認（Miruneは変えません）') | Out-Null
      if ($ui.Sample) { $adv = $ui.Sample.Advice } else { $adv = @(Get-MiruneOsAdvice) }
      Add-Child $c (New-CheckList $adv) | Out-Null
    } else {
      Set-WizardStep $w 7 'インストールが止まりました' '原因を直してから、もう一度インストーラーを実行してください。済んだところは飛ばして、続きから進めます。'
      $c = $w.Content
      $msg = '（理由が分かりませんでした）'
      $title = ''
      if ($r) { $title = ('止まった手順：{0}' -f $r.Step); $msg = $r.Message }
      Add-Child $c (New-InfoBar 'Error' $msg $title) '0,0,0,12' | Out-Null
      Add-Child $c (New-Text '記録：%ProgramData%\Mirune\install.log' 'Caption' 'TextSecondary') | Out-Null
    }
    $w.Back.IsEnabled = $false; $w.Cancel.IsEnabled = $false; $w.Next.Content = '閉じる'
  }

  $w.Next.Add_Click({
      $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
      switch ($ui.Page) {
        3 {
          if ($ui.DiskMode -eq 'physical') {
            $d = @($ui.Disks | Where-Object { $_.Number -eq $ui.DiskNumber -and $_.Usable })
            if ($d.Count -eq 0) { Show-FluentNotice $w '録画用のディスクを一覧から選んでください。'; return }
            if (-not $ui.DiskConfirmed) {
              $m = "ディスク{0}（{1}、{2}）の中身は、すべて消えます。取り消しできません。`r`n`r`nこのディスクをMiruneの録画用にしてよいですか？" -f $d[0].Number, $d[0].Name, (Format-Bytes $d[0].Size)
              if (-not (Show-FluentDialog -W $w -Title 'ディスクの中身が消えます（1回目の確認）' -Message $m -Primary '初期化して使う' -Secondary 'やめる' -Danger)) { return }
              $m2 = "確かめのため、消してよいディスクの番号（{0}）を入力してください。`r`n名前：{1}　大きさ：{2}" -f $d[0].Number, $d[0].Name, (Format-Bytes $d[0].Size)
              if (-not (Show-FluentDialog -W $w -Title 'ディスクの中身が消えます（2回目の確認）' -Message $m2 -Primary '初期化する' -Secondary 'やめる' -Danger -Expected ([string]$d[0].Number))) { return }
              $ui.DiskConfirmed = $true
            }
          } elseif ($ui.DiskMode -eq 'vhd') {
            if (-not $ui.VhdPath) { Show-FluentNotice $w '録画用のディスクを作るドライブを、一覧から選んでください。'; return }
            $err = Test-MiruneVhdChoice -Path $ui.VhdPath -SizeGB $ui.VhdSize -Volumes $ui.Volumes
            if ($err) { Show-FluentNotice $w $err; return }
          }
        }
        7 { $w.Window.Close(); return }
      }
      $ui.Page++
      $w.Back.IsEnabled = ($ui.Page -gt 0 -and $ui.Page -lt 6)
      $w.Next.IsEnabled = $true
      if ($ui.Page -ne 5) { $w.Next.Content = '次へ' }
      & $pages[$ui.Page]
    })
  $w.Back.Add_Click({
      $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
      if ($ui.Page -le 0) { return }
      $ui.Page--
      $w.Back.IsEnabled = ($ui.Page -gt 0)
      $w.Next.IsEnabled = $true; $w.Next.Content = '次へ'
      & $pages[$ui.Page]
    })
  $w.Cancel.Add_Click({ $script:Wiz.Window.Close() })
  $w.Window.Add_Closing({
      $w = $script:Wiz; $ui = $w.UI
      if ($ui.TsTimer) { $ui.TsTimer.Stop() }
      if ($ui.TsLogin) { Stop-MiruneTailscaleLogin $ui.TsLogin; $ui.TsLogin = $null }
      if ($ui.ForceClose) { return }
      if ($ui.Job -and -not $ui.Job.Handle.IsCompleted) {
        $_.Cancel = $true
        $w.Window.Dispatcher.BeginInvoke([Action] {
            $w = $script:Wiz
            if (Show-FluentDialog -W $w -Title 'インストールの途中です' -Message 'いま閉じると、途中で止まります（もう一度実行すれば続きから進めます）。閉じますか？' -Primary '閉じる' -Secondary '続ける' -Danger) {
              $w.UI.ForceClose = $true
              $w.UI.Job.PowerShell.Stop()
              $w.Window.Close()
            }
          }) | Out-Null
      }
    })

  $w.Back.IsEnabled = $false
  if ($ScreenshotMode) { return $w }
  & $pages[0]
  [void]$w.Window.ShowDialog()
}

# --- アンインストールのウィザード --------------------------------------------------

function Show-MiruneUninstallWizard {
  param([string]$Distro = 'mirune', [switch]$ScreenshotMode, [hashtable]$Sample = $null, [string]$Theme = '')
  $w = New-WizardWindow 'Miruneのアンインストール' 'アンインストール' @('削除するものを選ぶ', '最後の確認', 'アンインストール', '完了') $Theme
  $ui = @{ Page = 0; Distro = $Distro; Items = $null; Selected = @{}; Job = $null; Result = $null; Sample = $Sample; ForceClose = $false }
  $w.UI = $ui
  $script:Wiz = $w
  $pages = @{}
  $w.Pages = $pages
  $pages[0] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 0 'MiruneをこのPCからアンインストールします' 'Miruneが作ったものは必ず削除します（印を外せません）。ほかの項目は、削除するものに印を付けてください。'
    $c = $w.Content
    if ($null -eq $ui.Items) {
      Set-WaitCursor $w $true
      if ($ui.Sample) { $ui.Items = $ui.Sample.Items } else { $ui.Items = @(Get-MiruneUninstallItems -Distro $ui.Distro) }
      Set-WaitCursor $w $false
    }
    foreach ($part in @(@($true, 'Miruneが作ったもの（必ず削除します）'), @($false, '選んで削除するもの'))) {
      $group = @($ui.Items | Where-Object { [bool]$_.Required -eq $part[0] })
      if ($group.Count -eq 0) { continue }
      Add-Child $c (New-SectionHeader $part[1]) | Out-Null
      foreach ($i in $group) {
        $g = New-Object System.Windows.Controls.Grid
        [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
        [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength 'Auto') }))
        $cb = New-Object System.Windows.Controls.CheckBox
        $s = New-Stack
        $titleBrush = 'Text'
        if ($i.Irreversible -and -not $i.Required) { $titleBrush = 'Fail' }
        [void]$s.Children.Add((New-Text $i.Title 'Body' $titleBrush))
        [void]$s.Children.Add((New-Text $i.Detail 'Caption' 'TextSecondary' '0,2,0,0'))
        $cb.Content = $s
        $cb.Tag = $i
        if ($i.Required) { $cb.IsChecked = $true; $cb.IsEnabled = $false }
        else { $cb.IsChecked = [bool]$ui.Selected[$i.Id] }
        $cb.Add_Click({ $script:Wiz.UI.Selected[$this.Tag.Id] = [bool]$this.IsChecked })
        [void]$g.Children.Add($cb)
        if ($i.Irreversible) {
          $tag = New-Text '取り消しできません' 'Caption' 'Fail' '16,2,0,0'
          $tag.TextWrapping = 'NoWrap'
          [System.Windows.Controls.Grid]::SetColumn($tag, 1)
          [void]$g.Children.Add($tag)
        }
        Add-Child $c (New-Card $g '16,12') '0,0,0,4' | Out-Null
      }
    }
    Add-Child $c (New-InfoBar 'Warning' '赤い項目は、削除すると取り消しできません。録画したデータを残すときは「録画したデータ」に印を付けないでください。') '0,16,0,0' | Out-Null
  }
  $pages[1] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 1 '最後の確認' '次のものを削除します。取り消しできないものは赤で示します。'
    $c = $w.Content
    foreach ($i in $ui.Items) {
      if (-not ($i.Required -or $ui.Selected[$i.Id])) { continue }
      $g = New-Object System.Windows.Controls.Grid
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition -Property @{ Width = (ConvertTo-GridLength '32') }))
      [void]$g.ColumnDefinitions.Add((New-Object System.Windows.Controls.ColumnDefinition))
      $brush = 'TextSecondary'
      if ($i.Irreversible) { $brush = 'Fail' }
      [void]$g.Children.Add((New-Glyph 0xE74D $brush 16))
      $s = New-Stack
      $tb = 'Text'
      if ($i.Irreversible) { $tb = 'Fail' }
      [void]$s.Children.Add((New-Text $i.Title 'Body' $tb))
      [void]$s.Children.Add((New-Text $i.Detail 'Caption' 'TextSecondary' '0,2,0,0'))
      [System.Windows.Controls.Grid]::SetColumn($s, 1)
      [void]$g.Children.Add($s)
      Add-Child $c (New-Card $g '16,12') '0,0,0,4' | Out-Null
    }
    $keep = @($ui.Items | Where-Object { -not $_.Required -and -not $ui.Selected[$_.Id] })
    if ($keep.Count) { Add-Child $c (New-InfoBar 'Success' (($keep | ForEach-Object { $_.Title }) -join '、') '残すもの') '0,12,0,0' | Out-Null }
    Add-Child $c (New-Text "続けるには、環境の名前「$($ui.Distro)」を入力してください。" 'Body' 'Text' '0,20,0,8') | Out-Null
    $tb = New-Object System.Windows.Controls.TextBox
    $tb.Width = 320
    $tb.HorizontalAlignment = 'Left'
    Add-Child $c $tb | Out-Null
    $w.Next.Content = 'アンインストール'
    $w.Next.Style = Get-Res 'DangerButton'
    $w.Next.IsEnabled = $false
    $tb.Add_TextChanged({ $script:Wiz.Next.IsEnabled = ($this.Text.Trim() -eq $script:Wiz.UI.Distro) })
  }
  $pages[2] = {
    $w = $script:Wiz; $ui = $w.UI
    Set-WizardStep $w 2 'アンインストールしています' '終わるまでお待ちください。' -Fill
    $sel = @($ui.Selected.Keys | Where-Object { $ui.Selected[$_] })
    $count = @($ui.Items | Where-Object { $_.Required -or $sel -contains $_.Id }).Count
    Add-ProgressArea $w ([Math]::Max(1, $count)) 'アンインストールしています…'
    $w.Next.Style = Get-Res 'AccentButton'
    $w.Back.IsEnabled = $false; $w.Next.IsEnabled = $false; $w.Cancel.IsEnabled = $false; $w.Next.Content = '次へ'
    if ($ui.Sample) { foreach ($l in $ui.Sample.Log) { Add-GuiLogLine $ui.Log $l[0] $l[1] }; $ui.Bar.Value = [Math]::Min($ui.Bar.Maximum, 2); return }
    $ui.Job = Start-MiruneBackground { param($a) Invoke-MiruneUninstall -Distro $a.Distro -Selected $a.Selected } @{ Distro = $ui.Distro; Selected = $sel }
    $ui.StepCount = 0
    $ui.Timer = New-Object System.Windows.Threading.DispatcherTimer
    $ui.Timer.Interval = [TimeSpan]::FromMilliseconds(300)
    $ui.Timer.Add_Tick({
        $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
        $item = $null
        while ($ui.Job.Queue.TryDequeue([ref]$item)) {
          Add-GuiLogLine $ui.Log $item[0] $item[1]
          if ($item[0] -eq 'Step') { $ui.StepCount++; $ui.Now.Text = $item[1]; $ui.Bar.Value = [Math]::Min($ui.Bar.Maximum, $ui.StepCount) }
        }
        if ($ui.Job.Handle.IsCompleted) {
          $ui.Timer.Stop()
          try { $ui.Result = @($ui.Job.PowerShell.EndInvoke($ui.Job.Handle))[-1] } catch { $ui.Result = [pscustomobject]@{ Ok = $false; Problems = 1 } }
          $ui.Job.PowerShell.Dispose()
          $ui.Bar.Value = $ui.Bar.Maximum
          $w.Next.IsEnabled = $true
          $ui.Page = 3; & $pages[3]
        }
      })
    $ui.Timer.Start()
  }
  $pages[3] = {
    $w = $script:Wiz; $ui = $w.UI
    $r = $ui.Result
    if ($ui.Sample) { $r = $ui.Sample.Result }
    if ($r -and $r.Ok) {
      Set-WizardStep $w 3 'アンインストールが終わりました' 'Miruneが作ったものを削除しました。'
      Add-Child $w.Content (New-InfoBar 'Success' 'このインストーラーのファイル（Miruneのフォルダー）は残っています。要らなければ、このウィンドウを閉じてから削除してください。' 'アンインストールしました') | Out-Null
    } else {
      Set-WizardStep $w 3 'アンインストールが終わりましたが、削除できなかったものがあります' '記録の「!」の行を見て、手動で削除してください。'
      Add-Child $w.Content (New-InfoBar 'Error' ("削除できなかったもの：{0}件。もう一度アンインストーラーを実行すると、残ったものを削除できます。" -f $(if ($r) { $r.Problems } else { '?' }))) | Out-Null
    }
    $w.Back.IsEnabled = $false; $w.Cancel.IsEnabled = $false; $w.Next.Content = '閉じる'
  }
  $w.Next.Add_Click({
      $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
      if ($ui.Page -eq 3) { $w.Window.Close(); return }
      $ui.Page++
      $w.Back.IsEnabled = ($ui.Page -eq 1)
      $w.Next.IsEnabled = $true; $w.Next.Content = '次へ'
      & $pages[$ui.Page]
    })
  $w.Back.Add_Click({
      $w = $script:Wiz; $ui = $w.UI; $pages = $w.Pages
      if ($ui.Page -eq 1) { $ui.Page = 0; $w.Back.IsEnabled = $false; $w.Next.IsEnabled = $true; $w.Next.Content = '次へ'; $w.Next.Style = Get-Res 'AccentButton'; & $pages[0] }
    })
  $w.Cancel.Add_Click({ $script:Wiz.Window.Close() })
  $w.Back.IsEnabled = $false
  if ($ScreenshotMode) { return $w }
  & $pages[0]
  [void]$w.Window.ShowDialog()
}

# --- 見た目の確かめ（画面を画像に写す） ------------------------------------------------
# 窓を出さずに、各ページを描いてPNGに保存する（SSHの中など、画面を出せないところでも動く）。
# ライトとダーク、100% と150% を撮る。Micaは窓を画面に出したときだけ効くので、画像では淡い単色になる。
# 前提の確認・ディスク・ドライブの一覧は、このPCの実際の値を読む（何も変えない）。インストールの記録と完了の画面は見本の値

function Save-WizardPage($W, [string]$Path, [double]$Scale = 1.0, [double]$Width = 1000, [double]$Height = 700) {
  $root = $W.Root
  $size = New-Object System.Windows.Size($Width, $Height)
  $root.Measure($size)
  $root.Arrange((New-Object System.Windows.Rect($size)))
  $root.UpdateLayout()
  $W.Window.Dispatcher.Invoke([Action] {}, [System.Windows.Threading.DispatcherPriority]::Render)
  $dpi = 96 * $Scale
  $bmp = New-Object System.Windows.Media.Imaging.RenderTargetBitmap([int][Math]::Ceiling($Width * $Scale), [int][Math]::Ceiling($Height * $Scale), $dpi, $dpi, [System.Windows.Media.PixelFormats]::Pbgra32)
  $bmp.Render($root)
  $enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bmp))
  $fs = [IO.File]::Create($Path)
  try { $enc.Save($fs) } finally { $fs.Close() }
}

function Save-MiruneWizardScreens {
  param([string]$Distro = 'mirune', [string]$OutDir)
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }
  $sampleLog = @(
    @('Step', ('WSLのLinuxの環境「' + $Distro + '」を用意します')), @('Ok', ('Linuxの環境「' + $Distro + '」はすでにあります。')),
    @('Step', 'Linuxの環境の中を整えます（必要なプログラム、ユーザー、起動の設定）'), @('Ok', 'Linuxの環境の中のユーザー：ubuntu（systemdあり）'),
    @('Step', 'WSLの設定（.wslconfig）'), @('Ok', 'WSLの設定（.wslconfig）は済んでいます。'),
    @('Step', 'Docker EngineをLinuxの環境の中に入れます'), @('Ok', 'Docker Engine 29.9.3、Compose 5.7.0（済み）'),
    @('Step', '録画用のディスク'), @('Ok', '録画用のディスクは用意済みです（/srv/mirune-hdd）。'),
    @('Step', 'MiruneをLinuxの環境の中にインストールします（ビルドに10〜30分ほどかかります）'), @('Detail', '== 前提の確認'), @('Detail', '  OK      OS：Linux x86_64（ubuntu）。Windows（WSL2）の上で動いています')
  )
  $sample = @{
    Prereq  = @(Get-MirunePrerequisites -Distro $Distro)
    WslPlan = Get-MiruneWslConfigPlan (Read-TextLines (Get-WslConfigPath))
    Running = @(Get-WslRunningDistros)
    Disks   = @(Get-MiruneDiskCandidates)
    Volumes = @(Get-MiruneVolumeCandidates)
    Found   = $null
    Log     = $sampleLog
    Result  = [pscustomobject]@{ Ok = $true; Url = 'http://localhost:8730/'; TailscaleUrl = 'https://mirune.example.ts.net/'; InstallerCode = 0 }
    Advice  = @(Get-MiruneOsAdvice)
    Tailscale = [pscustomobject]@{ Path = 'tailscale.exe'; Installed = $true; Running = $true; State = 'Running'; DnsName = 'mirune.example.ts.net'; HttpsReady = $true; ServeProxies = @(); Serve443 = $false }
  }
  $samplePlanned = $sample.Clone(); $samplePlanned.WslPlan = Get-MiruneWslConfigPlan @()
  $failed = $sample.Clone(); $failed.Result = [pscustomobject]@{ Ok = $false; Step = '録画用のディスク'; Message = 'ディスクをWSLに渡せませんでした。' }
  # Tailscaleが未ログイン（tailscale serveを選んだとき）、HTTPS証明書が無効
  $sampleLogin = $sample.Clone(); $sampleLogin.Tailscale = [pscustomobject]@{ Path = 'tailscale.exe'; Installed = $true; Running = $false; State = 'NeedsLogin'; DnsName = $null; HttpsReady = $false; ServeProxies = @(); Serve443 = $false }
  $sampleNoHttps = $sample.Clone(); $sampleNoHttps.Tailscale = [pscustomobject]@{ Path = 'tailscale.exe'; Installed = $true; Running = $true; State = 'Running'; DnsName = 'mirune.example.ts.net'; HttpsReady = $false; ServeProxies = @(); Serve443 = $false }
  $sampleNoTs = $sample.Clone(); $sampleNoTs.Result = [pscustomobject]@{ Ok = $true; Url = 'http://localhost:8730/'; TailscaleUrl = $null; InstallerCode = 0 }; $sampleNoTs.Tailscale = [pscustomobject]@{ Path = $null; Installed = $false; Running = $false; State = ''; DnsName = $null; HttpsReady = $false; ServeProxies = @(); Serve443 = $false }
  $uitems = @(Get-MiruneUninstallItems -Distro $Distro)
  $usample = @{ Items = $uitems; Log = @(@('Step', '起動のタスク'), @('Ok', '削除しました。'), @('Step', ("Linuxの環境「$Distro」")), @('Ok', '削除しました。')); Result = [pscustomobject]@{ Ok = $true; Problems = 0 } }
  $usable = @($sample.Disks | Where-Object { $_.Usable } | Select-Object -First 1)

  foreach ($mode in @('Light', 'Dark')) {
    foreach ($scale in @(1.0, 1.5)) {
      $tag = '{0}-{1}' -f $mode.ToLowerInvariant(), [int]($scale * 100)
      $w = Show-MiruneInstallWizard -Distro $Distro -ScreenshotMode -Sample $sample -Theme $mode
      for ($p = 0; $p -le 7; $p++) {
        $w.UI.Page = $p
        $w.Back.IsEnabled = ($p -gt 0 -and $p -lt 6)
        $w.Next.IsEnabled = $true
        if ($p -ne 5) { $w.Next.Content = '次へ' }
        if ($p -eq 3 -and $usable.Count) { $w.UI.DiskNumber = $usable[0].Number }
        & $w.Pages[$p]
        Save-WizardPage $w (Join-Path $OutDir ('install-{0}-{1}.png' -f $p, $tag)) $scale
        if ($p -eq 3) {
          # 既定（今あるドライブに作る）の全体と、もう1つの作り方（ディスクを丸ごと使う）
          Save-WizardPage $w (Join-Path $OutDir ('install-3-tall-{0}.png' -f $tag)) $scale 1000 1000
          $w.UI.DiskMode = 'physical'; & $w.Pages[3]
          Save-WizardPage $w (Join-Path $OutDir ('install-3-disk-{0}.png' -f $tag)) $scale
        }
        if ($p -eq 3 -and $usable.Count) {
          $d = $usable[0]
          [void](Show-FluentDialog -W $w -Title 'ディスクの中身が消えます（1回目の確認）' -Message ("ディスク{0}（{1}、{2}）の中身は、すべて消えます。取り消しできません。`r`n`r`nこのディスクをMiruneの録画用にしてよいですか？" -f $d.Number, $d.Name, (Format-Bytes $d.Size)) -Primary '初期化して使う' -Secondary 'やめる' -Danger -NoWait)
          Save-WizardPage $w (Join-Path $OutDir ('install-3-confirm1-{0}.png' -f $tag)) $scale
          [void](Show-FluentDialog -W $w -Title 'ディスクの中身が消えます（2回目の確認）' -Message ("確かめのため、消してよいディスクの番号（{0}）を入力してください。`r`n名前：{1}　大きさ：{2}" -f $d.Number, $d.Name, (Format-Bytes $d.Size)) -Primary '初期化する' -Secondary 'やめる' -Danger -Expected ([string]$d.Number) -NoWait)
          Save-WizardPage $w (Join-Path $OutDir ('install-3-confirm2-{0}.png' -f $tag)) $scale
          $w.Overlay.Visibility = 'Collapsed'
          # 窓を最小の大きさにしたときの崩れの確かめ
          Save-WizardPage $w (Join-Path $OutDir ('install-3-min-{0}.png' -f $tag)) $scale 880 600
        }
        if ($p -eq 3) {
          $w.UI.DiskMode = 'vhd'; & $w.Pages[3]
          Save-WizardPage $w (Join-Path $OutDir ('install-3-min-vhd-{0}.png' -f $tag)) $scale 880 600
        }
      }
      $w = Show-MiruneInstallWizard -Distro $Distro -ScreenshotMode -Sample $samplePlanned -Theme $mode
      $w.UI.Page = 2; & $w.Pages[2]
      Save-WizardPage $w (Join-Path $OutDir ('install-2-planned-{0}.png' -f $tag)) $scale
      foreach ($v in @(@('login', $sampleLogin), @('nohttps', $sampleNoHttps), @('notailscale', $sampleNoTs))) {
        $w = Show-MiruneInstallWizard -Distro $Distro -ScreenshotMode -Sample $v[1] -Theme $mode
        $w.UI.TailscaleServe = ($v[0] -ne 'notailscale'); $w.UI.Page = 1; & $w.Pages[1]
        Save-WizardPage $w (Join-Path $OutDir ('install-1-{0}-{1}.png' -f $v[0], $tag)) $scale 1000 900
        if ($v[0] -eq 'notailscale') { $w.UI.Page = 7; & $w.Pages[7]; Save-WizardPage $w (Join-Path $OutDir ('install-7-local-{0}.png' -f $tag)) $scale }
      }
      $w = Show-MiruneInstallWizard -Distro $Distro -ScreenshotMode -Sample $failed -Theme $mode
      $w.UI.Page = 7; & $w.Pages[7]
      Save-WizardPage $w (Join-Path $OutDir ('install-7-failed-{0}.png' -f $tag)) $scale

      $w = Show-MiruneUninstallWizard -Distro $Distro -ScreenshotMode -Sample $usample -Theme $mode
      foreach ($i in $uitems) { if ($i.Id -eq 'usbipd') { $w.UI.Selected[$i.Id] = $true } }
      for ($p = 0; $p -le 3; $p++) {
        $w.UI.Page = $p
        & $w.Pages[$p]
        Save-WizardPage $w (Join-Path $OutDir ('uninstall-{0}-{1}.png' -f $p, $tag)) $scale
      }
    }
  }
  Write-Host "画面を $OutDir に保存しました。"
  try { Write-Host ('窓の背景：' + (Test-MiruneBackdrop)) } catch { Write-Host ('窓の背景：確かめられませんでした（' + $_.Exception.Message + '）') }
}

# 窓を実際に出して、Micaが使えるかを確かめる（見えない位置に出して、すぐ閉じる）。結果の文字を返す
function Test-MiruneBackdrop {
  $w = Show-MiruneUninstallWizard -ScreenshotMode -Sample @{ Items = @(); Log = @(); Result = $null }
  $w.Window.WindowStartupLocation = 'Manual'
  $w.Window.Left = -4000; $w.Window.Top = -4000
  $w.Window.ShowActivated = $false
  $w.Window.ShowInTaskbar = $false
  $w.Window.Show()
  $w.Window.Dispatcher.Invoke([Action] {}, [System.Windows.Threading.DispatcherPriority]::Background)
  $w.Window.Close()
  return $script:MiruneBackdrop
}
