/**
 * Booth dashboard link (Robot World 2026 booth). Reports LIEU's state to the booth control PC
 * and takes its commands, the same way the Raspberry Pi robots do:
 *   booth/robot5/status  (1 s, retained)  state, scene being played, the four motors from TEL
 *   booth/robot5/online  "1" / "0" (last will)
 *   booth/robot5/event   log lines for the dashboard
 *   booth/robot5/cmd, booth/all/cmd
 *     {"cmd":"stop"}                    pause + torque OFF (emergency stop from the dashboard/tablet)
 *     {"cmd":"scene","name":"<id>"}     load that scenario if needed, arm the timeline, play from 0 s
 *     {"cmd":"scene","name":"home"}     same as stop (LIEU has no separate home pose)
 *
 * The control PC (RobotBooth.exe) serves the MQTT client at http://<booth>:8000/mqtt.min.js and the
 * broker over WebSocket on port 9001, so this needs no npm package. Booth address: ?booth=<ip> in the
 * URL (remembered in this browser), default 192.168.1.232. The link only talks to the existing
 * hardware module; the USB connections themselves still need a click on "U2D2 연결" and "UNO R4 연결".
 */
import { useStore } from '../store';
import { validateSequence } from '../engine/project';
import { SCENARIOS, PRESET_IDS } from '../scenarios';
import { armHardwarePlayback, getHwStatus, lightsOffHardware, offHardware } from './hardware';
import { playWithFinalMonitor } from './finalMonitor';
import { unlockAudio } from './audio';

const ROBOT_ID = 'robot5';
const ROBOT_NAME = 'LIEU';
const VERSION = 'lieu-link-1';
/** Scenarios offered as buttons on the dashboard / tablet (2026-11-02). */
const REMOTE_SCENES = ['08_exhibition_final', '07_bonus_aegyo'];
const DEFAULT_BOOTH = '192.168.1.232';
const ARM_WAIT_MS = 3000;
const BOARD_SILENT_MS = 2000;

type MqttClient = {
  connected: boolean;
  on(event: string, cb: (...args: never[]) => void): void;
  publish(topic: string, payload: string, opts?: { qos?: 0 | 1; retain?: boolean }): void;
  subscribe(topics: string[], opts?: { qos?: 0 | 1 }): void;
};
type MqttLib = { connect(url: string, opts: Record<string, unknown>): MqttClient };

let client: MqttClient | null = null;
let started = false, busy = false;
const startedAt = Date.now();

function boothHost() {
  const fromUrl = new URLSearchParams(location.search).get('booth');
  try {
    if (fromUrl) localStorage.setItem('lieu.booth', fromUrl);
    return fromUrl || localStorage.getItem('lieu.booth') || DEFAULT_BOOTH;
  } catch { return fromUrl || DEFAULT_BOOTH; }
}

function loadMqtt(host: string): Promise<MqttLib> {
  const w = window as Window & { mqtt?: MqttLib };
  if (w.mqtt) return Promise.resolve(w.mqtt);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `http://${host}:8000/mqtt.min.js`;
    s.onload = () => (w.mqtt ? resolve(w.mqtt) : reject(new Error('mqtt.min.js 없음')));
    s.onerror = () => { s.remove(); reject(new Error(`제어 PC(${host}) 에 닿지 않음`)); };
    document.head.appendChild(s);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function event(msg: string, level: 'info' | 'warn' | 'error' = 'info') {
  console.log(`[booth] ${msg}`);
  client?.publish(`booth/${ROBOT_ID}/event`, JSON.stringify({ ts: Date.now() / 1000, level, msg }));
}

function status() {
  const s = useStore.getState(), hw = getHwStatus(), tel = hw.telemetry;
  const silent = hw.connected && (!tel || performance.now() - tel.at > BOARD_SILENT_MS);
  const alert = !!tel && tel.alert.some(Boolean);
  const state = silent || alert ? 'error' : s.playing ? 'running' : hw.connected ? 'ready' : 'stopped';
  return {
    id: ROBOT_ID, name: ROBOT_NAME, version: VERSION, ts: Date.now() / 1000,
    uptime: Math.round((Date.now() - startedAt) / 1000),
    state, scene: s.playing ? s.seq.id : null, t: Math.round(s.tSec * 10) / 10,
    scenes: REMOTE_SCENES, auto: false, auto_in: null,
    ip: location.host, rssi: null, mock: false,
    hw: { connected: hw.connected, armed: hw.playbackArmed, message: hw.message },
    motors: tel ? tel.present.map((p, i) => ({
      id: i + 1, ok: p != null, pos: p, goal: tel.goal[i] ?? null,
      err: tel.alert[i] ? 1 : 0, torque: tel.torque[i], temp: null, volt: null,
    })) : [],
  };
}

function publishStatus() {
  if (client?.connected) client.publish(`booth/${ROBOT_ID}/status`, JSON.stringify(status()), { qos: 0, retain: true });
}

/** Pause and release every motor. Used for stop, all-stop and "home". */
async function stopAll(reason: string) {
  const s = useStore.getState();
  if (s.playing) s.pause();
  await offHardware();
  await lightsOffHardware();
  event(`정지 (${reason}) — 재생 멈춤, 토크 OFF`, 'warn');
  publishStatus();
}

async function loadPreset(id: string) {
  const r = await fetch(`${import.meta.env.BASE_URL}examples/${id}.lieu.json`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`시나리오 로드 실패 (${r.status}): ${id}`);
  const seq = validateSequence(await r.json());
  const s = useStore.getState();
  for (const c of seq.tracks.projector.clips) s.registerBuiltin(c.assetId);
  for (const c of seq.tracks.audio) s.registerBuiltin(c.assetId);
  s.loadSequence(seq);
}

async function startScene(id: string) {
  if (busy) { event(`'${id}' 무시 — 앞 명령 처리 중`, 'warn'); return; }
  if (!PRESET_IDS.includes(id)) { event(`알 수 없는 시나리오: ${id}`, 'warn'); return; }
  busy = true;
  try {
    const s0 = useStore.getState();
    if (s0.playing) {                       // restart: let go cleanly before arming again
      s0.pause();
      await offHardware();
      await sleep(300);
    }
    if (useStore.getState().seq.id !== id) {
      if (useStore.getState().past.length) { event(`'${id}' 안 불러옴 — 앱에 저장 안 한 편집이 있음`, 'warn'); return; }
      await loadPreset(id);
    }
    useStore.getState().stop();             // 0 s
    let hw = getHwStatus();
    if (hw.connected && !hw.playbackArmed) {
      await armHardwarePlayback();
      const until = Date.now() + ARM_WAIT_MS;
      while (!getHwStatus().playbackArmed && Date.now() < until) await sleep(50);
      hw = getHwStatus();
      if (!hw.playbackArmed) { event(`'${id}' 시작 못 함 — 타임라인 준비 실패: ${hw.message}`, 'error'); return; }
    }
    if (!hw.motors) event('U2D2 연결 안 됨 — 로봇 없이 영상·소리만 재생', 'warn');
    unlockAudio();
    await playWithFinalMonitor();
    event(`'${SCENARIOS.find((x) => x.id === id)?.label ?? id}' 시작 (원격)`);
  } catch (error) {
    event(`'${id}' 시작 실패: ${String(error)}`, 'error');
  } finally {
    busy = false;
    publishStatus();
  }
}

function onCommand(text: string) {
  let cmd: { cmd?: string; name?: string };
  try { cmd = JSON.parse(text); } catch { cmd = { cmd: 'scene', name: text.trim() }; }
  if (cmd.cmd === 'stop') void stopAll('대시보드');
  else if (cmd.cmd === 'scene' && cmd.name === 'home') void stopAll('처음 자세 = 정지');
  else if (cmd.cmd === 'scene' && cmd.name) void startScene(cmd.name);
  else if (cmd.cmd === 'ping') event('pong');
  else if (cmd.cmd && PRESET_IDS.includes(cmd.cmd)) void startScene(cmd.cmd);
}

/** Call once at app start. Keeps retrying until the control PC answers. */
export function startBoothLink() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const host = boothHost();
  const connect = () => loadMqtt(host).then((mqtt) => {
    client = mqtt.connect(`ws://${host}:9001`, {
      clientId: `robot-${ROBOT_ID}-${Math.random().toString(16).slice(2, 8)}`,
      reconnectPeriod: 2000, connectTimeout: 4000, clean: true,
      will: { topic: `booth/${ROBOT_ID}/online`, payload: '0', qos: 1, retain: true },
    });
    client.on('connect', () => {
      client!.publish(`booth/${ROBOT_ID}/online`, '1', { qos: 1, retain: true });
      client!.subscribe([`booth/${ROBOT_ID}/cmd`, 'booth/all/cmd'], { qos: 1 });
      event(`제어 PC 연결됨 (${host})`);
      publishStatus();
    });
    client.on('message', ((_topic: string, payload: Uint8Array) => onCommand(new TextDecoder().decode(payload))) as never);
    setInterval(publishStatus, 1000);
    window.addEventListener('pagehide', () => client?.publish(`booth/${ROBOT_ID}/online`, '0', { qos: 0, retain: true }));
  }).catch((error) => {
    console.warn(`[booth] ${String(error)} — 5초 뒤 다시`);
    setTimeout(connect, 5000);
  });
  void connect();
}
