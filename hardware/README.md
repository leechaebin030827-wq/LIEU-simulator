# LIEU hardware control reset

Reset on 2026-11-01.

The active project currently contains no physical transport, device mapping,
motor calibration, firmware, or output command implementation. The simulator
and sequence preview remain available, but physical output is permanently
locked in the web application.

The previous implementation and calibration evidence are preserved in:

- `backups/hardware-control-before-reset-2026-11-01.zip`
- `backups/LIEU_U2D2_STARTER_2026-11-01.zip`

## Reconnection order

1. Flash `firmware/LIEU_STAGE0_DISCOVERY` and verify read-only USB identity reporting.
2. Confirm one controller and one motor ID with torque disabled.
3. Record a fresh zero/reference value without moving the motor.
4. Add one bounded, low-speed axis command and verify its feedback.
5. Repeat per axis; do not share calibration between axes.
6. Add eyes and ring only after motor communication is stable.
7. Connect timeline playback last.

Do not restore old calibration values into an active controller without a new
physical verification.

### Stage 0 invariant

`LIEU_STAGE0_DISCOVERY` contains no motor, LED, eye, I2C, Wi-Fi, or output-pin
code. It only prints a USB serial identity once per second and discards input.

### Stage 1 invariant

`LIEU_STAGE1_SHIELD_DISCOVERY` initializes only the DYNAMIXEL Shield bus. Its
only bus write is Torque Enable = 0, broadcast and repeated per discovered ID.
It may ping and read identity, position, and torque state. It cannot enable
torque or write any motion parameter or goal.

The first successful scan is recorded in `discovery/STAGE1_2026-11-01.json`.
It found four devices at IDs 1, 2, 3, and 4 with torque disabled. Axis ownership
remains deliberately unassigned.

The user-positioned torque-off zero candidates are recorded separately in
`discovery/STAGE2_ZERO_REFERENCES_2026-11-01.json`. They are references only,
not motion limits or authorization to enable torque. Rail remains command-locked.

`LIEU_STAGE2_BATCH_TELEMETRY` uses the mapped IDs to report all four raw
positions at 5 Hz while repeatedly forcing torque off. It accepts no commands
and is used to capture multiple manual direction checks in one session.

`LIEU_STAGE3_YAW_HOLD` is the first powered validation. It accepts only
`HOLD YAW`, sets the goal to the current measured position before torque-on,
holds for three seconds, monitors errors, then releases automatically. It has
also gained the separately gated `NUDGE YAW` validation after the hold test
passed: +50 raw, return to start, then release. IDs 2, 3, and 4 remain off.

`LIEU_STAGE3_TILT_HOLD` independently validates a three-second stationary hold
for ID 2. It has no movement command and keeps Yaw, Body, and Rail torque-off.

`LIEU_STAGE3_BODY_RAIL_TEST` stages stationary hold and tiny round-trip tests
for Body and Rail. Each exact command releases every axis before setup and
again on completion, timeout, or fault.

`LIEU_STAGE4_SAFE_CONTROLLER` is the first reusable controller. Yaw is limited
to its observed ±20-raw commissioning window; it permits only one active axis, enforces the powered-test windows and
per-command step limits, and releases all torque after a 750 ms host watchdog.

### Whole-turn recovery (STAGE5/6/7 controller, 2026-11-02)

The motors only remember their angle within one motor turn; the turn count is
lost when a motor loses power. Yaw, Body and Rail use several turns. The
controller keeps every axis' last position in the board's EEPROM and, on boot
or when a torque-off reading jumps by more than half a turn, adds the lost
whole turns back through the motor's Homing Offset (prints `TURNS axis=...`).
`INFO` reports `TURNS saved=... fixes=... last1..4=...`. Do not turn the
mechanism by hand more than half a motor turn while it is unpowered
(about Yaw 30°, Body 50°, Rail 3 cm).

Only motors that really lost power are corrected: a checked motor carries a
mark in Goal PWM (PWM Limit − 1, reset at motor power-up). A board-only reset
(USB replug, upload) trusts the motor's own count. Before this, a board reset
after a session cut off mid-move compared against a stale saved position and
shifted Body by a whole turn (fixed 2026-11-02). `INFO` prints a `HOMING` line
(offset and mark per axis, all offsets normally 0); `TURNFIX <AXIS> <turns>`
shifts a released axis' frame by whole turns to repair such a shift.

### Ring resolution (2026-11-02)

`RING <192 hex> <scale/10000>` carries full-resolution colour and the power
scale; the controller scales it and spatially dithers (a value between two
levels lights that fraction of the 24 LEDs one level higher), giving ~24x finer
brightness steps at the 35% cap. RING frames arrive ~10 times a second; the
controller glides between them and redraws when the host ends a tick with a
`D` line (~29 redraws/s instead of ~9). `ring.show()` blocks interrupts ~1 ms,
so it only runs right after `D` plus 2 ms of silence: redrawing at arbitrary
moments lost 3-10% of serial lines, this rule 5 of 6831 in a 90 s test. A host
that sends no `D` gets one redraw per RING line. A test host must keep reading
the board's output, or the PC-side buffer fills and the R4 WiFi USB bridge
stalls (seen twice with a harness that did not read).

## U2D2 replaces the DYNAMIXEL Shield (2026-11-02)

```text
Chrome/Edge (localhost)
  ├─ USB Web Serial → ROBOTIS U2D2 (VID 0403 / PID 6014, 115200, Protocol 2.0) → DYNAMIXEL ID 1-4
  └─ USB Web Serial → Arduino UNO R4 WiFi (460800) → eyes 0x70/0x71 + RGBW ring D6
```

- The STAGE7 motor controller now runs in the page: `src/runtime/dxlController.ts`
  (port of `LIEU_STAGE5_TIMELINE_CONTROLLER` built with `LIEU_STAGE7_CALIBRATED`), on top of
  `src/runtime/dxlBus.ts` (Protocol 2.0 packets, CRC, byte stuffing, Sync Read/Write). Same
  limits, arm sequence, 100 Hz stream with speed caps, 100 ms playout buffer, 750 ms / 5 s
  watchdogs, tracking timeout and whole-turn recovery. The text protocol is unchanged, so the
  rest of the app did not change.
- Whole-turn recovery keeps the last positions in this browser's localStorage
  (`lieu.dxlTurns.v1`) instead of the board's EEPROM. A different browser or PC starts from the
  table's default pose, as a fresh board did. The Goal PWM mark works as before.
- New since the page (not firmware) owns the motors: each motor's Bus Watchdog (address 98) is
  set to 2 s at arm, so a frozen page stops the motors; a loop gap of 2 s releases torque
  (auto re-arm while playing), and closing the page broadcasts Torque Enable = 0 at once.
  `INFO` reports `bus_watchdog=ok|unsupported`.
- UNO R4: flash `firmware/LIEU_STAGE8_LIGHTS_ONLY` (no motor code; needs Adafruit NeoPixel).
  It reports `LTEL eyes=.. lights=.. i2c=.. bad=..` every 0.5 s while the app talks to it.
- Connect both from the 하드웨어 menu: "U2D2 연결 (모터)" and "UNO R4 연결 (눈·링)".
- Tilt diagnostics (`TILT_TEST`, `TILT_GAIN`) were not ported; Tilt still gets P 650 / I 0 / D 0 at arm.
- Windows: set the U2D2's FTDI latency timer to 1 ms (Device Manager → USB Serial Port →
  Port Settings → Advanced) for faster status reads. 16 ms (default) also works.
- Motor power must come from the external supply, never from USB 5 V.

> Note: `firmware/LIEU_WIFI_SAFE_LOCKED/` may remain as an empty directory while
> another Windows process holds it open. It contains no active source files.
