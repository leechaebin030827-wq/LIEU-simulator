# Desktop "LIEU 시작" button: starts the dev server unless it is already up, then opens the app in Chrome.
# Uses the dev server, not preview: the 0-record and preset-save buttons need its /__save-* routes.
# Keep this address and Chrome profile: COM port permissions and lieu.motorMemory.v1 are stored per address and profile.
# Save as UTF-8 with BOM, or Windows PowerShell 5.1 garbles the Korean messages.
param([int]$Port = 5180, [switch]$NoBrowser)

$ProgressPreference = 'SilentlyContinue'
$root = Split-Path $PSScriptRoot -Parent
$url = "http://127.0.0.1:$Port/"
$chromeProfile = 'Profile 1'

function Test-Lieu {
  try { (Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 2).Content -match 'LIEU Sequence Editor' } catch { $false }
}

function Stop-WithMessage($text) {
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show($text, 'LIEU', 'OK', 'Warning')
  exit 1
}

if (-not (Test-Lieu)) {
  if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Stop-WithMessage 'Node.js(npm)를 찾지 못했어요. Node.js가 설치되어 있는지 확인해 주세요.' }
  # /k keeps the window open, so a failed start leaves its error readable. Closing the window stops the server.
  Start-Process cmd.exe -WorkingDirectory $root -WindowStyle Minimized -ArgumentList "/k title LIEU 서버 - 이 창을 닫으면 서버가 꺼집니다 && npm run dev -- --port $Port --strictPort --host 127.0.0.1"
  $deadline = (Get-Date).AddSeconds(60)
  while (-not (Test-Lieu)) {
    if ((Get-Date) -gt $deadline) { Stop-WithMessage "서버가 60초 안에 켜지지 않았어요. 작업 표시줄의 'LIEU 서버' 창에서 오류를 확인해 주세요." }
    Start-Sleep -Milliseconds 500
  }
}

if ($NoBrowser) { exit 0 }

$chrome = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe" |
  Where-Object { Test-Path $_ } | Select-Object -First 1
if ($chrome) { Start-Process $chrome -ArgumentList "--profile-directory=`"$chromeProfile`"", $url } else { Start-Process $url }
