Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$InstallDirectory = Join-Path $env:LOCALAPPDATA 'WordExplainerLauncher'
$SourceDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$LauncherSource = Join-Path $SourceDirectory 'WordExplainerLauncher.ps1'
$LauncherTarget = Join-Path $InstallDirectory 'WordExplainerLauncher.ps1'
$LauncherHostSource = Join-Path $SourceDirectory 'WordExplainerLauncher.cs'
$LauncherHostTarget = Join-Path $InstallDirectory 'WordExplainerLauncher.exe'
$LauncherIconSource = Join-Path $SourceDirectory 'WordExplainer.ico'
$LauncherIconTarget = Join-Path $InstallDirectory 'WordExplainer.ico'
$ConfigPath = Join-Path $InstallDirectory 'config.json'
$SumatraSnippetPath = Join-Path $InstallDirectory 'SumatraPDF-SelectionHandlers.txt'

# SumatraPDF 高级设置片段：3.7 起用 Exe（无长度限制，带文件名和页码），3.6 用 URL 协议。
function Get-SumatraSnippet {
  param([string]$LauncherPath)
  $Exe = '"{0}"' -f $LauncherPath
  $Common = '--file "${selectionfile}" --rect "${selectionPosition}" --doc "%1" --page %p'
  return @"
; ============================================================
;  Word Explainer · SumatraPDF selection handlers
;  在 SumatraPDF 中：设置 → 高级设置…（或 Ctrl+K 输入 open settings）
;  打开 SumatraPDF-settings.txt，找到 SelectionHandlers [ ]，
;  用下面其中一段替换它（只保留一段），保存后重启 SumatraPDF。
;  如果文件里的 SelectionHandlers 已经有其他条目，只把 [ ... ] 两个条目复制进去。
; ============================================================

; ---------- A. SumatraPDF 3.7 及以上（推荐） ----------
; 选中文字后：右键菜单、浮动选区工具栏按钮、或快捷键 Alt+Q / Alt+W
SelectionHandlers [
	[
		Name = 划词解释：中文释义
		Key = Alt + Q
		Exe = $Exe --lookup --mode ZH $Common
		SelectToolbarNameOrSvg = 中
	]
	[
		Name = 划词解释：英英释义
		Key = Alt + W
		Exe = $Exe --lookup --mode EN $Common
		SelectToolbarNameOrSvg = EN
	]
]

; ---------- B. SumatraPDF 3.6 ----------
; 只能通过网址调用：选中文字较长时会被截断，生词本中不记录文件名和页码
SelectionHandlers [
	[
		Name = 划词解释：中文释义
		Key = Alt + Q
		URL = wordexplainer://lookup/?mode=ZH&rect=`${selectionPosition}&text=`${selection}
	]
	[
		Name = 划词解释：英英释义
		Key = Alt + W
		URL = wordexplainer://lookup/?mode=EN&rect=`${selectionPosition}&text=`${selection}
	]
]
"@
}

# 支持 Google Chrome 与 Microsoft Edge：两者扩展 ID 格式相同，都能打开 chrome-extension:// 地址。
function Get-BrowserCandidates {
  $Browsers = @(
    [PSCustomObject]@{ Name = 'Google Chrome'; Exe = 'Google\Chrome\Application\chrome.exe'; UserData = 'Google\Chrome\User Data' },
    [PSCustomObject]@{ Name = 'Microsoft Edge'; Exe = 'Microsoft\Edge\Application\msedge.exe'; UserData = 'Microsoft\Edge\User Data' }
  )
  $Found = @()
  foreach ($Browser in $Browsers) {
    $ExePath = $null
    foreach ($Root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
      if (-not $Root) { continue }
      $Candidate = Join-Path $Root $Browser.Exe
      if (Test-Path -LiteralPath $Candidate -PathType Leaf) { $ExePath = (Resolve-Path -LiteralPath $Candidate).Path; break }
    }
    $UserDataPath = Join-Path $env:LOCALAPPDATA $Browser.UserData
    if ($ExePath -and (Test-Path -LiteralPath $UserDataPath -PathType Container)) {
      $Found += [PSCustomObject]@{ Name = $Browser.Name; ExePath = $ExePath; UserData = $UserDataPath }
    }
  }
  return $Found
}

function Get-BrowserProfiles {
  param([string]$UserData)
  $Profiles = @()
  foreach ($Directory in (Get-ChildItem -LiteralPath $UserData -Directory)) {
    if ($Directory.Name -ne 'Default' -and $Directory.Name -notmatch '^Profile \d+$') { continue }
    $DisplayName = $Directory.Name
    $PreferencesPath = Join-Path $Directory.FullName 'Preferences'
    if (Test-Path -LiteralPath $PreferencesPath -PathType Leaf) {
      try {
        $Preferences = Get-Content -LiteralPath $PreferencesPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($Preferences.profile.name) { $DisplayName = [string]$Preferences.profile.name }
      } catch {}
    }
    $Profiles += [PSCustomObject]@{ Directory = $Directory.Name; DisplayName = $DisplayName }
  }
  return $Profiles
}

function Read-Choice {
  param([string]$Prompt, [int]$Count)
  $ChoiceText = Read-Host $Prompt
  $Choice = 0
  if (-not [int]::TryParse($ChoiceText, [ref]$Choice) -or $Choice -lt 1 -or $Choice -gt $Count) {
    throw 'Invalid number.'
  }
  return $Choice
}

function Notify-AssociationChanged {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ShellNotify {
  [DllImport("shell32.dll")]
  public static extern void SHChangeNotify(uint eventId, uint flags, IntPtr item1, IntPtr item2);
}
'@
  [ShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
}

try {
  Write-Host ''
  Write-Host 'Word Explainer PDF Launcher' -ForegroundColor Cyan
  Write-Host 'This installs files only for the current Windows user.'
  Write-Host ''

  $Browsers = @(Get-BrowserCandidates)
  if ($Browsers.Count -eq 0) { throw 'Neither Google Chrome nor Microsoft Edge was found.' }
  $Browser = $Browsers[0]
  if ($Browsers.Count -gt 1) {
    Write-Host 'Choose the browser that has Word Explainer installed:' -ForegroundColor Yellow
    for ($Index = 0; $Index -lt $Browsers.Count; $Index += 1) {
      Write-Host ("[{0}] {1}" -f ($Index + 1), $Browsers[$Index].Name)
    }
    $Browser = $Browsers[(Read-Choice 'Browser number' $Browsers.Count) - 1]
    Write-Host ''
  }
  $ExtensionsPage = if ($Browser.Name -eq 'Microsoft Edge') { 'edge://extensions' } else { 'chrome://extensions' }

  $ExtensionInput = Read-Host ("Extension ID (copy from {0})" -f $ExtensionsPage)
  $ExtensionId = if ($null -eq $ExtensionInput) { '' } else { $ExtensionInput.Trim() }
  if ($ExtensionId -notmatch '^[a-p]{32}$') { throw 'The extension ID must contain 32 letters from a to p.' }

  $Profiles = @(Get-BrowserProfiles $Browser.UserData)
  if ($Profiles.Count -eq 0) { throw ("No {0} profiles were found." -f $Browser.Name) }
  Write-Host ''
  Write-Host ("Choose the {0} profile that has Word Explainer installed:" -f $Browser.Name) -ForegroundColor Yellow
  for ($Index = 0; $Index -lt $Profiles.Count; $Index += 1) {
    Write-Host ("[{0}] {1} ({2})" -f ($Index + 1), $Profiles[$Index].DisplayName, $Profiles[$Index].Directory)
  }
  $ProfileDirectory = $Profiles[(Read-Choice 'Profile number' $Profiles.Count) - 1].Directory
  $ChromePath = $Browser.ExePath

  foreach ($RequiredFile in @($LauncherSource, $LauncherHostSource, $LauncherIconSource)) {
    if (-not (Test-Path -LiteralPath $RequiredFile -PathType Leaf)) {
      throw ("Installer file is missing: {0}" -f [System.IO.Path]::GetFileName($RequiredFile))
    }
  }

  New-Item -Path $InstallDirectory -ItemType Directory -Force | Out-Null
  Copy-Item -LiteralPath $LauncherSource -Destination $LauncherTarget -Force
  Copy-Item -LiteralPath $LauncherIconSource -Destination $LauncherIconTarget -Force
  Remove-Item -LiteralPath $LauncherHostTarget -Force -ErrorAction SilentlyContinue
  Add-Type -LiteralPath $LauncherHostSource `
    -ReferencedAssemblies @('System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll') `
    -OutputAssembly $LauncherHostTarget `
    -OutputType WindowsApplication
  if (-not (Test-Path -LiteralPath $LauncherHostTarget -PathType Leaf)) {
    throw 'The Word Explainer launcher application could not be created.'
  }

  $Config = [ordered]@{
    extensionId = $ExtensionId
    profileDirectory = $ProfileDirectory
    chromePath = $ChromePath
  }
  $Config | ConvertTo-Json | Set-Content -LiteralPath $ConfigPath -Encoding UTF8

  $CommandLine = ('"{0}" "%1"' -f $LauncherHostTarget)
  $IconLocation = ('"{0}"' -f $LauncherIconTarget)

  $MenuKey = 'HKCU:\Software\Classes\SystemFileAssociations\.pdf\shell\WordExplainer'
  New-Item -Path $MenuKey -Force | Out-Null
  Set-Item -Path $MenuKey -Value 'Open with Word Explainer'
  New-ItemProperty -Path $MenuKey -Name 'MUIVerb' -Value 'Open with Word Explainer' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $MenuKey -Name 'Icon' -Value $IconLocation -PropertyType String -Force | Out-Null
  $MenuCommandKey = Join-Path $MenuKey 'command'
  New-Item -Path $MenuCommandKey -Force | Out-Null
  Set-Item -Path $MenuCommandKey -Value $CommandLine

  $ProgIdKey = 'HKCU:\Software\Classes\WordExplainer.PDF'
  New-Item -Path $ProgIdKey -Force | Out-Null
  Set-Item -Path $ProgIdKey -Value 'Word Explainer PDF Reader'
  New-ItemProperty -Path $ProgIdKey -Name 'FriendlyTypeName' -Value 'Word Explainer PDF Reader' -PropertyType String -Force | Out-Null
  $IconKey = Join-Path $ProgIdKey 'DefaultIcon'
  New-Item -Path $IconKey -Force | Out-Null
  Set-Item -Path $IconKey -Value $IconLocation
  $ProgCommandKey = Join-Path $ProgIdKey 'shell\open\command'
  New-Item -Path $ProgCommandKey -Force | Out-Null
  Set-Item -Path $ProgCommandKey -Value $CommandLine

  $OpenWithKey = 'HKCU:\Software\Classes\.pdf\OpenWithProgids'
  New-Item -Path $OpenWithKey -Force | Out-Null
  New-ItemProperty -Path $OpenWithKey -Name 'WordExplainer.PDF' -Value '' -PropertyType String -Force | Out-Null

  $ApplicationKey = 'HKCU:\Software\Classes\Applications\WordExplainerLauncher.exe'
  New-Item -Path $ApplicationKey -Force | Out-Null
  New-ItemProperty -Path $ApplicationKey -Name 'FriendlyAppName' -Value 'Word Explainer' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $ApplicationKey -Name 'ApplicationName' -Value 'Word Explainer' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $ApplicationKey -Name 'ApplicationDescription' -Value 'Open PDF files in the Word Explainer browser extension' -PropertyType String -Force | Out-Null
  $ApplicationIconKey = Join-Path $ApplicationKey 'DefaultIcon'
  New-Item -Path $ApplicationIconKey -Force | Out-Null
  Set-Item -Path $ApplicationIconKey -Value $IconLocation
  $SupportedTypesKey = Join-Path $ApplicationKey 'SupportedTypes'
  New-Item -Path $SupportedTypesKey -Force | Out-Null
  New-ItemProperty -Path $SupportedTypesKey -Name '.pdf' -Value '' -PropertyType String -Force | Out-Null
  $ApplicationCommandKey = Join-Path $ApplicationKey 'shell\open\command'
  New-Item -Path $ApplicationCommandKey -Force | Out-Null
  Set-Item -Path $ApplicationCommandKey -Value $CommandLine

  $OpenWithListKey = 'HKCU:\Software\Classes\.pdf\OpenWithList\WordExplainerLauncher.exe'
  New-Item -Path $OpenWithListKey -Force | Out-Null

  $CapabilitiesKey = 'HKCU:\Software\WordExplainer\Capabilities'
  New-Item -Path $CapabilitiesKey -Force | Out-Null
  New-ItemProperty -Path $CapabilitiesKey -Name 'ApplicationName' -Value 'Word Explainer' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $CapabilitiesKey -Name 'ApplicationDescription' -Value 'Open PDF files in the Word Explainer browser extension' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $CapabilitiesKey -Name 'ApplicationIcon' -Value $IconLocation -PropertyType String -Force | Out-Null
  $FileAssociationsKey = Join-Path $CapabilitiesKey 'FileAssociations'
  New-Item -Path $FileAssociationsKey -Force | Out-Null
  New-ItemProperty -Path $FileAssociationsKey -Name '.pdf' -Value 'WordExplainer.PDF' -PropertyType String -Force | Out-Null
  $RegisteredApplicationsKey = 'HKCU:\Software\RegisteredApplications'
  New-Item -Path $RegisteredApplicationsKey -Force | Out-Null
  New-ItemProperty -Path $RegisteredApplicationsKey -Name 'Word Explainer' -Value 'Software\WordExplainer\Capabilities' -PropertyType String -Force | Out-Null
  # wordexplainer: 协议，供 SumatraPDF 等程序把选中文字交给插件解释。
  $ProtocolKey = 'HKCU:\Software\Classes\wordexplainer'
  New-Item -Path $ProtocolKey -Force | Out-Null
  Set-Item -Path $ProtocolKey -Value 'URL:Word Explainer Lookup'
  New-ItemProperty -Path $ProtocolKey -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
  $ProtocolIconKey = Join-Path $ProtocolKey 'DefaultIcon'
  New-Item -Path $ProtocolIconKey -Force | Out-Null
  Set-Item -Path $ProtocolIconKey -Value $IconLocation
  $ProtocolCommandKey = Join-Path $ProtocolKey 'shell\open\command'
  New-Item -Path $ProtocolCommandKey -Force | Out-Null
  Set-Item -Path $ProtocolCommandKey -Value $CommandLine

  Get-SumatraSnippet $LauncherHostTarget | Set-Content -LiteralPath $SumatraSnippetPath -Encoding UTF8
  Notify-AssociationChanged

  Write-Host ''
  Write-Host 'Installation completed.' -ForegroundColor Green
  Write-Host ("Browser: {0}" -f $Browser.Name)
  Write-Host ("Profile: {0}" -f $ProfileDirectory)
  Write-Host ("Extension ID: {0}" -f $ExtensionId)
  Write-Host 'Open-with application: Word Explainer'
  Write-Host 'On Windows 11, the command may appear under Show more options.'
  Write-Host ''
  Write-Host 'SumatraPDF lookup settings were written to:' -ForegroundColor Yellow
  Write-Host $SumatraSnippetPath
  Write-Host 'Copy one of the SelectionHandlers blocks into SumatraPDF advanced settings.'
  try { Start-Process -FilePath 'notepad.exe' -ArgumentList @(('"{0}"' -f $SumatraSnippetPath)) | Out-Null } catch {}
  Write-Host ''
  Read-Host 'Press Enter to close'
} catch {
  Write-Host ''
  Write-Host ("Installation failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
  Write-Host ''
  Read-Host 'Press Enter to close'
  exit 1
}
