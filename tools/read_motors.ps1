# Read-only DYNAMIXEL Protocol 2.0 probe over the U2D2 (no writes).
param([string]$Port = 'COM4')
$ErrorActionPreference = 'Stop'

function Crc16([byte[]]$d, [int]$n) {
  $crc = 0
  for ($k = 0; $k -lt $n; $k++) {
    $crc = $crc -bxor ([int]$d[$k] -shl 8)
    for ($i = 0; $i -lt 8; $i++) { if ($crc -band 0x8000) { $crc = (($crc -shl 1) -bxor 0x8005) -band 0xffff } else { $crc = ($crc -shl 1) -band 0xffff } }
  }
  $crc
}

$p = New-Object System.IO.Ports.SerialPort $Port, 115200
$p.ReadTimeout = 200
$p.Open()

function ReadReg([int]$id, [int]$addr, [int]$size, [bool]$signed) {
  $body = [byte[]](0xFF, 0xFF, 0xFD, 0x00, $id, 7, 0, 0x02, ($addr -band 0xff), ($addr -shr 8), $size, 0, 0, 0)
  $c = Crc16 $body 12; $body[12] = $c -band 0xff; $body[13] = $c -shr 8
  $p.DiscardInBuffer(); $p.Write($body, 0, $body.Length)
  $want = 11 + $size; $buf = New-Object byte[] 64; $got = 0
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($got -lt $want -and $sw.ElapsedMilliseconds -lt 150) { if ($p.BytesToRead) { $got += $p.Read($buf, $got, [Math]::Min($p.BytesToRead, 64 - $got)) } else { Start-Sleep -Milliseconds 2 } }
  if ($got -lt $want -or $buf[4] -ne $id -or $buf[7] -ne 0x55) { return $null }
  $v = 0; for ($i = $size - 1; $i -ge 0; $i--) { $v = $v * 256 + $buf[9 + $i] }
  if ($signed -and $v -ge [Math]::Pow(2, 8 * $size - 1)) { $v -= [Math]::Pow(2, 8 * $size) }
  [int64]$v
}

$names = @{ 1 = 'YAW'; 2 = 'TILT'; 3 = 'BODY'; 4 = 'RAIL' }
foreach ($id in 1..4) {
  $present = ReadReg $id 132 4 $true
  $homing = ReadReg $id 20 4 $true
  $torque = ReadReg $id 64 1 $false
  $goalPwm = ReadReg $id 100 2 $false
  $pwmLimit = ReadReg $id 36 2 $false
  $marked = if ($pwmLimit -and $goalPwm -eq $pwmLimit - 1) { 'marked' } else { 'unmarked' }
  "{0,-5} id={1} present={2} homing={3} torque={4} {5}" -f $names[$id], $id, $present, $homing, $torque, $marked
}
$p.Close()
