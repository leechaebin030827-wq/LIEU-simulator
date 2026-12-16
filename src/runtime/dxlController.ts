import { ALERT_BIT, BROADCAST_ID, type DxlBus } from './dxlBus';

/**
 * The STAGE7 motor controller, moved from the UNO R4 + DYNAMIXEL Shield firmware into the page
 * (2026-11-02): the motors now hang on a U2D2. It speaks the same text protocol the firmware did
 * (ARM ALL / ARM <AXIS> / MOVE / FRAMET / HEARTBEAT / OFF / STATUS / INFO / VEL; plus HOME, PREPARE,
 * ZERO_RETURN and ZERO_CONFIRM) and
 * answers with the same lines (STATUS, ARMED, GOAL, RELEASE, REFUSE, TEL, TURNS, ...), so
 * hardware.ts and the UI keep working unchanged. Limits, timings and the arm sequence are the
 * firmware's (hardware/firmware/LIEU_STAGE5_TIMELINE_CONTROLLER, LIEU_STAGE7_CALIBRATED build).
 */

type Axis = {
  name: 'YAW' | 'TILT' | 'BODY' | 'RAIL'; id: number;
  minRaw: number; maxRaw: number; maxStepRaw: number; trackingToleranceRaw: number;
  profileVelocity: number; profileAcceleration: number; goalRaw: number;
};
// Must match SAFE_RAW in hardwareMap.ts (default pose re-captured 2026-11-02).
const axisTable = (): Axis[] => [
  { name: 'YAW', id: 1, minRaw: -3731, maxRaw: 8174, maxStepRaw: 11905, trackingToleranceRaw: 1200, profileVelocity: 360, profileAcceleration: 20, goalRaw: 1323 },
  { name: 'TILT', id: 2, minRaw: 1812, maxRaw: 2231, maxStepRaw: 419, trackingToleranceRaw: 100, profileVelocity: 70, profileAcceleration: 10, goalRaw: 2038 },
  { name: 'BODY', id: 3, minRaw: -8954, maxRaw: 5431, maxStepRaw: 14385, trackingToleranceRaw: 1200, profileVelocity: 310, profileAcceleration: 15, goalRaw: -1697 },
  // Rail re-captured 2026-11-03: audience end -1089, default 1177, monitor end 5447.
  // 0 re-recorded 2026-11-03 19:03 with the rail 809 raw toward the monitor: same hard stops now read -1898 / 4638.
  // Rail re-captured 2026-11-04 with a new default (homing -1580): ends now read -1516 / 5432.
  { name: 'RAIL', id: 4, minRaw: -1516, maxRaw: 5432, maxStepRaw: 6948, trackingToleranceRaw: 800, profileVelocity: 130, profileAcceleration: 10, goalRaw: 1177 },
];

const WATCHDOG_MS = 750;
// A browser tab can stall for a second (first 3D render, video decode); the playout buffer then
// holds the newest pose with torque on. Torque is released only after this much host silence.
const TIMELINE_WATCHDOG_MS = 5000;
const MONITOR_INTERVAL_MS = 100;
const STREAM_INTERVAL_MS = 10;
const TORQUE_CHECK_EVERY = 10;
const TRACKING_TIMEOUT_MS = 8000;
const PLAYOUT_DELAY_MS = 100;
const TIMED_BUF_LEN = 8;
const ARM_MARGIN_RAW = 150;
const TELEMETRY_MS = 500;
const RAW_PER_TURN = 4096;
// The firmware's own loop could not stall; this page can. Each motor's Bus Watchdog (x20 ms)
// stops it when the page sends nothing for this long, and a loop gap this long releases torque.
const BUS_WATCHDOG_UNITS = 100;
const LOOP_GAP_RELEASE_MS = BUS_WATCHDOG_UNITS * 20;
// Glides: HOME (playback stopped: to the 0 pose, then release) and PREPARE (play pressed: to the
// first pose, then PREPARED and hold). At most this share of each axis' speed cap, reached over
// GLIDE_RAMP_SEC and braked into the target, so the robot settles calmly instead of lurching.
const HOME_SPEED_SHARE = 0.25;
const GLIDE_RAMP_SEC = 0.8;
const HOME_ARRIVED_RAW = 30;
const HOME_TIMEOUT_MS = 20000;
const CAUGHT_UP_RAW = 50;
// After a show the robot glides to the 0 pose; each axis must then read within this of it.
const ZERO_CHECK_RAW = 60;
// ZERO_RETURN takes a lost turn count from the app's memory only when the motor reads within this
// of where it was last seen (1/16 turn: Body ~6 deg, Yaw ~4 deg, Rail ~1.5 mm). Moved further while
// it had no power, it is placed by hand instead; only a move of almost exactly whole turns could fool it.
const MEMORY_MATCH_RAW = 256;
const TILT_GAINS = { POSITION_P_GAIN: 650, POSITION_I_GAIN: 0, POSITION_D_GAIN: 0 } as const;

/** X-series: Profile Velocity unit 0.229 rpm, 4096 raw per revolution. */
const profileToRawPerSec = (v: number) => v * 0.229 * 4096 / 60;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Mode = 'OFF' | 'SINGLE' | 'ALL';
type Stream = { out: number; maxRawPerSec: number; lastWritten: number; vel?: number };
type TimedFrame = { hostMs: number; target: number[] };
export type LightsInfo = { eyes: [boolean, boolean]; lights: boolean; i2c: number; bad: number };
/** Where each motor (ID order) last read while its turn count was trusted, and its Homing Offset then. Kept by the app across power cuts and reloads. */
export type MotorMemory = { seen: (number | null)[]; homing: (number | null)[] };

export class DxlController {
  private axes = axisTable();
  private mode: Mode = 'OFF';
  private active: Axis | null = null;
  private lastHostMs = 0;
  private lastMonitorMs = 0;
  private lastStreamMs = 0;
  private lastLoopMs = 0;
  private lastTelemetryMs = 0;
  private monitorTicks = 0;
  private trackingLagSince = [0, 0, 0, 0];
  private streams: Stream[] = this.axes.map((a) => ({ out: a.goalRaw, maxRawPerSec: profileToRawPerSec(a.profileVelocity), lastWritten: a.goalRaw }));
  private timed: TimedFrame[] = [];
  private timedMode = false;
  private clockSynced = false;
  private clockOffsetMs = 0;
  private lastOffsetCreepMs = 0;
  private telemetry = { present: [null, null, null, null] as (number | null)[], alert: [false, false, false, false], torque: [false, false, false, false] };
  private homeRaw = this.axes.map((a) => a.goalRaw);
  private lastKnown: number[];
  /**
   * Why each motor's 0 is not trusted right now (null = trusted): 'power' it lost power (turn count
   * unknown), 'ref' its Homing Offset differs from the recorded zero reference, 'noref' no reference
   * was recorded, 'check' it failed the check after a show. Any of them blocks arming until
   * ZERO_RETURN (or ZERO_CONFIRM, or a new tools/record_zero.ps1) settles it.
   */
  private zeroWhy: (null | 'power' | 'ref' | 'noref' | 'check')[] = [null, null, null, null];
  private get needsZero() { return this.zeroWhy.map((w) => w !== null); }
  /** Each motor's Homing Offset as last read or written. */
  private homing: (number | null)[] = [null, null, null, null];
  private memory: MotorMemory;
  private memoryDirty = false;
  /** Axes the last ZERO_RETURN asked the operator to place by hand (ZERO_RETURN HAND then rounds those to the 0 pose). */
  private handAxes = new Set<number>();
  private turnFixes = 0;
  private lastFix: { axis: string; turns: number } | null = null;
  private lastRelease: { reason: string; at: number } | null = null;
  private busWatchdog: 'unknown' | 'ok' | 'unsupported' = 'unknown';
  private commands: Promise<void> = Promise.resolve();
  private looping = false;
  private handling = false;
  /** Active glide: release=true for HOME, false for PREPARE (hold there; arrived is said once). */
  private home: { target: number[]; startedMs: number; release: boolean; arrived?: boolean } | null = null;
  // Soft start: after arming, an axis moves at HOME speed until it has caught up with the timeline once.
  private caughtUp = [false, false, false, false];

  /**
   * zeroRef: the Homing Offset of each motor (ID order) recorded with the robot at the 0 pose
   * (public/zero-reference.json). The 0 is only ever changed by an operator at the 0 pose.
   * memory / saveMemory: where the app last saw each motor while it was trusted (see MotorMemory).
   */
  constructor(private bus: DxlBus, private say: (line: string) => void, private lightsInfo: () => LightsInfo, private zeroRef: number[] | null = null,
    memory: MotorMemory | null = null, private saveMemory: (memory: MotorMemory) => void = () => undefined) {
    // A motor that lost power only knows its angle within one motor turn. Guessing the turn count
    // went wrong twice (2026-11-03): from a stale browser-saved position (Yaw shifted whole turns),
    // and from the 0 pose while the rail was parked at its far end (half a turn there is only ~3 cm
    // of a 10 cm stroke), after which the rail was driven past its end. So nothing is guessed: such
    // a motor is flagged and the timeline will not arm until ZERO_RETURN finds the turn count from
    // something that pins it down (the axis' travel, or where the app last saw it, checked to 1/16
    // turn) or the operator has placed that axis near the 0 pose.
    this.lastKnown = [...this.homeRaw];
    this.memory = memory ?? { seen: [null, null, null, null], homing: [null, null, null, null] };
  }

  /** A trusted reading of axis i: kept as the last known position (and in the app's memory once its Homing Offset is known). */
  private remember(i: number, raw: number) {
    this.lastKnown[i] = raw;
    if (this.zeroWhy[i] || this.homing[i] == null || (this.memory.seen[i] === raw && this.memory.homing[i] === this.homing[i])) return;
    this.memory.seen[i] = raw;
    this.memory.homing[i] = this.homing[i];
    this.memoryDirty = true;
  }

  private flushMemory() {
    if (!this.memoryDirty) return;
    this.memoryDirty = false;
    this.saveMemory({ seen: [...this.memory.seen], homing: [...this.memory.homing] });
  }

  /** Like the firmware's setup(): release everything and check which motors lost power. */
  async start() {
    await this.bus.write(BROADCAST_ID, 'TORQUE_ENABLE', 0);
    for (let i = 0; i < 4; i++) {
      if (!(await this.bus.ping(this.axes[i].id))) continue;
      const present = await this.bus.read(this.axes[i].id, 'PRESENT_POSITION');
      if (present != null) await this.trackTurns(i, present);
      await this.checkReference(i);
    }
    this.reportNeedsZero();
    this.say('READY LIEU-U2D2 outputs=locked');
  }

  /** NEEDS_ZERO axes=YAW:power,RAIL:ref (or axes=none): which motors wait for the 0-pose confirmation, and why. */
  private reportNeedsZero() {
    const names = this.axes.map((a, i) => (this.zeroWhy[i] ? `${a.name}:${this.zeroWhy[i]}` : '')).filter(Boolean);
    this.say(`NEEDS_ZERO axes=${names.length ? names.join(',') : 'none'}`);
  }

  private flag(i: number, why: 'power' | 'ref' | 'noref' | 'check') {
    if (this.zeroWhy[i]) return;
    this.zeroWhy[i] = why;
    this.reportNeedsZero();
  }

  /** Flags axis i when its Homing Offset is not the recorded one (something else rewrote its 0). */
  private async checkReference(i: number) {
    const homing = await this.bus.read(this.axes[i].id, 'HOMING_OFFSET');
    this.homing[i] = homing;
    if (!this.zeroRef) { this.flag(i, 'noref'); return; }
    if (homing !== this.zeroRef[i]) this.flag(i, 'ref');
  }

  get armed() { return this.mode !== 'OFF'; }

  /** One command line from the host, handled in arrival order. */
  command(line: string) {
    const run = async () => {
      // A command and the loop never run at once: both may correct a motor's turn count.
      while (this.looping) await sleep(1);
      this.handling = true;
      // A long command (arming reads every motor) keeps the bus busy: that is not a page stall.
      try { await this.handle(line); } finally { this.handling = false; this.lastLoopMs = performance.now(); }
    };
    this.commands = this.commands.then(run).catch((e) => { this.say(`REFUSE reason=controller-error detail=${String(e).replace(/\s+/g, '_')}`); });
    return this.commands;
  }

  /** Called every few ms (worker timer): stream, monitor, watchdogs, telemetry. */
  async loop() {
    if (this.looping || this.handling || this.bus.closed) return;
    this.looping = true;
    try {
      const now = performance.now();
      if (this.mode !== 'OFF' && this.lastLoopMs && now - this.lastLoopMs > LOOP_GAP_RELEASE_MS) {
        // The page stalled long enough for the motors' bus watchdog to stop them.
        await this.releaseAll('watchdog');
      }
      this.lastLoopMs = now;
      await this.serviceStream();
      if (now - this.lastTelemetryMs >= TELEMETRY_MS) { this.lastTelemetryMs = now; await this.printTelemetry(); }
      if (this.mode === 'OFF' || now - this.lastMonitorMs < MONITOR_INTERVAL_MS) return;
      this.lastMonitorMs = now;
      if (now - this.lastHostMs > (this.mode === 'ALL' ? TIMELINE_WATCHDOG_MS : WATCHDOG_MS)) { await this.releaseAll('watchdog'); return; }
      if (this.mode === 'ALL') { await this.monitorAll(); await this.checkHome(now); return; }
      await this.monitorSingle();
    } finally {
      this.looping = false;
    }
  }

  private async handle(raw: string) {
    const line = stripChecksum(raw);
    if (line == null) return; // damaged line: dropped like the firmware did
    const [command, ...args] = line.trim().split(/\s+/);
    switch (command) {
      case '': case 'HOST': return;
      case 'STATUS': return this.printStatus();
      case 'INFO': return this.printInfo();
      case 'ZERO_CONFIRM': return this.zeroConfirm();
      case 'ZERO_RETURN': return this.zeroReturn(args[0] === 'HAND');
      case 'OFF': return this.releaseAll('host-off');
      case 'HEARTBEAT':
        if (this.mode !== 'OFF') this.lastHostMs = performance.now();
        this.say('HEARTBEAT_OK'); return;
      case 'VEL': {
        const axis = this.find(args[0]), value = Number(args[1]);
        if (this.mode !== 'OFF') this.say('REFUSE reason=outputs-active');
        else if (!axis || !Number.isInteger(value) || value < 1 || value > 1023) this.say('REFUSE reason=bad-vel');
        else { axis.profileVelocity = value; this.say(`VEL axis=${axis.name} profile=${value}`); }
        return;
      }
      case 'ARM':
        if (args[0] === 'ALL') return this.armAll();
        { const axis = this.find(args[0]); if (axis) return this.armAxis(axis); }
        this.say('REFUSE reason=unknown-axis'); return;
      case 'MOVE': {
        const axis = this.find(args[0]), value = Number(args[1]);
        if (!axis || !Number.isFinite(value)) { this.say('REFUSE reason=bad-move'); return; }
        return this.moveAxis(axis, Math.trunc(value));
      }
      case 'HOME': case 'PREPARE': {
        const target = args.slice(0, 4).map(Number);
        if (target.length < 4 || target.some((n) => !Number.isFinite(n))) { this.say(`REFUSE reason=bad-${command.toLowerCase()}`); return; }
        return this.startGlide(target.map(Math.trunc), command === 'HOME');
      }
      case 'FRAMET': {
        const nums = args.slice(0, 5).map(Number);
        if (nums.length < 5 || nums.some((n) => !Number.isFinite(n))) { this.say('REFUSE reason=bad-frame'); return; }
        return this.moveTimedFrame(nums[0] >>> 0, nums.slice(1).map(Math.trunc));
      }
      default: this.say('REFUSE reason=unknown-command');
    }
  }

  private find(name?: string) { return this.axes.find((a) => a.name === name) ?? null; }

  // --- Whole-turn recovery: the motors only remember their angle within one motor turn; the turn
  // count is lost with motor power. A motor that kept power carries a mark in Goal PWM (PWM Limit - 1,
  // reset at power-up) and is trusted as it is. One that lost it is flagged (needsZero) until
  // ZERO_RETURN (or ZERO_CONFIRM) settles it; see the constructor for why nothing is guessed.
  private async motorKeptPower(id: number) {
    const limit = await this.bus.read(id, 'PWM_LIMIT');
    return limit != null && limit > 1 && (await this.bus.read(id, 'GOAL_PWM')) === limit - 1;
  }

  private async markMotor(id: number) {
    const limit = await this.bus.read(id, 'PWM_LIMIT');
    return limit != null && limit > 1 && this.bus.write(id, 'GOAL_PWM', limit - 1);
  }

  /** present: a fresh reading of axis i with its torque off. Flags it when it lost power; never corrects. */
  private async trackTurns(i: number, present: number): Promise<number> {
    const id = this.axes[i].id;
    if (!this.zeroWhy[i] && await this.motorKeptPower(id)) { this.remember(i, present); return present; }
    this.flag(i, 'power');
    return present;
  }

  /**
   * ZERO_RETURN [HAND]: the 0-pose button. Every motor's whole-turn count is settled, then the
   * robot glides calmly to the 0 pose (HOME speed), is checked there and released. A motor's turn
   * count is taken only from something that pins it down:
   *   kept   it kept power and still has the recorded Homing Offset (it knows itself);
   *   range  it lost power, and only one whole turn puts it inside its travel (Tilt always, the Rail
   *          only around the middle of its stroke, Body and Yaw never);
   *   memory it lost power, and exactly one whole turn puts it within MEMORY_MATCH_RAW of where the
   *          app last saw it (in the same Homing Offset);
   *   hand   (HAND only, for the axes the previous ZERO_RETURN listed) the operator has placed it
   *          within half a motor turn of the 0 pose.
   * Anything else ('ref'/'noref', a reading no turn explains) is listed as
   * ZERO_RETURN hand axes=... and nothing is written or moved. Only whole turns are ever added to the
   * recorded Homing Offset, so the 0 pose itself never moves.
   */
  private async zeroReturn(hand: boolean) {
    if (this.mode !== 'OFF') { this.say('REFUSE reason=zero-return-armed'); return; }
    await this.bus.write(BROADCAST_ID, 'TORQUE_ENABLE', 0);
    const plan: { turns: number; via: string; present: number; offset: number }[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 4; i++) {
      const a = this.axes[i];
      const present = await this.bus.read(a.id, 'PRESENT_POSITION');
      const offset = await this.bus.read(a.id, 'HOMING_OFFSET');
      if (present == null || offset == null) { this.say(`REFUSE reason=zero-return-read-failed axis=${a.name}`); return; }
      this.homing[i] = offset;
      const recorded = !!this.zeroRef && offset === this.zeroRef[i];
      if (recorded && this.zeroWhy[i] !== 'power' && await this.motorKeptPower(a.id)) { plan.push({ turns: 0, via: 'kept', present, offset }); continue; }
      let turns: number | null = null, via = '';
      if (recorded) {
        const inTravel: number[] = [];
        for (let k = Math.ceil((a.minRaw - ARM_MARGIN_RAW - present) / RAW_PER_TURN); present + k * RAW_PER_TURN <= a.maxRaw + ARM_MARGIN_RAW; k++) inTravel.push(k);
        const seen = this.memory.homing[i] === offset ? this.memory.seen[i] : null;
        const near = seen == null ? [] : inTravel.filter((k) => Math.abs(present + k * RAW_PER_TURN - seen) <= MEMORY_MATCH_RAW);
        if (inTravel.length === 1) { turns = inTravel[0]; via = 'range'; }
        else if (near.length === 1) { turns = near[0]; via = 'memory'; }
      }
      if (turns == null && hand && this.handAxes.has(i)) {
        const k = Math.round((this.homeRaw[i] - present) / RAW_PER_TURN);
        const now = present + k * RAW_PER_TURN;
        if (now >= a.minRaw && now <= a.maxRaw) { turns = k; via = 'hand'; }
      }
      if (turns == null) unknown.push(i);
      else plan.push({ turns, via, present, offset });
    }
    if (unknown.length) {
      this.handAxes = new Set(unknown);
      this.say(`ZERO_RETURN hand axes=${unknown.map((i) => this.axes[i].name).join(',')}`);
      return;
    }
    this.handAxes.clear();
    const settled = this.zeroWhy.some(Boolean);
    for (let i = 0; i < 4; i++) {
      const { turns, via, present, offset } = plan[i], a = this.axes[i];
      let now = present;
      if (turns !== 0) {
        const read = (await this.bus.write(a.id, 'HOMING_OFFSET', offset + turns * RAW_PER_TURN)) ? (await sleep(5), await this.bus.read(a.id, 'PRESENT_POSITION')) : null;
        if (read == null || Math.abs(read - (present + turns * RAW_PER_TURN)) > 16) { this.say(`REFUSE reason=zero-return-write-failed axis=${a.name}`); this.reportNeedsZero(); return; }
        now = read;
        this.homing[i] = offset + turns * RAW_PER_TURN;
        this.turnFixes++;
        this.lastFix = { axis: a.name, turns };
      }
      if (this.zeroWhy[i]) {
        await this.markMotor(a.id);
        this.zeroWhy[i] = null;
        this.say(`TURNS axis=${a.name} read=${present} turns=${turns} now=${now} via=${via}`);
      }
      this.remember(i, now);
    }
    this.flushMemory();
    if (settled) {
      this.zeroRef = this.homing.map((h) => h ?? 0);
      this.say(`ZERO_REF homing=${this.zeroRef.join(',')}`);
      this.reportNeedsZero();
    }
    await this.armAll();
    if (!this.armed) return; // armAll said why (REFUSE / RELEASE)
    await this.startGlide([...this.homeRaw], true);
  }

  /**
   * ZERO_CONFIRM: the operator says the robot stands at the 0 pose (it parks there when playback
   * stops). This is the ONLY place in the app that changes a motor's Homing Offset, and only for a
   * motor whose 0 is not trusted: it adds the whole turns that bring the reading back to the
   * calibrated 0 pose (within half a motor turn), marks the motor, and reports the new offsets as
   * the reference (ZERO_REF, saved to public/zero-reference.json by the app).
   */
  private async zeroConfirm() {
    if (this.mode !== 'OFF') { this.say('REFUSE reason=zero-confirm-armed'); return; }
    await this.bus.write(BROADCAST_ID, 'TORQUE_ENABLE', 0);
    const ref = this.zeroRef ? [...this.zeroRef] : [0, 0, 0, 0];
    let ok = true;
    for (let i = 0; i < 4; i++) {
      const id = this.axes[i].id, name = this.axes[i].name;
      const present = await this.bus.read(id, 'PRESENT_POSITION');
      const offset = await this.bus.read(id, 'HOMING_OFFSET');
      if (present == null || offset == null) { this.say(`REFUSE reason=zero-confirm-read-failed axis=${name}`); ok = false; continue; }
      this.homing[i] = offset;
      if (!this.zeroWhy[i]) { ref[i] = offset; continue; }
      const turns = Math.round((this.homeRaw[i] - present) / RAW_PER_TURN);
      let now = present, newOffset = offset;
      if (turns !== 0) {
        newOffset = offset + turns * RAW_PER_TURN;
        const read = (await this.bus.write(id, 'HOMING_OFFSET', newOffset)) ? (await sleep(5), await this.bus.read(id, 'PRESENT_POSITION')) : null;
        if (read == null || Math.abs(read - (present + turns * RAW_PER_TURN)) > 16) { this.say(`REFUSE reason=zero-confirm-write-failed axis=${name}`); ok = false; continue; }
        now = read;
        this.homing[i] = newOffset;
        this.turnFixes++;
        this.lastFix = { axis: name, turns };
      }
      await this.markMotor(id);
      this.zeroWhy[i] = null;
      this.remember(i, now);
      ref[i] = newOffset;
      this.say(`TURNS axis=${name} read=${present} turns=${turns} now=${now}`);
    }
    this.flushMemory();
    if (ok) { this.zeroRef = ref; this.say(`ZERO_REF homing=${ref.join(',')}`); }
    this.reportNeedsZero();
  }

  /**
   * After a show: the robot has just glided to the 0 pose. It still remembers its 0 when every motor
   * kept power, still has the recorded Homing Offset, and reads the 0 pose it was driven to. Any
   * axis that fails is flagged: the next show cannot start until the 0 pose is confirmed again.
   */
  private async verifyZeroAfterShow() {
    const lost: string[] = [];
    for (let i = 0; i < 4; i++) {
      const a = this.axes[i];
      const kept = await this.motorKeptPower(a.id);
      const homing = await this.bus.read(a.id, 'HOMING_OFFSET');
      this.homing[i] = homing;
      const present = this.telemetry.present[i];
      const why = !kept ? 'power' : !this.zeroRef || homing !== this.zeroRef[i] ? 'ref' : present == null || Math.abs(present - this.homeRaw[i]) > ZERO_CHECK_RAW ? 'check' : null;
      if (why) { this.flag(i, why); lost.push(`${a.name}:${why}`); }
    }
    this.say(lost.length ? `ZERO_CHECK lost axes=${lost.join(',')}` : 'ZERO_CHECK ok');
  }

  // --- Arming
  async releaseAll(reason: string) {
    await this.bus.write(BROADCAST_ID, 'TORQUE_ENABLE', 0).catch(() => false);
    if (this.mode !== 'OFF') this.lastRelease = { reason, at: performance.now() };
    this.mode = 'OFF';
    this.active = null;
    this.home = null;
    this.trackingLagSince = [0, 0, 0, 0];
    this.flushMemory(); // where it stopped, e.g. at the 0 pose after a glide
    this.say(`RELEASE reason=${reason}`);
  }

  /** Says why an axis cannot arm, so the app shows which axis and where it is. */
  private async axisReady(axis: Axis, margin = 0): Promise<number | null> {
    let present: number | null = null, hwError: number | null = -1;
    if (await this.bus.ping(axis.id)) {
      present = await this.bus.read(axis.id, 'PRESENT_POSITION');
      if (present != null) present = await this.trackTurns(this.axes.indexOf(axis), present); // every caller released torque first
      await this.checkReference(this.axes.indexOf(axis));
      hwError = await this.bus.read(axis.id, 'HARDWARE_ERROR_STATUS');
    }
    // Its turn count is unknown since it lost power: its position may be a whole turn off.
    if (this.needsZero[this.axes.indexOf(axis)]) { this.say(`REFUSE reason=axis-needs-zero axis=${axis.name} raw=${present ?? 'x'}`); return null; }
    if (present != null && hwError === 0 && present >= axis.minRaw - margin && present <= axis.maxRaw + margin) return present;
    this.say(`REFUSE reason=axis-not-ready axis=${axis.name} raw=${present ?? -2147483648} min=${axis.minRaw - margin} max=${axis.maxRaw + margin} hw_error=${hwError ?? -1}`);
    return null;
  }

  /** streaming=true disables the motor's own profile (0 = unlimited): the stream below owns the trajectory and its speed cap. */
  private async configureAtCurrent(axis: Axis, present: number, streaming: boolean) {
    const b = this.bus, id = axis.id;
    await b.write(id, 'TORQUE_ENABLE', 0);
    // A tripped bus watchdog (it reads -1 after the page went silent) makes the motor refuse the
    // writes below, so it is cleared first. Done after them, one trip blocked every arm (2026-11-04).
    await this.setBusWatchdog(id);
    const refused = (step: string) => { this.say(`REFUSE reason=setup-write-refused axis=${axis.name} step=${step}`); return false; };
    // Writing Operating Mode makes the motor reset Goal PWM to PWM Limit (e-manual: "switching
    // Operating Mode resets the profile generator and limits"), which wipes the kept-power mark
    // (motorKeptPower). Before this guard every arm erased the mark, so the check at the 0 pose
    // right after ZERO_RETURN saw "lost power" on all four motors and asked for the 0 again, forever.
    // So: write the mode only when it is not extended position already, and put the mark back after.
    const marked = await this.motorKeptPower(id);
    if ((await b.read(id, 'OPERATING_MODE')) !== 4 && !(await b.writeVerify(id, 'OPERATING_MODE', 4))) return refused('mode'); // extended position
    if (!(await b.writeVerify(id, 'PROFILE_ACCELERATION', streaming ? 0 : axis.profileAcceleration))) return refused('profile-acceleration');
    if (!(await b.writeVerify(id, 'PROFILE_VELOCITY', streaming ? 0 : axis.profileVelocity))) return refused('profile-velocity');
    if (id === 2) for (const [reg, value] of Object.entries(TILT_GAINS)) if (!(await b.writeVerify(id, reg as keyof typeof TILT_GAINS, value))) return refused('tilt-gains');
    if (marked && !(await this.motorKeptPower(id)) && !(await this.markMotor(id))) return refused('mark');
    return (await b.write(id, 'GOAL_POSITION', present)) || refused('goal');
  }

  /** Clears a tripped bus watchdog and sets it again. Motors without the item still arm (INFO says so). */
  private async setBusWatchdog(id: number) {
    await this.bus.write(id, 'BUS_WATCHDOG', 0);
    const ok = await this.bus.writeVerify(id, 'BUS_WATCHDOG', BUS_WATCHDOG_UNITS);
    if (this.busWatchdog !== 'unsupported') this.busWatchdog = ok ? 'ok' : 'unsupported';
  }

  private async armAxis(axis: Axis) {
    await this.releaseAll('pre-arm');
    const present = await this.axisReady(axis);
    if (present == null) return;
    if (!(await this.configureAtCurrent(axis, present, false))) { await this.releaseAll('setup-failed'); return; }
    await sleep(30);
    const after = await this.bus.read(axis.id, 'PRESENT_POSITION');
    if (after == null || Math.abs(after - present) > 4 || !(await this.bus.write(axis.id, 'TORQUE_ENABLE', 1))) { await this.releaseAll('arm-failed'); return; }
    axis.goalRaw = present;
    this.active = axis;
    this.mode = 'SINGLE';
    this.lastHostMs = performance.now();
    this.say(`ARMED axis=${axis.name} raw=${present}`);
  }

  private async armAll() {
    await this.releaseAll('pre-arm-all');
    const present: number[] = [];
    for (const axis of this.axes) {
      const p = await this.axisReady(axis, ARM_MARGIN_RAW);
      if (p == null) return; // already released by pre-arm; keep the REFUSE detail visible
      present.push(p);
    }
    for (let i = 0; i < 4; i++) if (!(await this.configureAtCurrent(this.axes[i], present[i], true))) { await this.releaseAll('setup-all-failed'); return; }
    await sleep(30);
    for (let i = 0; i < 4; i++) {
      const after = await this.bus.read(this.axes[i].id, 'PRESENT_POSITION');
      if (after == null || Math.abs(after - present[i]) > 4 || !(await this.bus.write(this.axes[i].id, 'TORQUE_ENABLE', 1))) { await this.releaseAll('arm-all-failed'); return; }
      this.axes[i].goalRaw = present[i];
      this.trackingLagSince[i] = 0;
      this.streams[i] = { out: present[i], maxRawPerSec: profileToRawPerSec(this.axes[i].profileVelocity), lastWritten: present[i] };
    }
    this.mode = 'ALL';
    this.active = null;
    this.caughtUp = [false, false, false, false];
    this.lastHostMs = this.lastStreamMs = performance.now();
    this.monitorTicks = 0;
    this.timedMode = false;
    this.timed = [];
    this.clockSynced = false;
    this.say(`ARMED axis=ALL ${present.map((p, i) => `raw${i + 1}=${p}`).join(' ')}`);
  }

  private async moveAxis(axis: Axis, target: number) {
    if (this.mode !== 'SINGLE' || this.active !== axis) { this.say('REFUSE reason=axis-not-active'); return; }
    if (target < axis.minRaw || target > axis.maxRaw) { await this.releaseAll('target-outside-window'); return; }
    if (Math.abs(target - axis.goalRaw) > axis.maxStepRaw) { await this.releaseAll('step-too-large'); return; }
    if (!(await this.bus.write(axis.id, 'GOAL_POSITION', target))) { await this.releaseAll('goal-write-failed'); return; }
    axis.goalRaw = target;
    this.lastHostMs = performance.now();
    this.say(`GOAL axis=${axis.name} raw=${target}`);
  }

  /**
   * HOME y t b r: playback stopped. Glide there calmly, then release torque.
   * PREPARE y t b r: play pressed. Glide to the first pose, say PREPARED and hold until frames come.
   */
  private async startGlide(target: number[], release: boolean) {
    if (this.mode !== 'ALL') { this.say('REFUSE reason=timeline-not-active'); return; }
    for (let i = 0; i < 4; i++) {
      const a = this.axes[i];
      if (target[i] < a.minRaw || target[i] > a.maxRaw) { await this.releaseAll(release ? 'home-outside-window' : 'prepare-outside-window'); return; }
    }
    this.home = { target, startedMs: performance.now(), release };
    this.streams.forEach((s) => { s.vel = 0; });
    this.timedMode = false;
    this.timed = [];
    target.forEach((t, i) => { this.axes[i].goalRaw = t; });
    this.lastHostMs = performance.now();
    this.say(`${release ? 'HOMING' : 'PREPARING'} ${target.map((t, i) => `goal${i + 1}=${t}`).join(' ')}`);
  }

  /** FRAMET <hostMs> y t b r: queue a timestamped frame, played PLAYOUT_DELAY_MS behind on a Catmull-Rom curve. */
  private async moveTimedFrame(hostMs: number, target: number[]) {
    if (this.mode !== 'ALL') { this.say('REFUSE reason=timeline-not-active'); return; }
    for (let i = 0; i < 4; i++) {
      const a = this.axes[i];
      if (target[i] < a.minRaw || target[i] > a.maxRaw) { await this.releaseAll('frame-outside-window'); return; }
      if (Math.abs(target[i] - a.goalRaw) > a.maxStepRaw) { await this.releaseAll('frame-step-too-large'); return; }
    }
    this.home = null; // playback resumed before homing finished: follow the timeline again
    const last = this.timed[this.timed.length - 1];
    if (last && ((hostMs - last.hostMs) | 0) <= 0) return; // stale or duplicate
    if (last && ((hostMs - last.hostMs) | 0) > 500) { this.timedMode = false; this.clockSynced = false; } // gap: re-anchor
    if (!this.timedMode) {
      // First timed frame: start the curve from where the motors are commanded now.
      this.timedMode = true;
      this.timed = [{ hostMs: (hostMs - PLAYOUT_DELAY_MS) >>> 0, target: this.streams.map((s) => Math.round(s.out)) }];
    }
    if (this.timed.length === TIMED_BUF_LEN) this.timed.shift();
    this.timed.push({ hostMs, target: [...target] });
    target.forEach((t, i) => { this.axes[i].goalRaw = t; });
    const now = performance.now();
    const offset = Math.round(now) - hostMs;
    if (!this.clockSynced || offset < this.clockOffsetMs) { this.clockOffsetMs = offset; this.clockSynced = true; this.lastOffsetCreepMs = now; }
    this.lastHostMs = now;
  }

  /** Position of one axis at host time playMs, Catmull-Rom through the buffered frames. */
  private timedTarget(axis: number, playMs: number) {
    const f = this.timed;
    if (!f.length) return this.streams[axis].out;
    const rel = (ms: number) => (ms - f[0].hostMs) | 0;
    const p = rel(playMs);
    if (p <= 0) return f[0].target[axis];
    for (let i = 0; i + 1 < f.length; i++) {
      const t0 = rel(f[i].hostMs), t1 = rel(f[i + 1].hostMs);
      if (p >= t1) continue;
      const h = t1 - t0, u = (p - t0) / h;
      const p0 = f[i].target[axis], p1 = f[i + 1].target[axis];
      const m0 = i > 0 ? (p1 - f[i - 1].target[axis]) / (t1 - rel(f[i - 1].hostMs)) * h : p1 - p0;
      const m1 = i + 2 < f.length ? (f[i + 2].target[axis] - p0) / (rel(f[i + 2].hostMs) - t0) * h : p1 - p0;
      const u2 = u * u, u3 = u2 * u;
      return (2 * u3 - 3 * u2 + 1) * p0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * p1 + (u3 - u2) * m1;
    }
    return f[f.length - 1].target[axis]; // buffer ran dry: hold the newest target
  }

  /** Advances every axis toward the playout curve at its speed cap and Sync Writes the result. */
  private async serviceStream() {
    if (this.mode !== 'ALL') return;
    const now = performance.now();
    const elapsed = now - this.lastStreamMs;
    if (elapsed < STREAM_INTERVAL_MS) return;
    if (this.bus.busy) return; // a read is on the bus: the next tick catches up (dt below covers the gap)
    this.lastStreamMs = now;
    const dt = Math.min(0.05, elapsed / 1000);
    if (this.timedMode && now - this.lastOffsetCreepMs >= 1000) { this.clockOffsetMs++; this.lastOffsetCreepMs = now; } // follow slow clock drift
    const playMs = (Math.round(now) - this.clockOffsetMs - PLAYOUT_DELAY_MS) >>> 0;
    let changed = false;
    const goals = this.streams.map((s, i) => {
      const desired = this.home ? this.home.target[i] : this.timedMode ? this.timedTarget(i, playMs) : s.out;
      if (!this.caughtUp[i] && Math.abs(desired - s.out) <= CAUGHT_UP_RAW) this.caughtUp[i] = true;
      if (this.home) {
        // Calm glide: speed ramps up over GLIDE_RAMP_SEC and brakes (v = sqrt(2 a d)) into the target.
        const vMax = s.maxRawPerSec * HOME_SPEED_SHARE, acc = vMax / GLIDE_RAMP_SEC, rest = desired - s.out;
        const want = Math.sign(rest) * Math.min(vMax, Math.sqrt(2 * acc * Math.abs(rest)));
        const vel = s.vel ?? 0;
        s.vel = vel + clamp(want - vel, -acc * dt, acc * dt);
        s.out += s.vel * dt;
        if (Math.abs(desired - s.out) < 1 || Math.sign(desired - s.out) !== Math.sign(rest)) { s.out = desired; s.vel = 0; }
      } else {
        const maxDelta = s.maxRawPerSec * (this.caughtUp[i] ? 1 : HOME_SPEED_SHARE) * dt;
        s.out += clamp(desired - s.out, -maxDelta, maxDelta);
      }
      // Targets are always inside the window; only an axis armed just outside it may still be easing back in.
      const goal = clamp(Math.round(s.out), this.axes[i].minRaw - ARM_MARGIN_RAW, this.axes[i].maxRaw + ARM_MARGIN_RAW);
      if (goal !== s.lastWritten) changed = true;
      return goal;
    });
    if (!changed) return;
    try { await this.bus.syncWrite('GOAL_POSITION', goals.map((value, i) => ({ id: this.axes[i].id, value }))); }
    catch { await this.releaseAll('stream-sync-write-failed'); return; }
    goals.forEach((g, i) => { this.streams[i].lastWritten = g; });
  }

  // --- Monitoring
  private async monitorAll() {
    const got = await this.bus.syncRead(this.axes.map((a) => a.id), 'PRESENT_POSITION');
    got.forEach((g, i) => { this.telemetry.present[i] = g ? g.value : null; });
    if (got.some((g) => !g)) { await this.releaseAll('monitor-position-read-failed'); return; }
    if (got.some((g) => g!.error & ALERT_BIT)) { await this.releaseAll('monitor-fault'); return; }
    if (++this.monitorTicks >= TORQUE_CHECK_EVERY) {
      this.monitorTicks = 0;
      const torque = await this.bus.syncRead(this.axes.map((a) => a.id), 'TORQUE_ENABLE');
      if (torque.some((t) => t?.value !== 1)) { await this.releaseAll('monitor-torque-off'); return; }
    }
    const now = performance.now();
    got.forEach((g, i) => { this.remember(i, g!.value); this.telemetry.alert[i] = false; });
    for (let i = 0; i < 4; i++) {
      // Compare with what was actually commanded, not the host frame still being interpolated toward.
      if (Math.abs(got[i]!.value - this.streams[i].lastWritten) > this.axes[i].trackingToleranceRaw) {
        if (!this.trackingLagSince[i]) this.trackingLagSince[i] = now;
        else if (now - this.trackingLagSince[i] > TRACKING_TIMEOUT_MS) { await this.releaseAll('tracking-timeout'); return; }
      } else this.trackingLagSince[i] = 0;
    }
  }

  /** A glide is done when every axis is commanded at and measured near its target. */
  private async checkHome(now: number) {
    const home = this.home;
    if (!home || home.arrived || this.mode !== 'ALL') return;
    const arrived = home.target.every((t, i) => this.streams[i].lastWritten === t && Math.abs((this.telemetry.present[i] ?? Infinity) - t) <= HOME_ARRIVED_RAW);
    if (arrived) {
      if (home.release) { await this.verifyZeroAfterShow(); await this.releaseAll('home-done'); }
      else { home.arrived = true; this.say('PREPARED'); } // hold here until the timeline's frames come
    } else if (now - home.startedMs > HOME_TIMEOUT_MS) {
      // Never reached the 0 pose: its 0 cannot be checked, so the next show waits for a confirmation.
      if (home.release) { this.axes.forEach((_, i) => this.flag(i, 'check')); this.say(`ZERO_CHECK lost axes=${this.axes.map((a) => `${a.name}:check`).join(',')}`); }
      await this.releaseAll(home.release ? 'home-timeout' : 'prepare-timeout');
    }
  }

  private async monitorSingle() {
    const axis = this.active;
    if (!axis) return;
    const i = this.axes.indexOf(axis);
    const present = await this.bus.read(axis.id, 'PRESENT_POSITION');
    if (present == null || (await this.bus.read(axis.id, 'HARDWARE_ERROR_STATUS')) !== 0 || (await this.bus.read(axis.id, 'TORQUE_ENABLE')) !== 1) {
      await this.releaseAll('monitor-fault'); return;
    }
    if (Math.abs(present - axis.goalRaw) > axis.trackingToleranceRaw) {
      if (!this.trackingLagSince[i]) this.trackingLagSince[i] = performance.now();
      else if (performance.now() - this.trackingLagSince[i] > TRACKING_TIMEOUT_MS) { await this.releaseAll('tracking-timeout'); return; }
    } else this.trackingLagSince[i] = 0;
  }

  // --- Reports (same lines the firmware printed)
  /** TEL mode=ALL rx=4 p=..x4 g=..x4 alert=..x4 torque=1111 eyes=1,1 lights=1 i2c=0 bad=0 */
  private async printTelemetry() {
    const t = this.telemetry;
    if (this.mode !== 'ALL') {
      const ids = this.axes.map((a) => a.id);
      const pos = await this.bus.syncRead(ids, 'PRESENT_POSITION');
      const torque = await this.bus.syncRead(ids, 'TORQUE_ENABLE');
      for (let i = 0; i < 4; i++) {
        const p = pos[i];
        t.torque[i] = torque[i]?.value === 1;
        t.alert[i] = !!p && !!(p.error & ALERT_BIT);
        t.present[i] = !p ? null : t.torque[i] ? (this.remember(i, p.value), p.value) : await this.trackTurns(i, p.value);
      }
    }
    this.flushMemory();
    // A motor that did not answer is "x".
    const light = this.lightsInfo();
    const goals = this.axes.map((a, i) => (this.mode === 'ALL' ? this.streams[i].lastWritten : a.goalRaw));
    const rx = t.present.filter((p) => p != null).length;
    this.say(`TEL mode=${this.mode} rx=${rx} p=${t.present.map((p) => p ?? 'x').join(',')} g=${goals.join(',')}`
      + ` alert=${t.alert.map((a) => (a ? 1 : 0)).join(',')} torque=${t.torque.map((on) => (this.mode === 'ALL' || on ? '1' : '0')).join('')}`
      + ` eyes=${light.eyes[0] ? 1 : 0},${light.eyes[1] ? 1 : 0} lights=${light.lights ? 1 : 0} i2c=${light.i2c} bad=${light.bad}`);
  }

  private async printStatus() {
    const ids = this.axes.map((a) => a.id);
    const pos = await this.bus.syncRead(ids, 'PRESENT_POSITION');
    const torque = await this.bus.syncRead(ids, 'TORQUE_ENABLE');
    const active = this.mode === 'ALL' ? 'ALL' : this.mode === 'SINGLE' && this.active ? this.active.name : 'NONE';
    let line = `STATUS active=${active} ${pos.map((p, i) => `id${i + 1}=${p ? p.value : -2147483648}`).join(' ')} torque=${torque.map((t) => (t?.value === 1 ? '1' : '0')).join('')}`;
    if (this.mode === 'SINGLE' && this.active) line += ` goal=${this.active.goalRaw}`;
    else if (this.mode === 'ALL') line += ` ${this.axes.map((a, i) => `goal${i + 1}=${a.goalRaw}`).join(' ')}`;
    this.say(line);
  }

  private async printInfo() {
    this.say(`INFO controller=LIEU-U2D2 mode=timeline-calibrated-sync watchdog_ms=${WATCHDOG_MS} bus_watchdog=${this.busWatchdog}`);
    for (const a of this.axes) this.say(`LIMIT axis=${a.name} id=${a.id} min=${a.minRaw} max=${a.maxRaw} max_step=${a.maxStepRaw}`);
    this.say(`LAST_RELEASE reason=${this.lastRelease ? `${this.lastRelease.reason} ago_ms=${Math.round(performance.now() - this.lastRelease.at)}` : 'none'}`);
    this.say(`TURNS anchor=zero-confirm fixes=${this.turnFixes} ${this.lastKnown.map((v, i) => `last${i + 1}=${v}`).join(' ')}${this.lastFix ? ` last_fix=${this.lastFix.axis}:${this.lastFix.turns}` : ''}`);
    let homing = 'HOMING';
    for (const a of this.axes) homing += ` ${a.name}=${(await this.bus.read(a.id, 'HOMING_OFFSET')) ?? 'x'}/${(await this.motorKeptPower(a.id)) ? 'marked' : 'unmarked'}`;
    this.say(homing);
  }
}

/** Optional " ~HH" suffix (low byte of the character sum): returns the line without it, or null when damaged. */
export function stripChecksum(line: string): string | null {
  const m = line.match(/^(.*) ~([0-9A-Fa-f]{2})$/);
  if (!m) return line;
  let sum = 0;
  for (let i = 0; i < m[1].length; i++) sum = (sum + m[1].charCodeAt(i)) & 0xff;
  return sum === parseInt(m[2], 16) ? m[1] : null;
}
