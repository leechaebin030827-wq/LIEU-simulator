/*
 * LIEU Stage 8: eyes and ring only (DYNAMIXEL Shield removed, 2026-11-02).
 * The motors are driven by the web app through a ROBOTIS U2D2 on its own USB
 * port (src/runtime/dxlController.ts). This board has no motor code at all.
 * Light handling (EYES / RING / D / LIGHTS_OFF) is unchanged from STAGE5/7.
 */

#include <Wire.h>
#include <WDT.h>
#include <Adafruit_NeoPixel.h>

// If anything stalls the loop (an I2C lock-up from the eye matrices), the
// hardware watchdog restarts the chip. INFO reports whether that happened.
static const uint32_t HW_WATCHDOG_MS = 2000;
static const unsigned int I2C_TIMEOUT_US = 5000;
// 100 kHz: the eye wiring changed when the DYNAMIXEL Shield came off, and 400 kHz garbled frames
// (wrong dots, flicker, a matrix going dark). I2CHZ <hz> changes it for this session to compare.
uint32_t i2cHz = 100000;
bool resetByWatchdog = false;

// Eyes (two HT16K33 8x8 on I2C A4/A5) and the 24px SK6812 RGBW ring on D6.
static const uint8_t PIN_RING = 6;
static const uint8_t RING_COUNT = 24;
static const uint8_t EYE_ADDR[2] = {0x70, 0x71};
static const unsigned long LIGHT_WATCHDOG_MS = 5000;
static const uint8_t IDLE_EYE_L[8] = {0, 16, 56, 56, 56, 56, 16, 0};
static const uint8_t IDLE_EYE_R[8] = {0, 8, 28, 28, 28, 28, 8, 0};
Adafruit_NeoPixel ring(RING_COUNT, PIN_RING, NEO_GRBW + NEO_KHZ800);
uint8_t eyeDim[2] = {255, 255};
// Eyes received but not yet sent to the matrices: the I2C transfer waits for the quiet after the
// host's burst, so its interrupts never cost bytes of the RING line that follows EYES in a tick.
uint8_t pendingEyeRows[16], pendingEyeDim[2];
bool eyesPending = false;
bool lightsActive = false;
unsigned long lastLightMs = 0;
uint32_t i2cErrors = 0;
// ring.show() blocks interrupts for ~1 ms and the UART drops bytes meanwhile, so the ring is only
// redrawn right after the host's "D" end-of-tick mark (or after a RING line from a host without marks).
bool ringPending = false;
unsigned long lastByteMs = 0;
// Ring values are kept as fractions of a level and spatially dithered; between the ~10 Hz RING
// frames the ring glides from what it shows to the newest frame over the measured frame gap.
float ringFrom[RING_COUNT * 4], ringTo[RING_COUNT * 4];
unsigned long ringGlideStartMs = 0, ringGlideMs = 100, lastRingLineMs = 0, lastDrawMarkMs = 0;
bool ringDrawMarked = false;
uint32_t ringDraws = 0;
static const unsigned long DRAW_MARK_FRESH_MS = 500;
static const unsigned long DRAW_QUIET_MS = 2;
static const unsigned long DRAW_LATE_MS = 10;
uint32_t badLines = 0;

char commandBuffer[240]; // RING carries 96 bytes as 192 hex characters
uint16_t commandLength = 0;

static void htCommand(uint8_t addr, uint8_t command) {
  Wire.beginTransmission(addr);
  Wire.write(command);
  if (Wire.endTransmission() != 0) ++i2cErrors;
}

static void eyeInit(uint8_t side) {
  htCommand(EYE_ADDR[side], 0x21); // oscillator on
  htCommand(EYE_ADDR[side], 0x81); // display on, no blink
  eyeDim[side] = 255;
}

// What each matrix should show, so it can be checked and redrawn (see eyeRefresh).
uint8_t shownRows[2][8];
uint8_t shownDim[2] = {13, 13};
uint32_t eyeMismatches = 0;   // display RAM read back different from what was written
uint32_t eyeRewrites = 0;     // re-init + rewrite after a mismatch
static const unsigned long EYE_REFRESH_MS = 1000;
unsigned long lastEyeRefreshMs = 0;

static bool eyeWriteRam(uint8_t side, const uint8_t* rows) {
  Wire.beginTransmission(EYE_ADDR[side]);
  Wire.write((uint8_t)0);
  for (uint8_t row = 0; row < 8; ++row) { Wire.write(rows[row]); Wire.write((uint8_t)0); }
  if (Wire.endTransmission() != 0) { ++i2cErrors; return false; }
  return true;
}

// Reads the 16 display RAM bytes back: only the even bytes carry the 8 columns used here.
// The pointer is set with a STOP, not a repeated start: on the UNO R4 (Renesas Wire) a
// repeated-start read returned only the first two bytes and zeros after them.
static bool eyeRamMatches(uint8_t side, const uint8_t* rows) {
  Wire.beginTransmission(EYE_ADDR[side]);
  Wire.write((uint8_t)0);
  if (Wire.endTransmission() != 0) { ++i2cErrors; return false; }
  if (Wire.requestFrom(EYE_ADDR[side], (uint8_t)16) != 16) { ++i2cErrors; while (Wire.available()) Wire.read(); return false; }
  bool same = true;
  for (uint8_t i = 0; i < 16; ++i) {
    const uint8_t b = (uint8_t)Wire.read();
    if ((i & 1) == 0 && b != rows[i / 2]) same = false;
  }
  return same;
}

// Writes, verifies by reading back, and on a mismatch re-initialises the chip and writes once more.
static void eyeShow(uint8_t side, const uint8_t* rows, uint8_t dim) {
  dim &= 15;
  memcpy(shownRows[side], rows, 8);
  shownDim[side] = dim;
  if (dim != eyeDim[side]) { htCommand(EYE_ADDR[side], 0xE0 | dim); eyeDim[side] = dim; }
  if (eyeWriteRam(side, rows) && eyeRamMatches(side, rows)) return;
  ++eyeMismatches;
  eyeInit(side);
  htCommand(EYE_ADDR[side], 0xE0 | dim); eyeDim[side] = dim;
  ++eyeRewrites;
  if (!eyeWriteRam(side, rows) || !eyeRamMatches(side, rows)) ++eyeMismatches;
}

// Once a second: oscillator, display-on and brightness again, and the current picture redrawn. A
// glitch that switched a matrix off or changed its setup can then last at most a second.
static void eyeRefresh() {
  for (uint8_t side = 0; side < 2; ++side) {
    htCommand(EYE_ADDR[side], 0x21);
    htCommand(EYE_ADDR[side], 0x81);
    htCommand(EYE_ADDR[side], 0xE0 | shownDim[side]); eyeDim[side] = shownDim[side];
    eyeShow(side, shownRows[side], shownDim[side]);
  }
}

// EYEDUMP: writes a known pattern to the left matrix and prints the 16 RAM bytes read back, two ways.
static void eyeDump() {
  static const uint8_t pattern[8] = {0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80};
  eyeWriteRam(0, pattern);
  for (uint8_t way = 0; way < 2; ++way) {
    Wire.beginTransmission(EYE_ADDR[0]);
    Wire.write((uint8_t)0);
    const uint8_t e = Wire.endTransmission(way == 0 ? false : true);
    const uint8_t n = Wire.requestFrom(EYE_ADDR[0], (uint8_t)16);
    Serial.print(F("EYEDUMP way=")); Serial.print(way == 0 ? F("restart") : F("stop"));
    Serial.print(F(" end=")); Serial.print(e); Serial.print(F(" n=")); Serial.print(n); Serial.print(F(" data="));
    while (Wire.available()) { const uint8_t b = Wire.read(); if (b < 16) Serial.print('0'); Serial.print(b, HEX); Serial.print(' '); }
    Serial.println();
  }
  eyeShow(0, shownRows[0], shownDim[0]);
}

// EYETEST: writes 200 patterns to each matrix and reads each back. Reports per side.
static void eyeTest() {
  for (uint8_t side = 0; side < 2; ++side) {
    uint16_t ok = 0, bad = 0, nack = 0;
    uint8_t rows[8];
    for (uint16_t n = 0; n < 200; ++n) {
      for (uint8_t r = 0; r < 8; ++r) rows[r] = (uint8_t)((n * 37 + r * 91 + side * 53) ^ (n >> 1));
      if (!eyeWriteRam(side, rows)) { ++nack; continue; }
      if (eyeRamMatches(side, rows)) ++ok; else ++bad;
      WDT.refresh();
    }
    Serial.print(F("EYETEST side=")); Serial.print(side ? F("R") : F("L"));
    Serial.print(F(" ok=")); Serial.print(ok);
    Serial.print(F(" bad=")); Serial.print(bad);
    Serial.print(F(" nack=")); Serial.println(nack);
  }
  eyeShow(0, shownRows[0], shownDim[0]);
  eyeShow(1, shownRows[1], shownDim[1]);
}

static bool eyePresent(uint8_t side) {
  Wire.beginTransmission(EYE_ADDR[side]);
  return Wire.endTransmission() == 0;
}

static void lightsIdle() {
  eyesPending = false;
  eyeShow(0, IDLE_EYE_L, 13);
  eyeShow(1, IDLE_EYE_R, 13);
  ring.clear();
  ring.show();
  for (uint8_t b = 0; b < RING_COUNT * 4; ++b) ringFrom[b] = ringTo[b] = 0;
  ringPending = false;
  lightsActive = false;
}

static float ringGlideAt(uint8_t b, unsigned long now) {
  const float u = min(1.0f, (float)(now - ringGlideStartMs) / (float)ringGlideMs);
  return ringFrom[b] + (ringTo[b] - ringFrom[b]) * u;
}

// Draws the glide position for now, spatially dithered.
static void ringDraw(unsigned long now) {
  uint8_t level[4];
  for (uint8_t i = 0; i < RING_COUNT; ++i) {
    const float threshold = fmodf(i * 0.6180339f + 0.5f, 1.0f); // golden-ratio order: evenly spread
    for (uint8_t c = 0; c < 4; ++c) {
      const float want = constrain(ringGlideAt(4 * i + c, now), 0.0f, 255.0f);
      const float base = floorf(want);
      level[c] = (uint8_t)min(255.0f, base + (want - base > threshold ? 1.0f : 0.0f));
    }
    ring.setPixelColor(i, ring.Color(level[0], level[1], level[2], level[3]));
  }
  ring.show();
  ++ringDraws;
}

static int8_t hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

static bool parseHex(const char* text, uint8_t* out, uint8_t count) {
  if (!text || strlen(text) != (size_t)count * 2) return false;
  for (uint8_t i = 0; i < count; ++i) {
    const int8_t hi = hexValue(text[2 * i]), lo = hexValue(text[2 * i + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = (uint8_t)(hi << 4 | lo);
  }
  return true;
}

// EYES <16 hex left rows><16 hex right rows> <dimL 0-15> <dimR 0-15>
static void handleEyes() {
  uint8_t rows[16];
  char* rowText = strtok(nullptr, " ");
  char* dimL = strtok(nullptr, " ");
  char* dimR = strtok(nullptr, " ");
  if (!parseHex(rowText, rows, 16) || !dimL || !dimR) { Serial.println(F("REFUSE reason=bad-eyes")); return; }
  memcpy(pendingEyeRows, rows, sizeof(rows));
  pendingEyeDim[0] = (uint8_t)strtol(dimL, nullptr, 10);
  pendingEyeDim[1] = (uint8_t)strtol(dimR, nullptr, 10);
  eyesPending = true;
  lightsActive = true;
  lastLightMs = millis();
}

// RING <192 hex: 24 x R,G,B,W> [scale in 1/10000]: full-resolution colour and the power-budget
// scale the host computed. Without the scale the values are taken as already scaled.
static void handleRing() {
  uint8_t px[RING_COUNT * 4];
  if (!parseHex(strtok(nullptr, " "), px, sizeof(px))) { Serial.println(F("REFUSE reason=bad-ring")); return; }
  const char* scaleText = strtok(nullptr, " ");
  const float scale = scaleText ? constrain(strtol(scaleText, nullptr, 10), 0L, 10000L) / 10000.0f : 1.0f;
  const unsigned long now = millis();
  for (uint8_t b = 0; b < RING_COUNT * 4; ++b) ringFrom[b] = ringGlideAt(b, now);
  for (uint8_t b = 0; b < RING_COUNT * 4; ++b) ringTo[b] = px[b] * scale;
  const unsigned long gap = now - lastRingLineMs;
  ringGlideMs = gap > 250 ? 100 : max(30UL, gap);
  ringGlideStartMs = lastRingLineMs = now;
  if (now - lastDrawMarkMs > DRAW_MARK_FRESH_MS) ringPending = true; // host without "D" marks
  lightsActive = true;
  lastLightMs = now;
}

static void printInfo() {
  Serial.println(F("INFO controller=LIEU-STAGE8 mode=lights-only motors=u2d2"));
  Serial.print(F("LIGHTS eyeL=0x70:")); Serial.print(eyePresent(0) ? F("ok") : F("MISSING"));
  Serial.print(F(" eyeR=0x71:")); Serial.print(eyePresent(1) ? F("ok") : F("MISSING"));
  Serial.print(F(" ring=D6x")); Serial.print(RING_COUNT);
  Serial.print(F(" i2c_errors=")); Serial.print(i2cErrors);
  Serial.print(F(" bad_lines=")); Serial.print(badLines);
  Serial.print(F(" ring_draws=")); Serial.println(ringDraws);
  Serial.print(F("EYES_CHECK i2c_hz=")); Serial.print(i2cHz);
  Serial.print(F(" readback_mismatch=")); Serial.print(eyeMismatches);
  Serial.print(F(" rewrites=")); Serial.println(eyeRewrites);
  Serial.print(F("LAST_RESET watchdog=")); Serial.println(resetByWatchdog ? F("yes") : F("no"));
}

// Lines may end with " ~HH" (low byte of the character sum before it); a damaged line is dropped.
static bool checksumOk() {
  char* tilde = strrchr(commandBuffer, '~');
  if (!tilde || tilde == commandBuffer || tilde[-1] != ' ') return true;
  uint8_t expected[1];
  if (!parseHex(tilde + 1, expected, 1)) return false;
  uint8_t sum = 0;
  for (char* c = commandBuffer; c < tilde - 1; ++c) sum += (uint8_t)*c;
  tilde[-1] = '\0';
  return sum == expected[0];
}

static void handleCommand() {
  commandBuffer[commandLength] = '\0';
  if (!checksumOk()) { ++badLines; commandLength = 0; return; }
  char* command = strtok(commandBuffer, " ");
  if (!command) { commandLength = 0; return; }
  if (strcmp(command, "D") == 0) { ringDrawMarked = true; lastDrawMarkMs = millis(); } // end of a host tick: safe to draw
  else if (strcmp(command, "HOST") == 0) {} // keep-alive: a host is reading (see printTelemetry)
  else if (strcmp(command, "INFO") == 0) printInfo();
  else if (strcmp(command, "EYES") == 0) handleEyes();
  else if (strcmp(command, "RING") == 0) handleRing();
  else if (strcmp(command, "LIGHTS_OFF") == 0) lightsIdle();
  else if (strcmp(command, "EYETEST") == 0) eyeTest();
  else if (strcmp(command, "EYEDUMP") == 0) eyeDump();
  else if (strcmp(command, "I2CHZ") == 0) {
    char* hzText = strtok(nullptr, " ");
    const long hz = hzText ? strtol(hzText, nullptr, 10) : 0;
    if (hz != 50000 && hz != 100000 && hz != 400000) Serial.println(F("REFUSE reason=bad-i2chz"));
    else { i2cHz = (uint32_t)hz; Wire.setClock(i2cHz); Serial.print(F("I2CHZ ")); Serial.println(i2cHz); }
  }
  else Serial.println(F("REFUSE reason=unknown-command"));
  commandLength = 0;
}

// Status line for the app every 0.5 s, only while a host is talking to the board: unread output
// piles up in the UNO R4 WiFi's USB bridge until it hangs.
//   LTEL eyes=1,1 lights=1 i2c=0 bad=0
static const unsigned long TELEMETRY_MS = 500;
static const unsigned long HOST_LISTENING_MS = 3000;
unsigned long lastTelemetryMs = 0;

static void printTelemetry() {
  if (lastByteMs == 0 || millis() - lastByteMs > HOST_LISTENING_MS) return;
  if (millis() - lastTelemetryMs < TELEMETRY_MS) return;
  lastTelemetryMs = millis();
  Serial.print(F("LTEL eyes=")); Serial.print(eyePresent(0) ? 1 : 0); Serial.print(','); Serial.print(eyePresent(1) ? 1 : 0);
  Serial.print(F(" lights=")); Serial.print(lightsActive ? 1 : 0);
  Serial.print(F(" i2c=")); Serial.print(i2cErrors);
  Serial.print(F(" bad=")); Serial.print(badLines);
  Serial.print(F(" rb=")); Serial.print(eyeMismatches);
  Serial.print(F(" rw=")); Serial.println(eyeRewrites);
}

void setup() {
  // RSTSR1 bit 1 (WDTRF): this start was caused by the watchdog. Clear it for next time.
  resetByWatchdog = (R_SYSTEM->RSTSR1 & 0x02) != 0;
  R_SYSTEM->RSTSR1 = 0;
  Serial.begin(460800); // the app opens the port at the same rate
  const unsigned long began = millis();
  while (!Serial && millis() - began < 1500) {}
  Wire.begin();
  Wire.setClock(i2cHz);
  Wire.setWireTimeout(I2C_TIMEOUT_US, true);
  ring.begin();
  eyeInit(0);
  eyeInit(1);
  lightsIdle();
  WDT.begin(HW_WATCHDOG_MS);
  Serial.println(F("READY LIEU-STAGE8 lights-only"));
}

void loop() {
  WDT.refresh();
  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    lastByteMs = millis();
    if (c == '\n' || c == '\r') { if (commandLength > 0) handleCommand(); }
    else if (commandLength < sizeof(commandBuffer) - 1) commandBuffer[commandLength++] = c;
    else { commandLength = 0; ++badLines; }
  }
  // Eyes go out over I2C only once the burst is in and the line is quiet (see eyesPending).
  if (eyesPending && commandLength == 0 && Serial.available() == 0 && millis() - lastByteMs >= DRAW_QUIET_MS) {
    eyeShow(0, pendingEyeRows, pendingEyeDim[0]);
    eyeShow(1, pendingEyeRows + 8, pendingEyeDim[1]);
    eyesPending = false;
  }
  if (ringDrawMarked && millis() - lastDrawMarkMs > DRAW_LATE_MS) ringDrawMarked = false;
  if ((ringDrawMarked || ringPending) && commandLength == 0 && Serial.available() == 0 && millis() - lastByteMs >= DRAW_QUIET_MS) {
    if (lightsActive && (ringPending || millis() - ringGlideStartMs <= ringGlideMs + 20)) ringDraw(millis());
    ringDrawMarked = ringPending = false;
  }
  if (lightsActive && millis() - lastLightMs > LIGHT_WATCHDOG_MS) lightsIdle();
  // In the quiet after a burst, like the eye writes themselves.
  if (millis() - lastEyeRefreshMs >= EYE_REFRESH_MS && !eyesPending && commandLength == 0 && Serial.available() == 0 && millis() - lastByteMs >= DRAW_QUIET_MS) {
    lastEyeRefreshMs = millis();
    eyeRefresh();
  }
  printTelemetry();
}
