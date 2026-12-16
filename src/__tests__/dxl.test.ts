import { describe, expect, it } from 'vitest';
import { crc16, packet, StatusParser, INST, REG, type DxlBus, type Reg } from '../runtime/dxlBus';
import { DxlController, stripChecksum, type MotorMemory } from '../runtime/dxlController';
import { withChecksum } from '../runtime/hardware';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0').toUpperCase()).join(' ');

describe('DYNAMIXEL Protocol 2.0 packets', () => {
  it('matches the ROBOTIS e-Manual ping example', () => {
    expect(hex(packet(1, INST.PING))).toBe('FF FF FD 00 01 03 00 01 19 4E');
  });

  it('matches the e-Manual write example (ID 1, Goal Position 512)', () => {
    // Torque-off style write of 4 bytes at 116: CRC is checked by recomputation.
    const p = packet(1, INST.WRITE, [116, 0, 0, 2, 0, 0]);
    expect(hex(p.slice(0, 13))).toBe('FF FF FD 00 01 09 00 03 74 00 00 02 00');
    expect(crc16(p, p.length - 2)).toBe(p[p.length - 2] | (p[p.length - 1] << 8));
  });

  it('stuffs FF FF FD inside parameters and the parser removes it', () => {
    // Goal Position -3 (FD FF FF FF) right after 0xFF bytes would form FF FF FD.
    const p = packet(2, INST.WRITE, [0xff, 0xff, 0xfd, 0x01]);
    expect(hex(p.slice(7, 13))).toBe('03 FF FF FD FD 01');
    expect(p[5] | (p[6] << 8)).toBe(p.length - 7);
    // A status packet carrying the same bytes round-trips through the parser.
    const status = packet(2, 0x55, [0x00, 0xff, 0xff, 0xfd, 0x01]);
    const parser = new StatusParser();
    const got = parser.push(Uint8Array.from([0x12, ...status.slice(0, 6)])).concat(parser.push(status.slice(6)));
    expect(got).toHaveLength(1);
    expect(Array.from(got[0].params)).toEqual([0xff, 0xff, 0xfd, 0x01]);
  });

  it('drops a status packet with a bad CRC', () => {
    const status = packet(3, 0x55, [0x00, 1, 2]);
    status[status.length - 1] ^= 0xff;
    expect(new StatusParser().push(status)).toHaveLength(0);
  });
});

describe('checksummed lines', () => {
  it('strips a valid checksum and rejects a damaged line', () => {
    expect(stripChecksum(withChecksum('FRAMET 10 1 2 3 4'))).toBe('FRAMET 10 1 2 3 4');
    expect(stripChecksum(withChecksum('FRAMET 10 1 2 3 4').replace('3', '8'))).toBeNull();
    expect(stripChecksum('HOST')).toBe('HOST');
  });
});

/** Four X-series motors at their default pose, torque off. */
class FakeBus {
  closed = false;
  busy = false;
  regs = new Map<number, Partial<Record<Reg, number>>>();
  syncWrites: number[][] = [];
  constructor(present: number[]) {
    // GOAL_PWM one below the limit: the motors kept power since their turn count was confirmed.
    present.forEach((p, i) => this.regs.set(i + 1, { PRESENT_POSITION: p, TORQUE_ENABLE: 0, HARDWARE_ERROR_STATUS: 0, PWM_LIMIT: 885, GOAL_PWM: 884, HOMING_OFFSET: 0, OPERATING_MODE: 3 }));
  }
  private all(id: number) { return id === 0xfe ? [...this.regs.keys()] : [id]; }
  async ping(id: number) { return this.regs.has(id); }
  async read(id: number, reg: Reg) { return this.regs.get(id)?.[reg] ?? (this.regs.has(id) ? 0 : null); }
  async write(id: number, reg: Reg, value: number) {
    for (const m of this.all(id)) {
      const r = this.regs.get(m)!;
      // Like the real motor: a tripped bus watchdog (-1) refuses profile and goal writes until it is cleared.
      if (r.BUS_WATCHDOG === -1 && /^(PROFILE|GOAL)_/.test(reg)) return false;
      if (reg === 'HOMING_OFFSET') r.PRESENT_POSITION = (r.PRESENT_POSITION ?? 0) + value - (r.HOMING_OFFSET ?? 0);
      // Like the real motor (e-manual): writing Operating Mode resets the profile and Goal PWM (to PWM Limit),
      // which erases the controller's kept-power mark unless it puts it back.
      if (reg === 'OPERATING_MODE') { r.GOAL_PWM = r.PWM_LIMIT; r.PROFILE_VELOCITY = 0; r.PROFILE_ACCELERATION = 0; }
      r[reg] = value;
    }
    return true;
  }
  async writeVerify(id: number, reg: Reg, value: number) { return this.write(id, reg, value); }
  async syncRead(ids: number[], reg: Reg) { return ids.map((id) => (this.regs.has(id) ? { value: this.regs.get(id)![reg] ?? 0, error: 0 } : null)); }
  async syncWrite(reg: Reg, values: { id: number; value: number }[]) {
    this.syncWrites.push(values.map((v) => v.value));
    for (const v of values) { this.regs.get(v.id)![reg] = v.value; if (reg === 'GOAL_POSITION') this.regs.get(v.id)!.PRESENT_POSITION = v.value; }
  }
}

const DEFAULT_POSE = [1323, 2038, -1697, 1177];
const makeController = (present = DEFAULT_POSE, memory: MotorMemory | null = null) => {
  localStorage.clear();
  const bus = new FakeBus(present);
  const lines: string[] = [];
  const saved: MotorMemory[] = [];
  // The recorded 0: every fake motor's Homing Offset is 0.
  const ctl = new DxlController(bus as unknown as DxlBus, (l) => lines.push(l), () => ({ eyes: [true, true], lights: false, i2c: 0, bad: 0 }), [0, 0, 0, 0],
    memory, (m) => saved.push(m));
  return { bus, ctl, lines, saved };
};
/** Runs the controller loop until `line` is said (or the time runs out). */
const runUntil = async (ctl: DxlController, lines: string[], line: string, ms = 3000) => {
  const until = performance.now() + ms;
  while (performance.now() < until && !lines.includes(line)) { await ctl.loop(); await new Promise((r) => setTimeout(r, 5)); }
};

// vitest runs in node: give the controller a minimal localStorage.
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, clear: () => store.clear(),
};

describe('U2D2 controller (STAGE7 port)', () => {
  it('arms all four axes at their present position with the profile off and the tilt gains set', async () => {
    const { bus, ctl, lines } = makeController();
    await ctl.command('ARM ALL');
    expect(lines.at(-1)).toBe('ARMED axis=ALL raw1=1323 raw2=2038 raw3=-1697 raw4=1177');
    for (let id = 1; id <= 4; id++) {
      const r = bus.regs.get(id)!;
      expect(r).toMatchObject({ TORQUE_ENABLE: 1, OPERATING_MODE: 4, PROFILE_VELOCITY: 0, PROFILE_ACCELERATION: 0, GOAL_POSITION: DEFAULT_POSE[id - 1], BUS_WATCHDOG: 100 });
    }
    expect(bus.regs.get(2)).toMatchObject({ POSITION_P_GAIN: 650, POSITION_I_GAIN: 0, POSITION_D_GAIN: 0 });
    // The kept-power mark survives arming (the mode write would have reset Goal PWM): the 0 stays trusted.
    for (let id = 1; id <= 4; id++) expect(bus.regs.get(id)!.GOAL_PWM).toBe(884);
  });

  it('arms again after the page went silent and tripped the motors\' bus watchdog', async () => {
    const { bus, ctl, lines } = makeController();
    for (let id = 1; id <= 4; id++) { bus.regs.get(id)!.BUS_WATCHDOG = -1; bus.regs.get(id)!.OPERATING_MODE = 4; }
    await ctl.command('ARM ALL');
    expect(lines).not.toContain('RELEASE reason=setup-all-failed');
    expect(lines.at(-1)).toMatch(/^ARMED axis=ALL /);
    for (let id = 1; id <= 4; id++) expect(bus.regs.get(id)).toMatchObject({ TORQUE_ENABLE: 1, BUS_WATCHDOG: 100, PROFILE_VELOCITY: 0, GOAL_PWM: 884 });
  });

  it('says which motor and step refused a setup write', async () => {
    const { bus, ctl, lines } = makeController();
    const write = bus.write.bind(bus);
    bus.write = async (id, reg, value) => (id === 4 && reg === 'PROFILE_VELOCITY' ? false : write(id, reg, value));
    await ctl.command('ARM ALL');
    expect(lines).toContain('REFUSE reason=setup-write-refused axis=RAIL step=profile-velocity');
    expect(lines.at(-1)).toBe('RELEASE reason=setup-all-failed');
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
  });

  it('keeps the 0 trusted through ZERO_RETURN → arm → glide → check, instead of asking for the 0 again', async () => {
    const { bus, ctl, lines } = makeController([1323 + 40, 2038, -1697, 1177]);
    await ctl.command('ZERO_RETURN');
    await runUntil(ctl, lines, 'RELEASE reason=home-done');
    expect(lines).toContain('ZERO_CHECK ok');
    expect(lines).not.toContain('ZERO_CHECK lost axes=YAW:power,TILT:power,BODY:power,RAIL:power');
    expect(lines.filter((l) => l.startsWith('NEEDS_ZERO')).every((l) => l === 'NEEDS_ZERO axes=none')).toBe(true);
    for (let id = 1; id <= 4; id++) expect(bus.regs.get(id)!.GOAL_PWM).toBe(884);
    await ctl.command('ARM ALL');
    expect(lines.at(-1)).toMatch(/^ARMED axis=ALL /);
  });

  it('refuses to arm an axis outside its window (plus margin) and keeps torque off', async () => {
    const { bus, ctl, lines } = makeController([1323, 2600, -1697, 1177]);
    await ctl.command('ARM ALL');
    expect(lines.some((l) => l.startsWith('REFUSE reason=axis-not-ready axis=TILT raw=2600'))).toBe(true);
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
  });

  it('releases on a frame outside the window', async () => {
    const { bus, ctl, lines } = makeController();
    await ctl.command('ARM ALL');
    await ctl.command(withChecksum('FRAMET 1000 1323 9999 -1697 1177'));
    expect(lines.at(-1)).toBe('RELEASE reason=frame-outside-window');
    expect(bus.regs.get(2)!.TORQUE_ENABLE).toBe(0);
  });

  it('streams buffered frames as speed-capped Sync Writes', async () => {
    const { bus, ctl } = makeController();
    await ctl.command('ARM ALL');
    const t0 = Math.round(performance.now());
    for (let k = 1; k <= 6; k++) await ctl.command(`FRAMET ${t0 + k * 33} ${1323 + k * 20} 2038 -1697 1177`);
    const until = performance.now() + 400;
    while (performance.now() < until) { await ctl.loop(); await new Promise((r) => setTimeout(r, 5)); }
    expect(bus.syncWrites.length).toBeGreaterThan(3);
    const yaw = bus.syncWrites.map((w) => w[0]);
    for (let i = 1; i < yaw.length; i++) expect(yaw[i]).toBeGreaterThanOrEqual(yaw[i - 1]);
    expect(yaw.at(-1)).toBe(1323 + 6 * 20);
  });

  it('never guesses the turn count of a motor that lost power: it waits for the 0-pose confirmation', async () => {
    const { bus, ctl, lines } = makeController([1323 + 4096, 2038, -1697, 1177]);
    bus.regs.get(1)!.GOAL_PWM = 885; // the yaw motor lost power: no mark
    await ctl.start();
    expect(lines).toContain('NEEDS_ZERO axes=YAW:power');
    expect(bus.regs.get(1)!.HOMING_OFFSET).toBe(0); // nothing corrected on its own
    await ctl.command('ARM ALL');
    expect(lines.at(-1)).toBe('REFUSE reason=axis-needs-zero axis=YAW raw=5419');
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
    // The operator confirms the robot stands at the 0 pose: the whole turn is put back, then it arms.
    await ctl.command('ZERO_CONFIRM');
    expect(lines).toContain('TURNS axis=YAW read=5419 turns=-1 now=1323');
    expect(lines).toContain('ZERO_REF homing=-4096,0,0,0'); // the new recorded 0
    expect(lines.at(-1)).toBe('NEEDS_ZERO axes=none');
    expect(bus.regs.get(1)!.GOAL_PWM).toBe(884);
    await ctl.command('ARM ALL');
    expect(lines.at(-1)).toBe('ARMED axis=ALL raw1=1323 raw2=2038 raw3=-1697 raw4=1177');
  });

  it('a rail parked at its far end is not shifted by a guess (the 2026-11-03 overrun)', async () => {
    const { bus, ctl, lines } = makeController([1323, 2038, -1697, 5300 - 4096]);
    bus.regs.get(4)!.GOAL_PWM = 885; // the rail motor lost power while parked near the monitor end
    await ctl.start();
    expect(lines).toContain('NEEDS_ZERO axes=RAIL:power');
    await ctl.command('ARM ALL');
    expect(lines.at(-1)).toMatch(/^REFUSE reason=axis-needs-zero axis=RAIL/);
    expect(bus.regs.get(4)!.HOMING_OFFSET).toBe(0);
  });

  it('refuses to arm when something else rewrote a motor 0 (Homing Offset differs from the record)', async () => {
    const { bus, ctl, lines } = makeController();
    bus.regs.get(1)!.HOMING_OFFSET = -8192; // e.g. an old page shifted Yaw by two turns
    await ctl.command('ARM ALL');
    expect(lines).toContain('NEEDS_ZERO axes=YAW:ref');
    expect(lines.at(-1)).toMatch(/^REFUSE reason=axis-needs-zero axis=YAW/);
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
  });

  it('the 0 button glides home on its own when every motor kept power, and checks the 0 there', async () => {
    const { bus, ctl, lines } = makeController([1323 + 600, 2038 + 100, -1697 - 800, 1177 + 500]);
    await ctl.start();
    (ctl as unknown as { zeroWhy: unknown[] }).zeroWhy[0] = 'check'; // e.g. the glide after a show timed out
    await ctl.command('ZERO_RETURN');
    expect(lines).toContain('TURNS axis=YAW read=1923 turns=0 now=1923 via=kept');
    expect(lines).toContain('NEEDS_ZERO axes=none');
    expect(lines).toContain('ARMED axis=ALL raw1=1923 raw2=2138 raw3=-2497 raw4=1677');
    expect(lines.at(-1)).toBe('HOMING goal1=1323 goal2=2038 goal3=-1697 goal4=1177');
    await runUntil(ctl, lines, 'RELEASE reason=home-done', 5000);
    expect(lines).toContain('ZERO_CHECK ok');
    expect([1, 2, 3, 4].map((id) => bus.regs.get(id)!.PRESENT_POSITION)).toEqual(DEFAULT_POSE);
    expect([1, 2, 3, 4].map((id) => bus.regs.get(id)!.HOMING_OFFSET)).toEqual([0, 0, 0, 0]); // the 0 itself never moves
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
  });

  it('a motor that lost power gets its turn from its travel when only one turn fits (Tilt)', async () => {
    const { bus, ctl, lines } = makeController([1323, 2100 - 4096, -1697, 1177]);
    bus.regs.get(2)!.GOAL_PWM = 885;
    await ctl.start();
    expect(lines).toContain('NEEDS_ZERO axes=TILT:power');
    await ctl.command('ZERO_RETURN');
    expect(lines).toContain('TURNS axis=TILT read=-1996 turns=1 now=2100 via=range');
    expect(lines).toContain('ZERO_REF homing=0,4096,0,0');
    expect(bus.regs.get(2)!.GOAL_PWM).toBe(884);
    await runUntil(ctl, lines, 'RELEASE reason=home-done');
    expect(lines).toContain('ZERO_CHECK ok');
    expect(bus.regs.get(2)!.PRESENT_POSITION).toBe(2038);
  });

  it('a motor that lost power gets its turn from where the app last saw it (Body), and that memory is kept', async () => {
    const memory = { seen: [1300, 2038, -1397, 1177], homing: [0, 0, 0, 0] };
    const { bus, ctl, lines, saved } = makeController([1323, 2038, -1397 + 4096, 1177], memory);
    bus.regs.get(3)!.GOAL_PWM = 885;
    await ctl.start();
    expect(lines).toContain('NEEDS_ZERO axes=BODY:power');
    await ctl.loop(); // telemetry: trusted motors are remembered (Yaw moved a little), the flagged one is not
    expect(saved.at(-1)).toEqual({ seen: [1323, 2038, -1397, 1177], homing: [0, 0, 0, 0] });
    await ctl.command('ZERO_RETURN');
    expect(lines).toContain('TURNS axis=BODY read=2699 turns=-1 now=-1397 via=memory');
    await runUntil(ctl, lines, 'RELEASE reason=home-done');
    expect(lines).toContain('ZERO_CHECK ok');
    expect(bus.regs.get(3)!.PRESENT_POSITION).toBe(-1697);
    expect(saved.at(-1)!.seen[2]).toBe(-1697);
    expect(saved.at(-1)!.homing[2]).toBe(-4096);
  });

  it('an axis moved while it had no power is asked for by hand, and nothing moves until then', async () => {
    // Last seen at the 0 pose; moved ~30 deg while unpowered, so no whole turn matches the memory.
    const { bus, ctl, lines } = makeController([1323, 2038, -497 + 4096, 1177], { seen: [1323, 2038, -1697, 1177], homing: [0, 0, 0, 0] });
    bus.regs.get(3)!.GOAL_PWM = 885;
    await ctl.start();
    await ctl.command('ZERO_RETURN');
    expect(lines.at(-1)).toBe('ZERO_RETURN hand axes=BODY');
    expect([1, 2, 3, 4].map((id) => bus.regs.get(id)!.HOMING_OFFSET)).toEqual([0, 0, 0, 0]);
    expect(lines.some((l) => l.startsWith('ARMED'))).toBe(false);
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
    // The operator turns the body roughly to the front (here 12 deg off): the exact turn follows, then the glide.
    bus.regs.get(3)!.PRESENT_POSITION = -1197 + 4096;
    await ctl.command('ZERO_RETURN HAND');
    expect(lines).toContain('TURNS axis=BODY read=2899 turns=-1 now=-1197 via=hand');
    await runUntil(ctl, lines, 'RELEASE reason=home-done');
    expect(lines).toContain('ZERO_CHECK ok');
    expect(bus.regs.get(3)!.PRESENT_POSITION).toBe(-1697);
  });

  it('never settles on its own a 0 that something else rewrote, or a memory from another Homing Offset', async () => {
    const rewritten = makeController();
    rewritten.bus.regs.get(1)!.HOMING_OFFSET = -8192;
    await rewritten.ctl.start();
    await rewritten.ctl.command('ZERO_RETURN');
    expect(rewritten.lines.at(-1)).toBe('ZERO_RETURN hand axes=YAW');
    expect(rewritten.bus.regs.get(1)!.HOMING_OFFSET).toBe(-8192);
    const otherFrame = makeController([1323, 2038, -1397 + 4096, 1177], { seen: [1323, 2038, -1397, 1177], homing: [0, 0, 4096, 0] });
    otherFrame.bus.regs.get(3)!.GOAL_PWM = 885;
    await otherFrame.ctl.start();
    await otherFrame.ctl.command('ZERO_RETURN');
    expect(otherFrame.lines.at(-1)).toBe('ZERO_RETURN hand axes=BODY');
  });

  it('refuses the 0 button while outputs are armed', async () => {
    const { ctl, lines } = makeController();
    await ctl.command('ARM YAW');
    await ctl.command('ZERO_RETURN');
    expect(lines.at(-1)).toBe('REFUSE reason=zero-return-armed');
  });

  it('nothing but ZERO_CONFIRM can move a 0: there is no turn-fix command', async () => {
    const { bus, ctl, lines } = makeController();
    await ctl.command('TURNFIX YAW 1');
    expect(lines.at(-1)).toBe('REFUSE reason=unknown-command');
    expect(bus.regs.get(1)!.HOMING_OFFSET).toBe(0);
  });

  it('checks the 0 after every show and blocks the next one when it was lost', async () => {
    const run = async (losePower: boolean) => {
      const { bus, ctl, lines } = makeController([1323 + 300, 2038, -1697, 1177]);
      await ctl.command('ARM ALL');
      if (losePower) bus.regs.get(3)!.GOAL_PWM = 885; // the body motor browned out during the show
      await ctl.command('HOME 1323 2038 -1697 1177');
      const until = performance.now() + 2000;
      while (performance.now() < until && !lines.includes('RELEASE reason=home-done')) { await ctl.loop(); await new Promise((r) => setTimeout(r, 5)); }
      return { ctl, lines };
    };
    const good = await run(false);
    expect(good.lines).toContain('ZERO_CHECK ok');
    expect(good.lines.indexOf('ZERO_CHECK ok')).toBeLessThan(good.lines.indexOf('RELEASE reason=home-done'));
    const bad = await run(true);
    expect(bad.lines).toContain('ZERO_CHECK lost axes=BODY:power');
    await bad.ctl.command('ARM ALL');
    expect(bad.lines.at(-1)).toMatch(/^REFUSE reason=axis-needs-zero axis=BODY/);
  });

  it('HOME glides slowly to the 0 pose and then releases torque', async () => {
    const { bus, ctl, lines } = makeController([1323 + 400, 2038, -1697, 1177]);
    await ctl.command('ARM ALL');
    await ctl.command('HOME 1323 2038 -1697 1177');
    expect(lines.at(-1)).toBe('HOMING goal1=1323 goal2=2038 goal3=-1697 goal4=1177');
    const until = performance.now() + 1500;
    while (performance.now() < until && !lines.includes('RELEASE reason=home-done')) { await ctl.loop(); await new Promise((r) => setTimeout(r, 5)); }
    const yaw = bus.syncWrites.map((w) => w[0]);
    // 25% of the yaw cap (~1400 raw/s): 400 raw takes roughly 0.3 s, in many small steps, never past the target.
    expect(yaw.length).toBeGreaterThan(10);
    expect(Math.max(...yaw.slice(1).map((v, i) => yaw[i] - v))).toBeLessThan(80);
    expect(Math.min(...yaw)).toBe(1323);
    expect(lines).toContain('RELEASE reason=home-done');
    expect([...bus.regs.values()].every((r) => r.TORQUE_ENABLE === 0)).toBe(true);
  });

  it('PREPARE glides calmly to the start pose, says PREPARED and keeps holding', async () => {
    const { bus, ctl, lines } = makeController();
    await ctl.command('ARM ALL');
    await ctl.command('PREPARE 2323 2038 -1697 1177');
    expect(lines.at(-1)).toBe('PREPARING goal1=2323 goal2=2038 goal3=-1697 goal4=1177');
    const until = performance.now() + 3000;
    while (performance.now() < until && !lines.includes('PREPARED')) { await ctl.loop(); await new Promise((r) => setTimeout(r, 5)); }
    expect(lines).toContain('PREPARED');
    const yaw = bus.syncWrites.map((w) => w[0]);
    const steps = yaw.slice(1).map((v, i) => v - yaw[i]);
    // Starts slowly, never overshoots, and slows down again before the target.
    expect(steps[0]).toBeLessThan(20);
    expect(Math.max(...yaw)).toBe(2323);
    expect(steps.at(-1)!).toBeLessThan(Math.max(...steps));
    expect(bus.regs.get(1)!.TORQUE_ENABLE).toBe(1);
    expect(lines.slice(lines.findIndex((l) => l.startsWith('PREPARING'))).some((l) => l.startsWith('RELEASE'))).toBe(false);
  });

  it('refuses HOME when the timeline is not armed', async () => {
    const { ctl, lines } = makeController();
    await ctl.command('HOME 1323 2038 -1697 1177');
    expect(lines.at(-1)).toBe('REFUSE reason=timeline-not-active');
  });

  it('releases torque when the host goes quiet', async () => {
    const { ctl, lines } = makeController();
    await ctl.command('ARM YAW');
    expect(lines.at(-1)).toBe('ARMED axis=YAW raw=1323');
    await new Promise((r) => setTimeout(r, 800));
    await ctl.loop();
    expect(lines.at(-1)).toBe('RELEASE reason=watchdog');
  });

  it('reports telemetry in the firmware TEL format', async () => {
    const { ctl, lines } = makeController();
    await ctl.loop();
    expect(lines.find((l) => l.startsWith('TEL '))).toBe('TEL mode=OFF rx=4 p=1323,2038,-1697,1177 g=1323,2038,-1697,1177 alert=0,0,0,0 torque=0000 eyes=1,1 lights=0 i2c=0 bad=0');
  });
});

it('REG table matches the X-series control table', () => {
  expect(REG.GOAL_POSITION).toEqual([116, 4]);
  expect(REG.PRESENT_POSITION).toEqual([132, 4]);
  expect(REG.TORQUE_ENABLE).toEqual([64, 1]);
});
