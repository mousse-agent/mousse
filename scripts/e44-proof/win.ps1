# Temporary proof helper for the Electron 44 PR: real Windows clipboard, keyboard and mouse on a CI runner.
param(
  [Parameter(Mandatory = $true)][string]$Action,
  [string]$Value = '',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$W = 0,
  [int]$H = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ProofInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int w, int h, bool repaint);
  public static void Click(int x, int y, bool right) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(120);
    mouse_event(right ? 0x0008u : 0x0002u, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(right ? 0x0010u : 0x0004u, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Front(IntPtr hwnd) {
    // An Alt press lets this process move another window to the front.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    ShowWindow(hwnd, 9);
    SetForegroundWindow(hwnd);
  }
}
'@

function Find-MenuItem([string]$name) {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $byName = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $name)
  $byType = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
  $both = New-Object System.Windows.Automation.AndCondition($byName, $byType)
  for ($i = 0; $i -lt 30; $i++) {
    $item = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $both)
    if ($item) { return $item }
    Start-Sleep -Milliseconds 200
  }
  return $null
}

switch ($Action) {
  'clip-text' { [System.Windows.Forms.Clipboard]::SetText($Value); 'ok' }
  'clip-file' {
    $list = New-Object System.Collections.Specialized.StringCollection
    [void]$list.Add($Value)
    $data = New-Object System.Windows.Forms.DataObject
    $data.SetFileDropList($list)
    # What Explorer's Copy also offers: the copy (not move) effect.
    $effect = New-Object System.IO.MemoryStream(, [byte[]](5, 0, 0, 0))
    $data.SetData('Preferred DropEffect', $effect)
    [System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
    'ok'
  }
  'clip-jpeg' {
    # A photo viewer's Copy: the bitmap and the JPEG file's bytes as JFIF.
    $bytes = [System.IO.File]::ReadAllBytes($Value)
    $image = [System.Drawing.Image]::FromFile($Value)
    $data = New-Object System.Windows.Forms.DataObject
    $data.SetImage($image)
    $data.SetData('JFIF', (New-Object System.IO.MemoryStream(, $bytes)))
    [System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
    'ok'
  }
  'clip-formats' { ([System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() -join ', ') }
  'clip-get-text' { [System.Windows.Forms.Clipboard]::GetText() }
  'clip-has-image' { [System.Windows.Forms.Clipboard]::ContainsImage() }
  'keys' { [System.Windows.Forms.SendKeys]::SendWait($Value); 'ok' }
  'front' {
    $process = Get-Process -Id ([int]$Value)
    if ($process.MainWindowHandle -eq 0) { throw "Process $Value has no main window" }
    [ProofInput]::Front($process.MainWindowHandle)
    Start-Sleep -Milliseconds 300
    $fg = [ProofInput]::GetForegroundWindow()
    $fgPid = 0
    [void][ProofInput]::GetWindowThreadProcessId($fg, [ref]$fgPid)
    "foreground pid $fgPid"
  }
  'front-title' {
    $process = Get-Process | Where-Object { $_.MainWindowTitle -like $Value } | Select-Object -First 1
    if (-not $process) { throw "No window titled like $Value" }
    [ProofInput]::Front($process.MainWindowHandle)
    "front $($process.Id) $($process.MainWindowTitle)"
  }
  'place' {
    # Notepad by its title: its first process may hand the window to another.
    $process = $null
    for ($i = 0; $i -lt 30 -and -not $process; $i++) {
      $process = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like $Value } | Select-Object -First 1
      if (-not $process) { Start-Sleep -Milliseconds 300 }
    }
    if (-not $process) { throw "No window titled like $Value" }
    [void][ProofInput]::ShowWindow($process.MainWindowHandle, 9)
    [void][ProofInput]::MoveWindow($process.MainWindowHandle, $X, $Y, $W, $H, $true)
    "placed $($process.Id) $($process.MainWindowTitle)"
  }
  'make-jpeg' {
    $bitmap = New-Object System.Drawing.Bitmap(640, 400)
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Point(0, 0)), (New-Object System.Drawing.Point(640, 400)), [System.Drawing.Color]::SteelBlue, [System.Drawing.Color]::Orange)
    $g.FillRectangle($brush, 0, 0, 640, 400)
    $font = New-Object System.Drawing.Font('Segoe UI', 40, [System.Drawing.FontStyle]::Bold)
    $g.DrawString('IMG 2041', $font, [System.Drawing.Brushes]::White, 150, 160)
    $g.Dispose()
    $bitmap.Save($Value, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $bitmap.Dispose()
    "$((Get-Item $Value).Length) bytes"
  }
  'click' { [ProofInput]::Click($X, $Y, $false); 'ok' }
  'right-click' { [ProofInput]::Click($X, $Y, $true); 'ok' }
  'menu-pick' {
    # The open context menu has the keyboard: Down $X times selects the item, Enter chooses it.
    Start-Sleep -Milliseconds 600
    for ($i = 0; $i -lt $X; $i++) { [System.Windows.Forms.SendKeys]::SendWait('{DOWN}'); Start-Sleep -Milliseconds 350 }
    Start-Sleep -Milliseconds 700
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    "picked item $X ($Value)"
  }
  'menu-click' {
    $item = Find-MenuItem $Value
    if (-not $item) { throw "No menu item named $Value" }
    $rect = $item.Current.BoundingRectangle
    $cx = [int]($rect.X + $rect.Width / 2)
    $cy = [int]($rect.Y + $rect.Height / 2)
    # Rest on the item a moment so the recording shows which one is chosen.
    [void][ProofInput]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 700
    [ProofInput]::Click($cx, $cy, $false)
    "clicked $Value at $cx,$cy"
  }
  'screen' { $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($b.Width)x$($b.Height)" }
  default { throw "Unknown action $Action" }
}
