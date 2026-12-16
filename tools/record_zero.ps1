# Record the robot's CURRENT physical pose as the 0 pose in each motor's Homing Offset (EEPROM).
# The robot must already stand at the 0 pose (placed by hand, torque off). After this, at that pose
# each motor reads exactly the calibrated center (SAFE_RAW in src/runtime/hardwareMap.ts), and
# public/zero-reference.json holds the new Homing Offsets: the app refuses to arm whenever a motor's
# offset differs from that file. Close every LIEU tab first (the U2D2 port must be free).
# Usage (from the project folder):  powershell -File tools/record_zero.ps1 [-DryRun]
param([string]$Port = 'COM4', [switch]$DryRun)
$ErrorActionPreference = 'Stop'

function Crc16([byte[]]$d, [int]$n) {
  $crc = 0
  for ($k = 0; $k -lt $n; $k++) {
    $crc = $crc -bxor ([int]$d[$k] -shl 8)
    for ($i = 0; $i -lt 8; $i++) { if ($crc -band 0x8000) { $crc = (($crc -shl 1) -bxor 0x8005) -band 0xffff } else { $crc = ($crc -shl 1) -band 0xffff } }
  }
  $crc
}
function Packet([int]$id, [int]$inst, [int[]]$params) {
  $len = $params.Count + 3
  $b = New-Object byte[] (10 + $params.Count)
  $b[0] = 0xFF; $b[1] = 0xFF; $b[2] = 0xFD; $b[3] = 0; $b[4] = $id; $b[5] = $len -band 0xff; $b[6] = $len -shr 8; $b[7] = $inst
  for ($i = 0; $i -lt $params.Count; $i++) { $b[8 + $i] = [byte]($params[$i] -band 0xff) }
  $c = Crc16 $b ($b.Length - 2); $b[$b.Length - 2] = $c -band 0xff; $b[$b.Length - 1] = $c -shr 8
  $b
}
function Le([int64]$v, [int]$size) { $out = @(); for ($i = 0; $i -lt $size; $i++) { $out += [int](($v -shr (8 * $i)) -band 0xff) }; $out }

$p = New-Object System.IO.Ports.SerialPort $Port, 115200
$p.Open()
function Xfer([byte[]]$pkt, [int]$want) {
  $p.DiscardInBuffer(); $p.Write($pkt, 0, $pkt.Length)
  if ($want -le 0) { return $null }
  $buf = New-Object byte[] 64; $got = 0; $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($got -lt $want -and $sw.ElapsedMilliseconds -lt 150) { if ($p.BytesToRead) { $got += $p.Read($buf, $got, [Math]::Min($p.BytesToRead, 64 - $got)) } else { Start-Sleep -Milliseconds 2 } }
  if ($got -lt $want) { return $null }
  $buf
}
function ReadReg([int]$id, [int]$addr, [int]$size, [bool]$signed) {
  $r = Xfer (Packet $id 0x02 (@((Le $addr 2)) + @((Le $size 2)))) (11 + $size)
  if (-not $r -or $r[4] -ne $id -or $r[7] -ne 0x55 -or ($r[8] -band 0x7f)) { throw "read failed id=$id addr=$addr" }
  $v = [int64]0; for ($i = $size - 1; $i -ge 0; $i--) { $v = $v * 256 + $r[9 + $i] }
  if ($signed -and $v -ge [Math]::Pow(2, 8 * $size - 1)) { $v -= [Math]::Pow(2, 8 * $size) }
  $v
}
function WriteReg([int]$id, [int]$addr, [int64]$value, [int]$size) {
  $r = Xfer (Packet $id 0x03 (@((Le $addr 2)) + @((Le $value $size)))) 11
  if (-not $r -or $r[4] -ne $id -or ($r[8] -band 0x7f)) { throw "write failed id=$id addr=$addr value=$value" }
}

$axes = @(
  @{ id = 1; name = 'YAW';  center = 1323 },
  @{ id = 2; name = 'TILT'; center = 2038 },
  @{ id = 3; name = 'BODY'; center = -1697 },
  @{ id = 4; name = 'RAIL'; center = 1177 }
)
try {
  [void](Xfer (Packet 0xFE 0x03 @(64, 0, 0)) 0)   # torque off, all motors
  Start-Sleep -Milliseconds 50
  foreach ($a in $axes) {
    $a.present = ReadReg $a.id 132 4 $true
    $a.homing = ReadReg $a.id 20 4 $true
    $a.torque = ReadReg $a.id 64 1 $false
    if ($a.torque -ne 0) { throw "$($a.name) torque still on" }
    $a.newHoming = $a.homing + ($a.center - $a.present)
    "{0} present={1} homing={2} -> new homing={3} (shift {4})" -f $a.name, $a.present, $a.homing, $a.newHoming, ($a.center - $a.present)
  }
  if ($DryRun) { "DRY RUN: nothing written"; return }
  foreach ($a in $axes) {
    WriteReg $a.id 20 $a.newHoming 4
    Start-Sleep -Milliseconds 20
    $now = ReadReg $a.id 132 4 $true
    $limit = ReadReg $a.id 36 2 $false
    WriteReg $a.id 100 ($limit - 1) 2      # mark: checked since this power-up (controller trusts its count)
    "{0} now reads {1} (0 pose = {2}) {3}" -f $a.name, $now, $a.center, $(if ([Math]::Abs($now - $a.center) -le 2) { 'OK' } else { 'MISMATCH' })
    $a.recorded = ReadReg $a.id 20 4 $true
  }
  $ref = [ordered]@{
    schema = 'lieu.zero-reference/v1'
    recordedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm')
    how = 'Robot placed at the front 0 pose by hand (torque off); each motor''s Homing Offset set so that pose reads the calibrated centers (tools/record_zero.ps1). The app refuses to arm when a motor''s Homing Offset differs from this (or it lost power) until the 0 pose is confirmed again.'
    centers = [ordered]@{ yaw = $axes[0].center; tilt = $axes[1].center; body = $axes[2].center; rail = $axes[3].center }
    homingOffset = [ordered]@{ yaw = $axes[0].recorded; tilt = $axes[1].recorded; body = $axes[2].recorded; rail = $axes[3].recorded }
  }
  $json = $ref | ConvertTo-Json -Depth 4
  [IO.File]::WriteAllText((Join-Path (Get-Location) 'public\zero-reference.json'), $json + "`n", (New-Object Text.UTF8Encoding $false))
  "public/zero-reference.json updated"
} finally { $p.Close() }
