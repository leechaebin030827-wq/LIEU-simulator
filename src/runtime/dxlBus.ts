/**
 * ROBOTIS U2D2 (FTDI FT232H) over Web Serial: DYNAMIXEL Protocol 2.0 packets.
 * Replaces the DYNAMIXEL Shield on the UNO R4 (2026-11-02). Every bus operation is
 * serialized: the TTL bus is half-duplex, so nothing is sent while motors may still answer.
 */

export const U2D2_VID = 0x0403, U2D2_PID = 0x6014;
export const DXL_BAUD = 115200;
export const BROADCAST_ID = 0xfe;

export const INST = { PING: 0x01, READ: 0x02, WRITE: 0x03, SYNC_READ: 0x82, SYNC_WRITE: 0x83 } as const;
const INST_STATUS = 0x55;

/** X-series control table items used by the controller: [address, size]. */
export const REG = {
  OPERATING_MODE: [11, 1],
  HOMING_OFFSET: [20, 4],
  PWM_LIMIT: [36, 2],
  TORQUE_ENABLE: [64, 1],
  HARDWARE_ERROR_STATUS: [70, 1],
  POSITION_D_GAIN: [80, 2],
  POSITION_I_GAIN: [82, 2],
  POSITION_P_GAIN: [84, 2],
  BUS_WATCHDOG: [98, 1],
  GOAL_PWM: [100, 2],
  PROFILE_ACCELERATION: [108, 4],
  PROFILE_VELOCITY: [112, 4],
  GOAL_POSITION: [116, 4],
  PRESENT_POSITION: [132, 4],
} as const satisfies Record<string, readonly [number, 1 | 2 | 4]>;
export type Reg = keyof typeof REG;
/** Status packet error byte: bit 7 is the Alert flag (a hardware error is latched in the motor). */
export const ALERT_BIT = 0x80;
const SIGNED: ReadonlySet<Reg> = new Set<Reg>(['HOMING_OFFSET', 'GOAL_POSITION', 'PRESENT_POSITION', 'BUS_WATCHDOG']);

export function crc16(data: Uint8Array, length = data.length): number {
  let crc = 0;
  for (let n = 0; n < length; n++) {
    crc ^= data[n] << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Protocol 2.0 byte stuffing: FF FF FD inside instruction+params gets an extra FD. */
function stuff(body: number[]): number[] {
  const out: number[] = [];
  for (const b of body) {
    out.push(b);
    const n = out.length;
    if (n >= 3 && out[n - 3] === 0xff && out[n - 2] === 0xff && out[n - 1] === 0xfd) out.push(0xfd);
  }
  return out;
}

function unstuff(body: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < body.length; i++) {
    out.push(body[i]);
    const n = out.length;
    if (n >= 3 && out[n - 3] === 0xff && out[n - 2] === 0xff && out[n - 1] === 0xfd && body[i + 1] === 0xfd) i++;
  }
  return Uint8Array.from(out);
}

export function packet(id: number, instruction: number, params: ArrayLike<number> = []): Uint8Array {
  const body = stuff([instruction, ...Array.from(params)]);
  const length = body.length + 2;
  const bytes = Uint8Array.from([0xff, 0xff, 0xfd, 0x00, id, length & 0xff, length >> 8, ...body, 0, 0]);
  const crc = crc16(bytes, bytes.length - 2);
  bytes[bytes.length - 2] = crc & 0xff; bytes[bytes.length - 1] = crc >> 8;
  return bytes;
}

export const le = (value: number, size: 1 | 2 | 4) => {
  const out: number[] = [];
  for (let i = 0; i < size; i++) out.push((value >>> (8 * i)) & 0xff);
  return out;
};
const fromLe = (data: Uint8Array, offset: number, size: number, signed: boolean) => {
  let v = 0;
  for (let i = size - 1; i >= 0; i--) v = v * 256 + data[offset + i];
  if (signed && v >= 2 ** (8 * size - 1)) v -= 2 ** (8 * size);
  return v;
};

export type Status = { id: number; error: number; params: Uint8Array };

/** Splits a receive stream into status packets (CRC checked, unstuffed). */
export class StatusParser {
  private rx = new Uint8Array(0);
  push(chunk: Uint8Array): Status[] {
    const joined = new Uint8Array(this.rx.length + chunk.length);
    joined.set(this.rx); joined.set(chunk, this.rx.length);
    let rx = joined;
    const out: Status[] = [];
    for (;;) {
      let start = -1;
      for (let i = 0; i + 3 < rx.length; i++) if (rx[i] === 0xff && rx[i + 1] === 0xff && rx[i + 2] === 0xfd && rx[i + 3] === 0) { start = i; break; }
      if (start < 0) { rx = rx.slice(Math.max(0, rx.length - 3)); break; }
      rx = rx.slice(start);
      if (rx.length < 7) break;
      const total = 7 + (rx[5] | (rx[6] << 8));
      if (total < 11 || total > 1024) { rx = rx.slice(1); continue; }
      if (rx.length < total) break;
      const frame = rx.slice(0, total);
      if (crc16(frame, total - 2) !== (frame[total - 2] | (frame[total - 1] << 8))) { rx = rx.slice(1); continue; }
      rx = rx.slice(total);
      const body = unstuff(frame.slice(7, total - 2));
      if (body[0] === INST_STATUS) out.push({ id: frame[4], error: body[1], params: body.slice(2) });
    }
    this.rx = rx;
    return out;
  }
}

type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
};
export const isU2D2 = (p: SerialPortLike) => { const i = p.getInfo?.() ?? {}; return i.usbVendorId === U2D2_VID && i.usbProductId === U2D2_PID; };

const REPLY_TIMEOUT_MS = 60; // the FT232H delivers in chunks every few ms (USB latency timer)

/** One open U2D2. Operations queue up; each waits for its replies (or times out) before the next goes out. */
export class DxlBus {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private parser = new StatusParser();
  private waiting: { want: number; got: Status[]; done: () => void } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  closed = false;
  onLost: (reason: string) => void = () => undefined;
  stats = { packets: 0, timeouts: 0, crcDrops: 0 };

  constructor(readonly port: SerialPortLike) {}

  async open() {
    await this.port.open({ baudRate: DXL_BAUD, bufferSize: 4096 });
    if (!this.port.readable || !this.port.writable) throw new Error('U2D2 serial streams unavailable');
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    void this.readLoop();
  }

  async close() {
    this.closed = true;
    try { await this.reader?.cancel(); } catch { /* best effort */ }
    try { this.reader?.releaseLock(); } catch { /* best effort */ }
    try { this.writer?.releaseLock(); } catch { /* best effort */ }
    try { await this.port.close(); } catch { /* best effort */ }
  }

  private async readLoop() {
    while (!this.closed && this.reader) {
      try {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (!value?.length) continue;
        for (const s of this.parser.push(value)) {
          const w = this.waiting;
          if (!w) continue; // a late answer to an operation that already timed out
          w.got.push(s);
          if (w.got.length >= w.want) w.done();
        }
      } catch {
        if (this.closed) return;
        // A framing error ends this reader; the port hands out a fresh readable stream.
        try { this.reader?.releaseLock(); } catch { /* already released */ }
        this.reader = this.port.readable ? this.port.readable.getReader() : null;
      }
    }
    if (!this.closed) { this.closed = true; this.onLost('U2D2 USB 연결 끊김'); }
  }

  /** Broadcast Torque Enable = 0 right now, ahead of the queue (page is closing; there is no time to wait). */
  torqueOffNow() {
    if (this.closed || !this.writer) return;
    void this.writer.write(packet(BROADCAST_ID, INST.WRITE, [...le(REG.TORQUE_ENABLE[0], 2), 0])).catch(() => undefined);
  }

  /** True while an operation is queued or on the wire (the stream skips a tick instead of queuing behind it). */
  get busy() { return this.pending > 0; }

  /** Sends one packet and collects `want` status packets (0 = none expected). */
  transact(id: number, instruction: number, params: ArrayLike<number>, want: number): Promise<Status[]> {
    this.pending++;
    const run = async () => {
      if (this.closed || !this.writer) throw new Error('U2D2 연결 안 됨');
      const got: Status[] = [];
      let finish = () => undefined as void;
      const done = want > 0 ? new Promise<void>((resolve) => { finish = resolve; }) : Promise.resolve();
      this.waiting = want > 0 ? { want, got, done: () => finish() } : null;
      await this.writer.write(packet(id, instruction, params));
      this.stats.packets++;
      if (want > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([done, new Promise<void>((resolve) => { timer = setTimeout(resolve, REPLY_TIMEOUT_MS); })]);
        clearTimeout(timer);
        this.waiting = null;
        if (got.length < want) this.stats.timeouts++;
      }
      return got;
    };
    const op = this.queue.then(run, run).finally(() => { this.pending--; });
    this.queue = op.catch(() => undefined);
    return op;
  }

  async ping(id: number) {
    return (await this.transact(id, INST.PING, [], 1)).some((s) => s.id === id);
  }

  /** Reads one item; null when the motor did not answer or reported an error. */
  async read(id: number, reg: Reg): Promise<number | null> {
    const [addr, size] = REG[reg];
    const [s] = await this.transact(id, INST.READ, [...le(addr, 2), ...le(size, 2)], 1);
    if (!s || s.id !== id || (s.error & 0x7f) || s.params.length !== size) return null;
    return fromLe(s.params, 0, size, SIGNED.has(reg));
  }

  /** Writes one item and waits for the motor's acknowledgement. */
  async write(id: number, reg: Reg, value: number): Promise<boolean> {
    const [addr, size] = REG[reg];
    const [s] = await this.transact(id, INST.WRITE, [...le(addr, 2), ...le(value, size)], id === BROADCAST_ID ? 0 : 1);
    return id === BROADCAST_ID || (!!s && s.id === id && !(s.error & 0x7f));
  }

  /** Writes and reads back, like the firmware's writeAndVerify. */
  async writeVerify(id: number, reg: Reg, value: number) {
    return (await this.write(id, reg, value)) && (await this.read(id, reg)) === value;
  }

  /** One Sync Read for several motors. Missing answers come back as null. */
  async syncRead(ids: number[], reg: Reg): Promise<({ value: number; error: number } | null)[]> {
    const [addr, size] = REG[reg];
    const got = await this.transact(BROADCAST_ID, INST.SYNC_READ, [...le(addr, 2), ...le(size, 2), ...ids], ids.length);
    return ids.map((id) => {
      const s = got.find((g) => g.id === id);
      return s && s.params.length === size ? { value: fromLe(s.params, 0, size, SIGNED.has(reg)), error: s.error } : null;
    });
  }

  /** One Sync Write packet updates every motor at once (no reply). */
  async syncWrite(reg: Reg, values: { id: number; value: number }[]) {
    const [addr, size] = REG[reg];
    const params = [...le(addr, 2), ...le(size, 2)];
    for (const v of values) params.push(v.id, ...le(v.value, size));
    await this.transact(BROADCAST_ID, INST.SYNC_WRITE, params, 0);
  }
}
