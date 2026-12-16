// Night dance of 08 Final Exhibition (63-82.24 s, bgm_night_dance at ~132 BPM: half-beat 0.4545 s).
// Rewrites Body/Yaw (and Tilt from the spin on) in that window, leaves everything else alone,
// then checks every axis' peak speed against the real motor caps (U2D2 controller streaming caps).
//
// Staging (character-animation basics: anticipation, overlapping action, follow-through):
//   A 63.0-67.4  groove: small sway on the beat; the head leads the body by ~0.15 s.
//   B 67.4-71.1  bigger sway; the head counters the body so the face keeps finding the audience.
//   C 71.1-74.2  hearts: the body settles, the head bobs side to side on the beat.
//   D 73.7-82.2  the turn, as an illusion. Body +-180 and head +-90 let the face (Body+Yaw) span
//                only -270..+270, so a same-direction turn from front back to front (0 -> 360)
//                cannot exist, and a visible wind-up/return reads as "right, back, left, back".
//                The rule of this staging: while the eyes are lit, the face only ever turns right.
//                A small dip left (anticipation), a lit turn right past the side (+120), then the
//                eyes go dark (75.37 s) while the floor projection bursts, the robot swings back
//                unseen as fast as the motors safely allow (-> -120), and it comes round from the
//                left already turning right as the eyes flash back on with the lead synth
//                (78.32 s, beat 32). It eases into the front, then the bow and wink on beat 36.
//                The ring carries the turn instead of going dark: one comet locked to the room
//                (fx_night_turn_comet, worldLock) runs exactly one lap the way the turn goes. It
//                leaves with the face, keeps its speed round the back while the head rewinds
//                (the ring's LEDs slide backwards under it, the light does not), comes out on the
//                left just ahead of the face and arrives at the front with it. Nothing else on the
//                ring moves with the head while the eyes are dark (the turn's twinkles stop there),
//                and the lead-synth waves that come in with the eyes both flow the way the turn went
//                (pink used to run against it), pink and aqua bands alternating.
//                The eye/audio cues were already in the scenario; motion and the turn's ring are
//                written here.
// Also: the opening seat check (6.8-12.2 s) looks left/right a touch less (face +-42 -> +-36).
// Usage: node tools/choreo_night_dance.mjs        (writes examples/ and public/examples/)
//        node tools/choreo_night_dance.mjs --check <file.lieu.json>   (only measures that file)
import { readFileSync, writeFileSync } from 'node:fs';

const checkOnly = process.argv[2] === '--check' ? process.argv[3] : null;
const FILES = checkOnly ? [] : ['examples/08_exhibition_final.lieu.json', 'public/examples/08_exhibition_final.lieu.json'];
const FROM = 63.0, TO = 82.24;
const HB = 60 / 132;          // half-beat (keys round to ms, matching the eye/LED cues)
const B0 = 63.777;            // first beat used by the eyes/LED cues

// [t, value] lists; every key eases (smoothstep/Hermite) to the next.
const body = [
  [63.0, 0], [B0, 0],
  // A: +-12 on two-beat swings
  [B0 + 2 * HB, -12], [B0 + 4 * HB, 12], [B0 + 6 * HB, -12], [B0 + 8 * HB, 0],
  // B: +-25, slower
  [B0 + 10 * HB, 25], [B0 + 14 * HB, -25], [B0 + 16 * HB, 0],
  // C: settle with a slight lag behind the head bob
  [B0 + 18.3 * HB, 6], [B0 + 20.3 * HB, -6],
  // D: the last bob flows into the anticipation (left), lit turn right past the side, dark swing
  // back, lit again coming round from the left, easing into the front, bow
  // (body under 100 deg/s even in the fast dark swing: PREVIEW_LIMITS / motionWarnings)
  [73.95, -10], [75.6, 75], [77.9, -75], [79.5, 0], [TO, 0],
];
const yaw = [
  [63.0, 0], [B0 - 0.15, 0],
  // A: head leads the body by 0.15 s, a little more than the body
  [B0 + 2 * HB - 0.15, -14], [B0 + 4 * HB - 0.15, 14], [B0 + 6 * HB - 0.15, -14], [B0 + 8 * HB - 0.15, 0],
  // B: head counters the body (face stays on the audience), leading slightly
  [B0 + 10 * HB - 0.15, -12], [B0 + 14 * HB - 0.15, 12], [B0 + 16 * HB - 0.15, 0],
  // C: side-to-side head bob on the beat
  [B0 + 18 * HB, 12], [B0 + 20 * HB, -12],
  // D: the head shares the turn (face = body + yaw)
  // (the project keeps the head under ~60 deg/s: tests/engine.test.ts peakYawSpeed)
  [73.95, -8], [75.6, 45], [77.9, -45], [79.5, 0], [TO, 0],
];
// Tilt: keep the existing on-beat bounce up to the turn; from the turn on. The head holds exactly
// still through the turn: a slow tilt drift (under ~2 deg/s) stick-slips on the real motor
// (src/__tests__/hardwareMotion.test.ts), so tilt either holds or moves decisively.
const tiltFrom = 73.5;
const tilt = [
  [73.9, -5], [79.7, -5], [80.141, -12], [80.504, -15], [81.322, 0], [TO, 0],
];
// The eyes are dark 75.37-78.19 in the scenario while the robot swings back.
const EYES_OFF = 75.368, EYES_ON = 78.322;
// The turn's comet, in room degrees (same sign as the heading; LED units = -deg / 15): from the
// face at the start (filled in below), ~70 deg/s round the back while the eyes are dark, 25 deg
// ahead of the face when they come back on, at the front with the face at 79.5 s, then settling.
const COMET_FROM = 74.232, COMET_TO = 79.822;
const comet = [[COMET_FROM, null], [EYES_OFF, 80], [EYES_ON, 285], [79.5, 360], [COMET_TO, 364]];
// Seat check: face +-42 -> +-36 (body 22 -> 19, head 20 -> 17), same timing.
const SEAT = { body: { 7.75: -19, 8.95: -19, 10.6: 19, 11.2: 19 }, yawY: { 7.75: -17, 8.95: -17, 10.6: 17, 11.2: 17 } };

// ---------------------------------------------------------------- apply
const track = (prefix, list) => list.map(([t, v], i) => ({ id: `${prefix}_night_${i}`, tSec: Number(t.toFixed(3)), value: v, interpolationToNext: 'smoothstep' }));
function splice(keys, from, to, fresh) {
  return [...keys.filter((k) => k.tSec < from - 1e-6 || k.tSec > to + 1e-6), ...fresh].sort((a, b) => a.tSec - b.tSec);
}

let seq = checkOnly ? JSON.parse(readFileSync(checkOnly, 'utf8')) : null;
for (const file of FILES) {
  seq = JSON.parse(readFileSync(file, 'utf8'));
  const m = seq.tracks.motion;
  m.bodyYaw.keys = splice(m.bodyYaw.keys, FROM, TO, track('body', body));
  m.yawY.keys = splice(m.yawY.keys, FROM, TO, track('yaw', yaw));
  m.tiltZ.keys = splice(m.tiltZ.keys, tiltFrom, TO, track('tilt', tilt));
  for (const k of m.bodyYaw.keys) if (SEAT.body[k.tSec] !== undefined) k.value = SEAT.body[k.tSec];
  for (const k of m.yawY.keys) if (SEAT.yawY[k.tSec] !== undefined) k.value = SEAT.yawY[k.tSec];
  // the ring stays lit through the turn (V3 blacked it out with the eyes)
  const ring = seq.tracks.ring24.brightness;
  ring.keys = ring.keys.filter((k) => !k.id.startsWith('ringb_night_'));
  const fx = seq.tracks.ring24.effects;
  const face0 = evalNumeric(m.bodyYaw.keys, COMET_FROM) + evalNumeric(m.yawY.keys, COMET_FROM);
  const turnComet = fx.find((e) => e.id === 'fx_night_turn_comet');
  Object.assign(turnComet.params, { count: 1, tail: 10 });
  turnComet.parameterTracks.pos.keys = comet.map(([t, deg], i) => ({ id: `night_comet_pos_${i}`, tSec: t, value: Number((-(deg ?? face0) / 15).toFixed(4)), interpolationToNext: 'smoothstep' }));
  fx.find((e) => e.id === 'fx_night_turn_twinkle').toSec = EYES_OFF;
  // (wave direction -1 runs toward lower LED indices = the way the heading grows, like the comet)
  Object.assign(fx.find((e) => e.id === 'fx_night_lead_pink').params, { direction: -1, phase: Number(Math.PI.toFixed(4)) });
  seq.notes = seq.notes.replace(/ \[NIGHT_DANCE_V[23]\][^[]*/g, '');
  if (!seq.notes.includes('[NIGHT_DANCE_V4]')) seq.notes += ' [NIGHT_DANCE_V4] 밤 댄스 회전 착시: 눈이 켜져 있는 동안 얼굴은 오른쪽으로만 돈다. 옆을 지나면 눈 소등 + 바닥 반짝 버스트, 안 보이는 사이 최대한 빨리 되감고, 왼쪽에서 이미 오른쪽으로 돌며 리드 신스와 함께 점등. 링은 꺼지지 않고 방 기준으로 고정된 혜성 하나가 회전 방향으로 정확히 한 바퀴(얼굴과 함께 출발 → 등 뒤로 같은 속도 → 얼굴 바로 앞에서 왼쪽으로 나와 정면에서 같이 도착). 착석 확인 좌우 각도 ±42→±36.';
  writeFileSync(file, JSON.stringify(seq, null, 2) + '\n');
}

// ---------------------------------------------------------------- check against the motors
// Same interpolation as src/engine/interp.ts evalNumeric (bounded cubic Hermite for smoothstep).
function evalNumeric(keys, t) {
  if (t <= keys[0].tSec) return keys[0].value;
  if (t >= keys.at(-1).tSec) return keys.at(-1).value;
  let i = keys.findIndex((k, j) => keys[j + 1] && keys[j + 1].tSec > t);
  const a = keys[i], b = keys[i + 1], h = b.tSec - a.tSec, u = (t - a.tSec) / h;
  if ((a.interpolationToNext ?? 'linear') !== 'smoothstep') return a.value + (b.value - a.value) * (a.interpolationToNext === 'hold' ? 0 : u);
  const sec = (p, q) => (keys[q].value - keys[p].value) / (keys[q].tSec - keys[p].tSec);
  const slope = (j) => {
    if (j <= 0 || j >= keys.length - 1) return 0;
    if ((keys[j - 1].interpolationToNext ?? 'linear') !== 'smoothstep' || (keys[j].interpolationToNext ?? 'linear') !== 'smoothstep') return 0;
    const dl = sec(j - 1, j), dr = sec(j, j + 1);
    if (dl === 0 || dr === 0 || Math.sign(dl) !== Math.sign(dr)) return 0;
    const hl = keys[j].tSec - keys[j - 1].tSec, hr = keys[j + 1].tSec - keys[j].tSec;
    const mm = (dl * hr + dr * hl) / (hl + hr);
    return Math.sign(mm) * Math.min(Math.abs(mm), 3 * Math.min(Math.abs(dl), Math.abs(dr)));
  };
  const m0 = slope(i), m1 = slope(i + 1), u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * a.value + (u3 - 2 * u2 + u) * h * m0 + (-2 * u3 + 3 * u2) * b.value + (u3 - u2) * h * m1;
}
// Degrees -> motor raw slope (SAFE_RAW in src/runtime/hardwareMap.ts; the steeper side of each
// axis) and streaming caps (raw/s).
const AXES = {
  bodyYaw: { rawPerDeg: (-1697 + 8954) / 180, cap: 310 * 0.229 * 4096 / 60, accel: 3662 },
  yawY: { rawPerDeg: (8174 - 1323) / 90, cap: 360 * 0.229 * 4096 / 60, accel: 4883 },
  tiltZ: { rawPerDeg: (2231 - 1812) / 30, cap: 70 * 0.229 * 4096 / 60, accel: 2441 },
};
const m = seq.tracks.motion, dt = 0.002;
console.log('axis      peak deg/s  peak raw/s  cap raw/s   use   peak accel raw/s2 (commissioned)');
for (const [ch, ax] of Object.entries(AXES)) {
  let vMax = 0, aMax = 0, prevV = null;
  for (let t = FROM; t <= TO; t += dt) {
    const v = (evalNumeric(m[ch].keys, t + dt) - evalNumeric(m[ch].keys, t)) / dt;
    vMax = Math.max(vMax, Math.abs(v));
    if (prevV !== null) aMax = Math.max(aMax, Math.abs(v - prevV) / dt);
    prevV = v;
  }
  const raw = vMax * ax.rawPerDeg;
  console.log(`${ch.padEnd(9)} ${vMax.toFixed(1).padStart(10)} ${raw.toFixed(0).padStart(11)} ${ax.cap.toFixed(0).padStart(10)} ${(100 * raw / ax.cap).toFixed(0).padStart(4)}%  ${(aMax * ax.rawPerDeg).toFixed(0).padStart(8)} (${ax.accel})`);
}
const face = (t) => evalNumeric(m.bodyYaw.keys, t) + evalNumeric(m.yawY.keys, t);
const eyesLit = (t) => evalNumeric(seq.tracks.eyes.intensity.keys, t) > 0.05;
const ringLit = (t) => evalNumeric(seq.tracks.ring24.brightness.keys, t) > 0.3;
console.log(`face at eyes off ${face(EYES_OFF).toFixed(0)} deg, swing ${face(75.6).toFixed(0)} -> ${face(77.9).toFixed(0)} deg unseen, at eyes on ${face(EYES_ON).toFixed(0)} deg`);
let litRight = true, eyesDark = true, ringOn = true;
for (let t = 73.95; t < 79.5; t += 0.01) {
  if ((eyesLit(t) || eyesLit(t + 0.01)) && face(t + 0.01) < face(t) - 1e-6) litRight = false;
  if (t > 75.6 && t < 77.9 && eyesLit(t)) eyesDark = false;
  if (!ringLit(t)) ringOn = false;
}
console.log(`while the eyes are lit the face only turns right: ${litRight}; eyes dark through the swing back: ${eyesDark}; ring lit all through the turn: ${ringOn}`);
// the comet in the room vs the face (wrapped onto the same lap)
const cometKeys = seq.tracks.ring24.effects.find((e) => e.id === 'fx_night_turn_comet').parameterTracks.pos.keys;
const cometDeg = (t) => -15 * evalNumeric(cometKeys, t);
let oneWay = true, vMin = Infinity, vMax = 0;
for (let t = COMET_FROM; t < COMET_TO - 0.01; t += 0.01) {
  const v = (cometDeg(t + 0.01) - cometDeg(t)) / 0.01;
  if (v <= 0) oneWay = false;
  if (t > 75 && t < 79) { vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
}
const lap = (t) => { const d = cometDeg(t) - face(t); return ((d % 360) + 540) % 360 - 180; };
console.log(`comet laps ${(cometDeg(79.5) - cometDeg(COMET_FROM)).toFixed(0)} deg one way: ${oneWay}; ${vMin.toFixed(0)}-${vMax.toFixed(0)} deg/s from 75 to 79 s`);
console.log(`comet minus face: start ${lap(COMET_FROM).toFixed(0)}, eyes off ${lap(EYES_OFF).toFixed(0)}, eyes on ${lap(EYES_ON).toFixed(0)}, front ${lap(79.5).toFixed(0)} deg`);
