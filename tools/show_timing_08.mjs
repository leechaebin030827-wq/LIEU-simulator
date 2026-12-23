// Show timing of 08 Final Exhibition: how long each floor projection stays, its fades, when the
// detour map starts, and the start button's press against its click sound. Idempotent (sets
// absolute values), so it can be re-run on the current file.
//
//   Projection: every graphic fades in and out over 0.8-1 s (smoothstep) and stays until the next
//     beat of the show needs the floor, instead of 3 s with a 0.4 s cut:
//       welcome  0.7 - 6.5    (until the head is back at the front, before the seat check at 6.83)
//       weather  29.1 - 34.4  (look up, back, the little nod; before the caution sound at 35.15)
//       detour   43.9 - 59.6  (from the moment it turns away from the monitor and heads back,
//                              "go straight" held into the resumed drive)
//       night    63.0 - 82.24 (in on the drop at 63.777, glitter through the bow to the end)
//   Start button: sfx_start_button.mp3 decoded (48 kHz) is silent to 0.048 s, hits at 0.065 s and
//     peaks at 0.085 s, then decays for 0.8 s. The sound stays at 13.75 s (the ring's ready pulse);
//     the glass bottoms out on the hit (13.815) and springs back with its ring on the peak (13.835).
// Usage: node tools/show_timing_08.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const FILES = ['examples/08_exhibition_final.lieu.json', 'public/examples/08_exhibition_final.lieu.json'];
const CLIPS = {
  proj_welcome: [0.7, 6.5],
  proj_weather: [29.1, 34.4],
  proj_detour_1: [43.9, 48.8],
  proj_detour_2: [48.8, 53.6],
  proj_detour_3: [53.6, 59.6],
};
// [t, opacity]; the last key of each graphic holds 0 until the next one
const OPACITY = [
  ['0', 0, 0], ['1', 0.7, 0], ['2', 1.6, 0.78], ['3', 5.6, 0.78], ['4', 6.5, 0, 'hold'],
  ['weather_0', 29.1, 0], ['weather_1', 29.9, 0.85], ['weather_2', 33.6, 0.85], ['weather_3', 34.4, 0, 'hold'],
  ['7', 43.9, 0], ['8', 44.7, 0.85], ['9', 58.6, 0.85], ['10', 59.6, 0, 'hold'],
  ['11', 63.0, 0], ['12', 63.777, 0.85], ['13', 81.24, 0.85], ['14', 82.24, 0, 'hold'],
];
const SOUND_AT = 13.75, HIT = 0.065, PEAK = 0.085;
const BUTTON = { pressDown: 13.7, hold: +(SOUND_AT + HIT).toFixed(3), release: +(SOUND_AT + PEAK).toFixed(3) };

for (const file of FILES) {
  const seq = JSON.parse(readFileSync(file, 'utf8'));
  const P = seq.tracks.projector;
  for (const [id, [from, to]] of Object.entries(CLIPS)) Object.assign(P.clips.find((c) => c.id === id), { fromSec: from, toSec: to });
  P.properties.opacity.keys = OPACITY.map(([id, t, v, ip]) => ({ id: `proj_op_${id}`, tSec: t, value: v, interpolationToNext: ip ?? 'smoothstep' }));
  // the detour's deep chime and cue marker move with its first map
  seq.tracks.audio.find((c) => c.id === 'detour_chime').fromSec = CLIPS.proj_detour_1[0];
  seq.tracks.audio.find((c) => c.id === 'detour_chime').toSec = +(CLIPS.proj_detour_1[0] + 2.2).toFixed(3);
  seq.tracks.events.find((e) => e.id === 'mark_detour_route').tSec = CLIPS.proj_detour_1[0];
  // the click stays where it was; the press is drawn around its waveform
  Object.assign(seq.tracks.audio.find((c) => c.id === 'start_button_press'), { fromSec: SOUND_AT });
  Object.assign(seq.tracks.events.find((e) => e.id === 'screen_start_button').payload, BUTTON);
  if (!seq.notes.includes('[SHOW_TIMING_V2]')) seq.notes += ' [SHOW_TIMING_V2] 프로젝션 그래픽 페이드 0.8~1초·유지 연장, 우회 지도는 모니터에서 돌아서는 43.9초부터, 출발 버튼은 클릭음 파형(0.065초 타격·0.085초 피크)에 맞춰 눌림.';
  writeFileSync(file, JSON.stringify(seq, null, 2) + '\n');
}
console.log('projection', CLIPS, 'button', BUTTON);
