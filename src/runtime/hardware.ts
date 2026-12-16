import type { DesiredState, MotionState } from '../engine/types';
import { motionToSafeRaw, SAFE_RAW, type SafeRawFrame } from './hardwareMap';
import { lightLines } from './lightMap';
import { formatIncident, incidents, reportIncident } from './incidents';
import { setHardwareOutputsEnabled } from './outputGate';
import { DxlBus, isU2D2, U2D2_PID, U2D2_VID } from './dxlBus';
import { DxlController, type LightsInfo, type MotorMemory } from './dxlController';

/**
 * Two USB devices since 2026-11-02 (the DYNAMIXEL Shield is gone):
 *  - ROBOTIS U2D2 -> DYNAMIXEL IDs 1-4. The motor controller that used to be the UNO firmware
 *    now runs in this page (dxlController.ts) and speaks the same text protocol.
 *  - Arduino UNO R4 WiFi -> eyes and ring only (firmware LIEU_STAGE8_LIGHTS_ONLY).
 */

export type SafeAxis = 'yaw' | 'tilt' | 'body' | 'rail';

/** Controller PLAYOUT_DELAY_MS: motion frames are evaluated this far ahead so the robot stays on the video. */
export const HARDWARE_PLAYOUT_SEC = 0.1;

type SerialReader = ReadableStreamDefaultReader<Uint8Array>;
type SerialWriter = WritableStreamDefaultWriter<Uint8Array>;
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
};
type SerialLike = EventTarget & {
  requestPort(options?: unknown): Promise<SerialPortLike>;
  getPorts(): Promise<SerialPortLike[]>;
};
const ARDUINO_VENDOR_ID = 0x2341;

export type HardwareStatus = {
  /** Either device is open (motors or lights). */
  connected: boolean;
  /** U2D2 open: the motor controller answers. */
  motors: boolean;
  /** UNO R4 open: eyes and ring. */
  lights: boolean;
  busy: boolean;
  message: string;
  activeAxis: SafeAxis | null;
  playbackArmed: boolean;
  raw: Record<SafeAxis, number | null>;
  goal: number | null;
  torque: string;
  /** Latest TEL line from the controller (every 0.5 s), for the 활성상태 tab. */
  telemetry: Telemetry | null;
  /** Motors whose 0 is not trusted (lost power, ...): the timeline will not arm until returnToZero settles them. */
  needsZero: SafeAxis[];
  /** returnToZero is working out turn counts or gliding to the 0 pose. */
  zeroReturning: boolean;
  /** Axes returnToZero could not settle on its own: place them near the 0 pose by hand, then returnToZero(true). */
  zeroHand: SafeAxis[];
};

/** Per motor in ID order 1..4 (yaw, tilt, body, rail). present is null when the motor did not answer. */
export type Telemetry = {
  at: number;
  mode: 'ALL' | 'SINGLE' | 'OFF';
  responded: number;
  present: (number | null)[];
  goal: number[];
  alert: boolean[];
  torque: boolean[];
  eyes: [boolean, boolean];
  lightsActive: boolean;
  i2cErrors: number;
  badLines: number;
};

export function parseTelemetry(line: string, at: number): Telemetry | null {
  const m = line.match(/^TEL mode=(ALL|SINGLE|OFF) rx=(\d) p=([-\dx,]+) g=([-\d,]+) alert=([01,]+) torque=([01]{4}) eyes=([01]),([01]) lights=([01]) i2c=(\d+) bad=(\d+)$/);
  if (!m) return null;
  return {
    at, mode: m[1] as Telemetry['mode'], responded: Number(m[2]),
    present: m[3].split(',').map((v) => (v === 'x' ? null : Number(v))),
    goal: m[4].split(',').map(Number),
    alert: m[5].split(',').map((v) => v === '1'),
    torque: m[6].split('').map((v) => v === '1'),
    eyes: [m[7] === '1', m[8] === '1'],
    lightsActive: m[9] === '1', i2cErrors: Number(m[10]), badLines: Number(m[11]),
  };
}

/** The lights board's status line: LTEL eyes=1,1 lights=1 i2c=0 bad=0 [rb=0 rw=0] (rb: eye RAM read back wrong). */
export function parseLightsTelemetry(line: string): LightsInfo | null {
  const m = line.match(/^LTEL eyes=([01]),([01]) lights=([01]) i2c=(\d+) bad=(\d+)(?: rb=(\d+) rw=(\d+))?$/);
  if (m?.[6] && Number(m[6]) > eyeReadbackMismatches) reportIncident('link-bad-line', `눈 매트릭스 데이터가 깨져 다시 씀 (${Number(m[6]) - eyeReadbackMismatches}회)`);
  if (m?.[6]) eyeReadbackMismatches = Number(m[6]);
  return m ? { eyes: [m[1] === '1', m[2] === '1'], lights: m[3] === '1', i2c: Number(m[4]), bad: Number(m[5]) } : null;
}

let eyeReadbackMismatches = 0;
const listeners = new Set<() => void>();
let status: HardwareStatus = {
  connected: false,
  motors: false,
  lights: false,
  busy: false,
  message: 'U2D2 · UNO R4 연결 안 됨',
  activeAxis: null,
  playbackArmed: false,
  raw: { yaw: null, tilt: null, body: null, rail: null },
  goal: null,
  torque: '0000',
  telemetry: null,
  needsZero: [],
  zeroReturning: false,
  zeroHand: [],
};
let playbackGoals: SafeRawFrame | null = null;
let tickInFlight = false;
let lightsOn = false;
// Keep-alives ride inside the tick's write (see sendHardwareTick); the interval only sends
// them while no tick goes out (playback stopped).
const HEARTBEAT_MS = 250, HOST_MS = 1000;
let lastKeepAliveAt = 0, lastHostAt = 0, lastTickAt = 0;
const RECONNECT_EVERY_MS = 1500;
let lastEyes = '', lastRing = '', lastLightsSentAt = 0, lastRingSentAt = 0;
const LIGHT_KEEPALIVE_MS = 1000; // firmware blanks the lights after 5 s without a line
// A RING line is ~200 bytes; at 30 Hz it alone used most of the UNO's link, and the
// UNO R4 WiFi's USB bridge has frozen twice under that load. 10 Hz still looks smooth on the LEDs.
const RING_MIN_INTERVAL_MS = 100;
// A write slower than this is reported in the hardware menu (link congestion or a stalled page).
const SLOW_WRITE_MS = 500;
// Timeline torque released only because the host went quiet: re-arm and carry on.
let lastAutoRearmAt = 0;
const AUTO_REARM_GAP_MS = 2000;
let shouldAutoRearm: () => boolean = () => false;
let wasArmedBeforeDrop = false;

/** Live link diagnostics, shown by the dev overlay (window.__lieuStats.hardware). */
export const hardwareStats = { lastFrameAt: 0, framesSent: 0, framesSkipped: 0, ringsSent: 0, lastWriteMs: 0, maxWriteMs: 0, slowWrites: 0, autoRearms: 0, readErrors: 0, lastRelease: '', reconnects: 0, silentReopens: 0, dxl: { packets: 0, timeouts: 0, crcDrops: 0 } };
if (typeof window !== 'undefined') {
  const w = window as Window & { __lieuStats?: Record<string, unknown> };
  w.__lieuStats = { ...(w.__lieuStats ?? {}), hardware: hardwareStats, hardwareStatus: () => status };
}
const LOCKING_REFUSALS = new Set(['axis-not-ready', 'axis-needs-zero', 'timeline-not-active', 'outputs-active', 'axis-not-active', 'zero-return-armed', 'zero-return-read-failed', 'zero-return-write-failed', 'setup-write-refused']);
/** Set by the transport: whether a host-silence release should be re-armed (i.e. still playing). */
export const setAutoRearmCheck = (check: () => boolean) => { shouldAutoRearm = check; };

/** Every status message the hardware menu has shown (REFUSE / RELEASE / NEEDS_ZERO / connection ...), oldest first, so they can be copied later. */
export type HwLogEntry = { at: number; text: string };
const HW_LOG_MAX = 200;
const hwLog: HwLogEntry[] = [];
export const hwMessageLog = (): readonly HwLogEntry[] => hwLog;
export const clearHwMessageLog = () => { hwLog.length = 0; listeners.forEach((listener) => listener()); };

const emit = (patch: Partial<HardwareStatus>) => {
  // Controller refusals/releases are logged every time (pressing the same button twice shows twice); other messages only when they change.
  if (patch.message != null && (patch.message !== status.message || /^(REFUSE|RELEASE) /.test(patch.message))) {
    hwLog.push({ at: Date.now(), text: patch.message });
    if (hwLog.length > HW_LOG_MAX) hwLog.splice(0, hwLog.length - HW_LOG_MAX);
  }
  status = { ...status, ...patch };
  status.connected = status.motors || status.lights;
  listeners.forEach((listener) => listener());
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString('ko-KR', { hour12: false });

/** Plain-text report for the clipboard: current link state, every message so far, and the incident log. */
export function formatHwReport(): string {
  const s = status;
  const axes: SafeAxis[] = ['yaw', 'tilt', 'body', 'rail'];
  const lines = [
    `LIEU 하드웨어 상태 ${new Date().toLocaleString('ko-KR', { hour12: false })}`,
    `U2D2 모터: ${s.motors ? '연결됨' : '연결 안 됨'} · UNO R4 눈·링: ${s.lights ? '연결됨' : '연결 안 됨'}`,
    `4축 타임라인: ${s.playbackArmed ? '준비됨' : '꺼짐'} · 단축 활성: ${s.activeAxis ?? '없음'} · 토크 ${s.torque}`,
    `0점 확인 필요: ${s.needsZero.length ? s.needsZero.join(', ') : '없음'} · 손으로 맞출 축: ${s.zeroHand.length ? s.zeroHand.join(', ') : '없음'} · 0 복귀 중: ${s.zeroReturning ? '예' : '아니오'}`,
    `raw: ${axes.map((a) => `${a}=${s.raw[a] ?? '—'}`).join(' ')}`,
    `마지막 토크 해제 사유: ${hardwareStats.lastRelease || '없음'} · 재연결 ${hardwareStats.reconnects}회 · 자동 재준비 ${hardwareStats.autoRearms}회 · 읽기 오류 ${hardwareStats.readErrors}회`,
    `현재 메시지: ${s.message}`,
    '',
    `메시지 기록 (${hwLog.length})`,
    ...hwLog.map((e) => `${clock(e.at)}  ${e.text}`),
  ];
  const list = incidents();
  if (list.length) lines.push('', `문제 기록 (${list.length})`, ...list.map(formatIncident));
  return lines.join('\n');
}

export const getHwStatus = () => status;
export const subscribeHw = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
export const hwSupported = () => typeof navigator !== 'undefined' && 'serial' in navigator;

const axisFromDevice = (value: string): SafeAxis | null => {
  const axis = value.toLowerCase();
  return axis === 'yaw' || axis === 'tilt' || axis === 'body' || axis === 'rail' ? axis : null;
};

/** A line from the motor controller (same lines the STAGE7 firmware printed). */
function consumeLine(line: string) {
  const telemetry = parseTelemetry(line, performance.now());
  if (telemetry) {
    const before = status.telemetry?.badLines;
    if (before != null && telemetry.badLines > before) reportIncident('link-bad-line', `보드가 깨진 명령 ${telemetry.badLines - before}줄 버림`);
    emit({ telemetry, raw: { yaw: telemetry.present[0], tilt: telemetry.present[1], body: telemetry.present[2], rail: telemetry.present[3] } });
    return;
  }
  const state = line.match(/^STATUS active=(NONE|YAW|TILT|BODY|RAIL|ALL) id1=(-?\d+) id2=(-?\d+) id3=(-?\d+) id4=(-?\d+) torque=([01]{4})(?: goal=(-?\d+)| goal1=(-?\d+) goal2=(-?\d+) goal3=(-?\d+) goal4=(-?\d+))?$/);
  if (state) {
    const all = state[1] === 'ALL';
    const raw = { yaw: Number(state[2]), tilt: Number(state[3]), body: Number(state[4]), rail: Number(state[5]) };
    if (all) playbackGoals = {
      yaw: state[8] == null ? raw.yaw : Number(state[8]),
      tilt: state[9] == null ? raw.tilt : Number(state[9]),
      body: state[10] == null ? raw.body : Number(state[10]),
      rail: state[11] == null ? raw.rail : Number(state[11]),
    };
    emit({
      activeAxis: state[1] === 'NONE' || all ? null : axisFromDevice(state[1]),
      playbackArmed: all,
      raw,
      torque: state[6],
      goal: state[7] == null ? null : Number(state[7]),
      message: all ? '4축 Sync Write 타임라인 준비됨' : 'U2D2 안전 컨트롤러 연결됨',
    });
    if (!all) setHardwareOutputsEnabled(false);
    return;
  }
  const armedAll = line.match(/^ARMED axis=ALL raw1=(-?\d+) raw2=(-?\d+) raw3=(-?\d+) raw4=(-?\d+)$/);
  if (armedAll && status.zeroReturning) {
    // Armed only for the glide to the 0 pose: keep-alives go out, no timeline frames.
    emit({ activeAxis: null, playbackArmed: true, goal: null, torque: '1111', message: '0 자세로 천천히 이동 중…' });
    return;
  }
  if (armedAll) {
    playbackGoals = { yaw: Number(armedAll[1]), tilt: Number(armedAll[2]), body: Number(armedAll[3]), rail: Number(armedAll[4]) };
    emit({ activeAxis: null, playbackArmed: true, goal: null, torque: '1111', message: '4축 Sync Write 타임라인 준비됨' });
    setHardwareOutputsEnabled(true);
    return;
  }
  const armed = line.match(/^ARMED axis=(YAW|TILT|BODY|RAIL) raw=(-?\d+)$/);
  if (armed) { setHardwareOutputsEnabled(false); emit({ activeAxis: axisFromDevice(armed[1]), playbackArmed: false, goal: Number(armed[2]), message: `${armed[1]} Arm` }); return; }
  const goal = line.match(/^GOAL axis=(YAW|TILT|BODY|RAIL) raw=(-?\d+)$/);
  if (goal) { emit({ goal: Number(goal[2]), message: `${goal[1]} 목표 ${goal[2]}` }); return; }
  const needs = line.match(/^NEEDS_ZERO axes=([A-Za-z:,]+)$/);
  if (needs) {
    const items = needs[1] === 'none' ? [] : needs[1].split(',').map((s) => s.split(':') as [string, string]);
    const axes = items.map(([name]) => axisFromDevice(name)).filter((a): a is SafeAxis => !!a);
    const WHY: Record<string, string> = { power: '전원이 꺼졌다 켜짐', ref: '0점 기준값이 바뀜', noref: '0점 기준 기록 없음', check: '쇼 후 0점 확인 실패' };
    emit({ needsZero: axes, ...(axes.length ? { message: `0점 확인 필요: ${items.map(([n, w]) => `${n} ${WHY[w] ?? w}`).join(', ')} — '0 자세로 돌아가기'를 눌러 주세요` } : { zeroHand: [] }) });
    return;
  }
  const hand = line.match(/^ZERO_RETURN hand axes=([A-Z,]+)$/);
  if (hand) {
    const axes = hand[1].split(',').map(axisFromDevice).filter((a): a is SafeAxis => !!a);
    emit({ zeroReturning: false, zeroHand: axes, message: `회전 수를 스스로 알 수 없는 축: ${hand[1]} — 그 축만 손으로 대략 정면에 두고 다시 눌러 주세요` });
    return;
  }
  const check = line.match(/^ZERO_CHECK (ok|lost axes=(\S+))$/);
  if (check) {
    if (check[1] === 'ok') emit({ message: status.zeroReturning ? '0 자세 도착 · 0점 확인됨' : '쇼 종료 · 0점 기억 확인됨' });
    else { reportIncident('link-release', `0점 확인 실패: ${check[2]}`); emit({ message: `0점 확인 실패 (${check[2]}) — 다음 재생 전 '0 자세로 돌아가기' 필요` }); }
    return;
  }
  const ref = line.match(/^ZERO_REF homing=(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/);
  if (ref) { void saveZeroReference(ref.slice(1, 5).map(Number)); return; }
  if (line === 'PREPARED') { emit({ message: '시작 자세 도착 · 재생' }); setHardwareOutputsEnabled(true); finishPrepare(true); return; }
  if (line.startsWith('RELEASE ')) {
    finishPrepare(false);
    const wasArmed = status.playbackArmed, wasReturning = status.zeroReturning;
    hardwareStats.lastRelease = line.slice('RELEASE reason='.length);
    playbackGoals = null;
    setHardwareOutputsEnabled(false);
    emit({ activeAxis: null, playbackArmed: false, goal: null, torque: '0000', zeroReturning: false,
      message: wasReturning && hardwareStats.lastRelease === 'home-done' ? '0 자세 도착 · 0점 확인됨 · 토크 해제' : line });
    if (wasArmed && hardwareStats.lastRelease !== 'home-done') reportIncident('link-release', hardwareStats.lastRelease);
    // Released only because nothing arrived for a while (a stalled page), not because of a
    // fault: re-arm at the current pose and keep playing.
    const now = performance.now();
    if (line === 'RELEASE reason=watchdog' && wasArmed && shouldAutoRearm() && now - lastAutoRearmAt > AUTO_REARM_GAP_MS) {
      lastAutoRearmAt = now;
      hardwareStats.autoRearms++;
      reportIncident('link-rearm', '통신 지연으로 풀린 토크를 다시 켬');
      emit({ message: '통신 지연으로 토크 해제 — 자동 재준비 중…' });
      motorCommand('ARM ALL');
    }
    return;
  }
  if (line.startsWith('REFUSE ')) {
    finishPrepare(false);
    // Only "not armed / cannot arm" refusals lock the outputs; a damaged line is just reported.
    const reason = line.match(/reason=([\w-]+)/)?.[1] ?? '';
    if (LOCKING_REFUSALS.has(reason)) setHardwareOutputsEnabled(false);
    else reportIncident('link-bad-line', `컨트롤러가 거부: ${reason}`);
    emit({ message: line, zeroReturning: false });
    return;
  }
  if (line.startsWith('TURNS ')) emit({ message: line });
}

/** The recorded 0 (each motor's Homing Offset at the 0 pose; tools/record_zero.ps1 writes it). null: none recorded. */
async function loadZeroReference(): Promise<number[] | null> {
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}zero-reference.json`, { cache: 'no-store' });
    if (!r.ok) return null;
    const h = (await r.json() as { homingOffset?: Record<string, unknown> }).homingOffset;
    const v = [h?.yaw, h?.tilt, h?.body, h?.rail];
    return v.every((n) => Number.isInteger(n)) ? (v as number[]) : null;
  } catch { return null; }
}

// Where each motor was last seen while trusted, kept in this browser so a power cut (or a reload)
// does not lose it. The controller only uses it when the motor's reading still matches it closely.
const MOTOR_MEMORY_KEY = 'lieu.motorMemory.v1';
function loadMotorMemory(): MotorMemory | null {
  try {
    const m = JSON.parse(localStorage.getItem(MOTOR_MEMORY_KEY) ?? 'null') as MotorMemory | null;
    const ok = (v: unknown) => Array.isArray(v) && v.length === 4 && v.every((n) => n === null || Number.isInteger(n));
    return m && ok(m.seen) && ok(m.homing) ? m : null;
  } catch { return null; }
}
function saveMotorMemory(memory: MotorMemory) {
  try { localStorage.setItem(MOTOR_MEMORY_KEY, JSON.stringify(memory)); } catch { /* private mode: no memory */ }
}

/** After a 0-pose confirmation: the new Homing Offsets become the recorded 0 (dev server writes the file). */
async function saveZeroReference(homing: number[]) {
  try {
    const r = await fetch('/__save-zero-ref', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaw: homing[0], tilt: homing[1], body: homing[2], rail: homing[3] }) });
    if (!r.ok) throw new Error(await r.text());
    emit({ message: '0 자세 기준 확인됨 · 0점 기준 저장' });
  } catch (error) {
    reportIncident('link-bad-line', `0점 기준 저장 실패: ${String(error)}`);
    emit({ message: '0 자세는 확인됐지만 기준 파일 저장 실패 — 이 창에서만 유효 (다시 열면 또 확인 필요)' });
  }
}

/** Appends " ~HH" (low byte of the character sum) so a damaged line is dropped. */
export const withChecksum = (line: string) => {
  let sum = 0;
  for (let i = 0; i < line.length; i++) sum = (sum + line.charCodeAt(i)) & 0xff;
  return `${line} ~${sum.toString(16).padStart(2, '0').toUpperCase()}`;
};

const serialApi = () => (navigator as Navigator & { serial: SerialLike }).serial;
const isArduino = (p: SerialPortLike) => p.getInfo?.().usbVendorId === ARDUINO_VENDOR_ID;

// ---------------------------------------------------------------- U2D2 (motors)

let dxl: { bus: DxlBus; ctl: DxlController; port: SerialPortLike } | null = null;
let dxlPort: SerialPortLike | null = null;
let wantMotors = false, dxlReconnectTimer: ReturnType<typeof setTimeout> | null = null, dxlOpening = false;
let lightsInfo: LightsInfo = { eyes: [false, false], lights: false, i2c: 0, bad: 0 };
// The controller's 100 Hz stream and its watchdogs run from a worker timer: page timers are
// throttled to 1 Hz while the page is hidden (TV/projector window on top).
let dxlTicker: Worker | null = null;

function startDxlTicker() {
  if (dxlTicker || typeof Worker === 'undefined') return;
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 5);'], { type: 'text/javascript' }));
    dxlTicker = new Worker(url);
    URL.revokeObjectURL(url);
    dxlTicker.onmessage = () => { if (dxl) void dxl.ctl.loop(); };
  } catch { dxlTicker = null; }
}

function motorCommand(line: string) {
  if (!dxl) return false;
  void dxl.ctl.command(line);
  return true;
}

async function openDxl(p: SerialPortLike) {
  const bus = new DxlBus(p);
  await bus.open();
  hardwareStats.dxl = bus.stats;
  const ctl = new DxlController(bus, consumeLine, () => (status.lights ? lightsInfo : { eyes: [false, false], lights: false, i2c: 0, bad: 0 }), await loadZeroReference(),
    loadMotorMemory(), saveMotorMemory);
  dxl = { bus, ctl, port: p };
  dxlPort = p;
  bus.onLost = (reason) => { void motorsLost(reason); };
  await ctl.start();
  startDxlTicker();
  emit({ motors: true, busy: false, message: 'U2D2 연결됨 · 출력 잠금', activeAxis: null, playbackArmed: false, torque: '0000' });
  motorCommand('STATUS');
}

export async function connectMotors() {
  if (!hwSupported() || status.busy || status.motors) return;
  emit({ busy: true, message: 'U2D2 연결 중…' });
  try {
    const known = (await serialApi().getPorts()).find(isU2D2);
    const p = known ?? await serialApi().requestPort({ filters: [{ usbVendorId: U2D2_VID, usbProductId: U2D2_PID }] });
    wantMotors = true;
    watchUsbEvents();
    startHeartbeat();
    await openDxl(p);
  } catch (error) {
    emit({ busy: false, message: `U2D2 연결 실패: ${String(error)}` });
  }
}

async function closeDxl() {
  const d = dxl;
  dxl = null;
  playbackGoals = null;
  setHardwareOutputsEnabled(false);
  await d?.bus.close();
}

async function motorsLost(reason: string) {
  if (!dxl) return;
  wasArmedBeforeDrop = wasArmedBeforeDrop || status.playbackArmed;
  hardwareStats.reconnects++;
  reportIncident('board-silent', `${reason} — 자동 재연결 시작`);
  await closeDxl();
  emit({ motors: false, activeAxis: null, playbackArmed: false, goal: null, torque: '0000', telemetry: null, needsZero: [], zeroReturning: false, zeroHand: [], message: `${reason} — 자동 재연결 중…` });
  scheduleDxlReconnect(300);
}

function scheduleDxlReconnect(delayMs = RECONNECT_EVERY_MS) {
  if (dxlReconnectTimer || !wantMotors) return;
  dxlReconnectTimer = setTimeout(async () => {
    dxlReconnectTimer = null;
    if (!wantMotors || dxl || dxlOpening) return;
    dxlOpening = true;
    try {
      const p = (await serialApi().getPorts()).find(isU2D2) ?? dxlPort;
      if (!p) throw new Error('U2D2가 아직 보이지 않음');
      await openDxl(p);
      emit({ message: 'U2D2 자동 재연결됨' });
      // It was playing armed when the link dropped: carry on, re-armed at the current pose.
      if (wasArmedBeforeDrop && shouldAutoRearm()) { hardwareStats.autoRearms++; motorCommand('ARM ALL'); }
      wasArmedBeforeDrop = false;
    } catch {
      dxlOpening = false;
      scheduleDxlReconnect();
      return;
    }
    dxlOpening = false;
  }, delayMs);
}

// ---------------------------------------------------------------- UNO R4 (eyes and ring)

let port: SerialPortLike | null = null;
let reader: SerialReader | null = null;
let writer: SerialWriter | null = null;
let generation = 0;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let wantLights = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnecting = false, silentReopens = 0;
// Silent this long while connected: close and reopen the port (a hung USB bridge often recovers).
const SILENT_REOPEN_MS = 4000;
// No status report for this long means the board (often its USB bridge) stopped answering.
const BOARD_SILENT_MS = 2000;
let boardSilent = false, connectedAt = 0, lastLightsReportAt = 0;

/** A line from the lights board. */
function consumeLightsLine(line: string) {
  const info = parseLightsTelemetry(line);
  if (info) {
    if (info.bad > lightsInfo.bad) reportIncident('link-bad-line', `눈·링 보드가 깨진 명령 ${info.bad - lightsInfo.bad}줄 버림`);
    lightsInfo = info;
    lastLightsReportAt = performance.now();
    if (boardSilent) { boardSilent = false; reportIncident('board-silent', '눈·링 보고 다시 들어옴'); }
    silentReopens = 0;
    return;
  }
  if (line.startsWith('REFUSE ')) reportIncident('link-bad-line', `눈·링 보드가 거부: ${line.match(/reason=([\w-]+)/)?.[1] ?? line}`);
}

async function readLoop(session: number) {
  const decoder = new TextDecoder();
  let pending = '';
  while (session === generation && reader) {
    try {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      lines.map((line) => line.trim()).filter(Boolean).forEach(consumeLightsLine);
    } catch (error) {
      if (session !== generation) return;
      // A framing/overrun error ends this reader, but the port hands out a fresh readable stream.
      hardwareStats.readErrors++;
      emit({ message: `눈·링 수신 오류 후 재연결: ${String(error)}` });
      try { reader?.releaseLock(); } catch { /* already released */ }
      reader = port?.readable ? port.readable.getReader() : null;
      pending = '';
    }
  }
  // The stream ended without us closing it: the USB device went away (unplugged, bridge reset).
  if (session === generation) void lightsLost('UNO R4 USB 연결 끊김');
}

/**
 * Writes the lights lines in ONE write, so a tick's bytes leave together and nothing of it trails
 * behind the "D" mark (after which the board redraws the ring with interrupts off for ~1 ms).
 */
async function sendLightLines(lines: string[]) {
  if (!writer || !status.lights || !lines.length) return false;
  const began = performance.now();
  try {
    await writer.write(new TextEncoder().encode(`${lines.join('\n')}\n`));
    const took = performance.now() - began;
    hardwareStats.lastWriteMs = took;
    hardwareStats.maxWriteMs = Math.max(hardwareStats.maxWriteMs, took);
    if (took > SLOW_WRITE_MS) {
      hardwareStats.slowWrites++;
      reportIncident('link-slow', `${lines[0].split(' ')[0]} 송신 ${Math.round(took)}ms`);
      emit({ message: `눈·링 송신 지연 ${Math.round(took)}ms (USB 연결 혼잡)` });
    }
    return true;
  } catch (error) { emit({ message: `눈·링 송신 실패: ${String(error)}` }); return false; }
}

/** Opens the lights board and starts reading, keep-alives and silence watching. */
async function openPort(p: SerialPortLike) {
  // Same rate as the firmware's Serial.begin; the 255-byte default buffer nearly fills with one RING line.
  await p.open({ baudRate: 460800, bufferSize: 8192 });
  if (!p.readable || !p.writable) throw new Error('Serial streams unavailable');
  port = p;
  reader = p.readable.getReader();
  writer = p.writable.getWriter();
  const session = ++generation;
  connectedAt = performance.now(); boardSilent = false; lastLightsReportAt = 0;
  emit({ lights: true, busy: false, message: 'UNO R4 눈·링 연결됨' });
  void readLoop(session);
  await sendLightLines(['HOST', 'INFO']);
}

/** Keep-alives for both devices while no playback tick goes out, and the lights board's silence watch. */
function startHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    const now = performance.now();
    const armed = !!(status.activeAxis || status.playbackArmed);
    if (now - lastTickAt > 300) {
      if (armed && now - lastKeepAliveAt >= HEARTBEAT_MS) { lastKeepAliveAt = now; motorCommand(withChecksum('HEARTBEAT')); }
      // The board only reports while it hears from a host (unread output hangs the R4's USB bridge).
      if (status.lights && now - lastHostAt >= HOST_MS) { lastHostAt = now; void sendLightLines(['HOST']); }
    }
    if (!status.lights) return;
    // The board reports every 0.5 s; silence means its USB bridge or firmware stopped.
    const lastReport = lastLightsReportAt || connectedAt;
    if (!boardSilent && now - lastReport > BOARD_SILENT_MS) {
      boardSilent = true;
      reportIncident('board-silent', `눈·링 보드 ${((now - lastReport) / 1000).toFixed(1)}s 동안 보고 없음`);
      emit({ message: '눈·링 보드 응답 없음 — 다시 여는 중…' });
    }
    // Still silent: close and reopen the port (a hung USB bridge often comes back that way).
    if (boardSilent && now - lastReport > SILENT_REOPEN_MS && wantLights && !reconnecting) {
      if (silentReopens >= 3) { emit({ message: '눈·링 보드 응답 없음 — USB 케이블을 뽑았다 다시 꽂아 주세요 (꽂으면 자동 재연결)' }); return; }
      silentReopens++; hardwareStats.silentReopens++;
      void lightsLost('눈·링 보드 응답 없음 — 포트를 다시 여는 중');
    }
  }, 250);
}

export async function connectLights() {
  if (!hwSupported() || status.busy || status.lights) return;
  emit({ busy: true, message: 'UNO R4 연결 중…' });
  try {
    const p = await serialApi().requestPort({ filters: [{ usbVendorId: ARDUINO_VENDOR_ID }] });
    wantLights = true; silentReopens = 0;
    watchUsbEvents();
    startHeartbeat();
    await openPort(p);
  } catch (error) {
    emit({ busy: false, message: `UNO R4 연결 실패: ${String(error)}` });
  }
}

/** Tears the lights link down without telling the board anything (it may be gone). */
async function closeLightsQuietly() {
  ++generation;
  try { await reader?.cancel(); } catch { /* best effort */ }
  try { reader?.releaseLock(); } catch { /* best effort */ }
  try { writer?.releaseLock(); } catch { /* best effort */ }
  reader = null; writer = null;
  try { await port?.close(); } catch { /* best effort */ }
  lightsOn = false; lastEyes = ''; lastRing = ''; lastLightsSentAt = 0; lastRingSentAt = 0;
}

/** The lights link dropped (or went silent): close it and keep trying to reopen the same board. */
async function lightsLost(reason: string) {
  if (reconnecting) return;
  reconnecting = true;
  hardwareStats.reconnects++;
  reportIncident('board-silent', `${reason} — 자동 재연결 시작`);
  await closeLightsQuietly();
  emit({ lights: false, busy: false, message: `${reason} — 자동 재연결 중…` });
  reconnecting = false;
  scheduleReconnect(300);
}

function scheduleReconnect(delayMs = RECONNECT_EVERY_MS) {
  if (reconnectTimer || !wantLights) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (!wantLights || status.lights || reconnecting) return;
    reconnecting = true;
    try {
      // Ports the user already allowed reopen without the picker.
      const p = (await serialApi().getPorts()).find(isArduino) ?? port;
      if (!p) throw new Error('보드가 아직 보이지 않음');
      await openPort(p);
      emit({ message: 'UNO R4 자동 재연결됨' });
    } catch {
      reconnecting = false;
      scheduleReconnect();
      return;
    }
    reconnecting = false;
  }, delayMs);
}

let usbEventsWatched = false;
function watchUsbEvents() {
  if (usbEventsWatched || !hwSupported()) return;
  usbEventsWatched = true;
  const serial = serialApi();
  serial.addEventListener('disconnect', (event) => {
    const gone = (event as Event & { port?: unknown }).port ?? event.target;
    if (wantLights && status.lights && gone === port) void lightsLost('UNO R4 USB 케이블 분리됨');
    if (wantMotors && dxl && gone === dxl.port) void motorsLost('U2D2 USB 케이블 분리됨');
  });
  // Plugged back in: reconnect right away instead of waiting for the next retry.
  serial.addEventListener('connect', () => {
    if (wantLights && !status.lights) { if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } scheduleReconnect(300); }
    if (wantMotors && !dxl) { if (dxlReconnectTimer) { clearTimeout(dxlReconnectTimer); dxlReconnectTimer = null; } scheduleDxlReconnect(300); }
  });
}

// No automatic connection on app start (operator's choice, 2026-11-03): the U2D2 and the UNO R4 are
// each opened only by their button in the 하드웨어 menu. A device the operator connected is reopened
// after its cable drops; "모두 연결 해제" stops that.

// ---------------------------------------------------------------- Commands used by the app

let prepareDone: ((ok: boolean) => void) | null = null;
const finishPrepare = (ok: boolean) => { const done = prepareDone; prepareDone = null; done?.(ok); };

/**
 * Play pressed with the timeline armed: the robot first glides calmly to the pose the timeline
 * starts from (the controller says PREPARED when it is there). Resolves true when ready to play,
 * false when it could not (released, refused, cancelled). null: nothing to prepare, play at once.
 */
export function prepareHardwarePlayback(motion: MotionState): Promise<boolean> | null {
  if (status.zeroReturning) return Promise.resolve(false); // still gliding to the 0 pose: play stays off
  if (!status.motors || !status.playbackArmed) return null;
  finishPrepare(false);
  const goal = motionToSafeRaw(motion);
  emit({ message: '시작 자세로 천천히 이동 중…' });
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => finishPrepare(false), 25000);
    prepareDone = (ok) => { clearTimeout(timer); resolve(ok); };
    motorCommand(`PREPARE ${goal.yaw} ${goal.tilt} ${goal.body} ${goal.rail}`);
  });
}

/** Pause/stop pressed while still preparing. */
export function cancelHardwarePrepare() {
  if (!prepareDone) return;
  finishPrepare(false);
  void homeAndReleaseHardware();
}

/**
 * Playback stopped or paused: with the timeline armed, the robot glides slowly to the 0 pose (the
 * calibrated centers) and the controller releases torque once it is there (or after 15 s).
 * Otherwise this is offHardware(). The OFF buttons and booth stop still release at once.
 */
export async function homeAndReleaseHardware() {
  setHardwareOutputsEnabled(false);
  if (!status.motors || !status.playbackArmed) { await offHardware(); return; }
  playbackGoals = null;
  emit({ message: '정지 · 0 자세로 천천히 이동한 뒤 토크 해제' });
  motorCommand(`HOME ${SAFE_RAW.yaw.center} ${SAFE_RAW.tilt.center} ${SAFE_RAW.body.center} ${SAFE_RAW.rail.center}`);
}

export async function offHardware() {
  setHardwareOutputsEnabled(false);
  motorCommand('OFF');
  setTimeout(() => { motorCommand('STATUS'); }, 100);
}

/** Page is going away: torque off on every motor at once (nothing in this page can release them later). */
export function emergencyTorqueOff() {
  dxl?.bus.torqueOffNow();
}

export async function disconnectHw(reason = '연결 해제') {
  wantMotors = false; wantLights = false; wasArmedBeforeDrop = false;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (dxlReconnectTimer) { clearTimeout(dxlReconnectTimer); dxlReconnectTimer = null; }
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  setHardwareOutputsEnabled(false);
  // Torque off goes out before the port closes.
  if (dxl) { try { await dxl.ctl.command('OFF'); } catch { /* best effort */ } }
  await closeDxl();
  try { await sendLightLines(['LIGHTS_OFF']); } catch { /* best effort */ }
  await closeLightsQuietly();
  port = null; dxlPort = null;
  emit({ motors: false, lights: false, busy: false, activeAxis: null, playbackArmed: false, goal: null, torque: '0000', message: reason, telemetry: null, needsZero: [], zeroReturning: false, zeroHand: [] });
}

/**
 * The 0-pose button: the robot settles every motor's whole-turn count on its own where something
 * pins it down (see DxlController.zeroReturn), then glides slowly to the 0 pose, checks it there and
 * releases torque. byHand: the axes it listed (status.zeroHand) were placed near the 0 pose by hand.
 * With the timeline armed this is the ordinary glide home.
 */
export function returnToZero(byHand = false) {
  if (!status.motors || status.activeAxis || status.zeroReturning) return false;
  emit({ zeroReturning: true, ...(byHand ? {} : { zeroHand: [] }), message: '0 자세로 돌아가는 중… 회전 수 확인' });
  if (status.playbackArmed) { void homeAndReleaseHardware(); return true; }
  return motorCommand(byHand ? 'ZERO_RETURN HAND' : 'ZERO_RETURN');
}

export async function armHardwareAxis(axis: SafeAxis) {
  if (!status.motors) return false;
  setHardwareOutputsEnabled(false);
  return motorCommand(`ARM ${axis.toUpperCase()}`);
}

export async function armHardwarePlayback() {
  if (!status.motors || status.activeAxis || status.playbackArmed) return false;
  setHardwareOutputsEnabled(false);
  emit({ message: '4축 Sync Write · 현재 위치에서 준비 중…' });
  return motorCommand('ARM ALL');
}

/**
 * One playback tick: the motion frame (when armed) and the motor keep-alive go to the U2D2
 * controller; the eyes (every tick) and ring (lights need only the UNO: they never move anything;
 * an unchanged ring is skipped except for a periodic keep-alive), the HOST keep-alive and the "D" mark go
 * to the UNO as ONE write.
 */
export async function sendHardwareTick(motion: MotionState | null, state: DesiredState | null) {
  if (!status.connected) return false;
  const armedTimeline = status.motors && status.playbackArmed && !!playbackGoals;
  if (tickInFlight) { if (motion && armedTimeline) hardwareStats.framesSkipped++; return false; }
  tickInFlight = true;
  try {
    const now = performance.now();
    let next: SafeRawFrame | null = null;
    if (motion && armedTimeline) {
      next = motionToSafeRaw(motion);
      // Every frame carries the exact goal of all four axes and the host time it belongs to. The
      // controller buffers frames and plays them HARDWARE_PLAYOUT_SEC later on a smooth curve.
      motorCommand(`FRAMET ${Math.round(now) >>> 0} ${next.yaw} ${next.tilt} ${next.body} ${next.rail}`);
      playbackGoals = next; hardwareStats.framesSent++; hardwareStats.lastFrameAt = performance.now();
    }
    const armed = !!(status.activeAxis || status.playbackArmed);
    if (armed && now - lastKeepAliveAt >= HEARTBEAT_MS) { motorCommand('HEARTBEAT'); lastKeepAliveAt = now; }
    lastTickAt = now;
    if (!status.lights) return true;
    const lines: string[] = [];
    let eyesLine = '', ringLine = '', lightsKeepAlive = false;
    if (state) {
      const { eyes, ring } = lightLines(state);
      lightsKeepAlive = now - lastLightsSentAt > LIGHT_KEEPALIVE_MS;
      // Eyes go out every tick (~45 bytes): a line damaged on the UART is dropped by the board, and
      // sending only changes left the previous picture up for up to a second (wrong or stale eyes).
      eyesLine = eyes; lines.push(withChecksum(eyes));
      if ((ring !== lastRing && now - lastRingSentAt >= RING_MIN_INTERVAL_MS) || lightsKeepAlive) { ringLine = ring; lines.push(withChecksum(ring)); }
    }
    const hostDue = now - lastHostAt >= HOST_MS;
    if (hostDue) lines.push('HOST');
    // End-of-tick mark: the firmware redraws the ring (gliding between the ~10 Hz RING frames).
    if (state) lines.push('D');
    if (!lines.length) return true;
    if (!(await sendLightLines(lines))) return false;
    if (hostDue) lastHostAt = now;
    if (eyesLine) lastEyes = eyesLine;
    if (ringLine) { lastRing = ringLine; lastRingSentAt = now; hardwareStats.ringsSent++; }
    if (lightsKeepAlive) lastLightsSentAt = now;
    if (state) lightsOn = true;
    return true;
  } finally {
    tickInFlight = false;
  }
}

/** Ring off, neutral eyes. */
export async function lightsOffHardware() {
  if (!lightsOn) return;
  lightsOn = false;
  lastEyes = ''; lastRing = ''; lastLightsSentAt = 0; lastRingSentAt = 0;
  await sendLightLines(['LIGHTS_OFF']);
}

export async function stepHardwareAxis(axis: SafeAxis, deltaRaw: number) {
  if (status.activeAxis !== axis) return false;
  const base = status.goal ?? status.raw[axis];
  if (base == null) return false;
  const sent = motorCommand(`MOVE ${axis.toUpperCase()} ${Math.round(base + deltaRaw)}`);
  if (sent) setTimeout(() => { motorCommand('STATUS'); }, 120);
  return sent;
}

// No release on visibilitychange: the transport keeps ticking from a worker while the page is
// hidden (TV/projector window on top, another tab); if the page truly stalls, each motor's bus
// watchdog stops it and the controller releases torque (and the app re-arms).
