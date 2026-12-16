// Re-authors scenes of 08 Final Exhibition for the real robot. Applied on top
// of examples/_backup_08_exhibition_final_before_motion_v42.lieu.json; every
// key outside the edited windows (and the video, audio and events) is kept.
//
//   node tools/retime_final_08.mjs
//
// 1. Seat check (6.83-14 s, plays at 0.8x): left guest, eye contact, smile and
//    a blink while holding; sweep to the right guest, same beat; back to the
//    front by 12.17 s so the robot is already watching when the start button
//    appears, presses at 13.75 s and releases at 14.15 s.
// 2. Joy spin (14.2-22.8 s, from the button release): one full turn, read through the face. Heading
//    (body + yaw) can turn at most 270 deg one way, so a real 360 back to the
//    front is impossible. The face (eyes) is what people track: it turns away
//    to the right and fades as it passes the side (~90 deg, still moving);
//    with the face gone it swings back to the far left side (-120 deg), then
//    re-enters from the left still turning right and stops at the front. Exit
//    right + re-enter left = one turn. The tilt waddles the whole time, also
//    during the swing, so nothing levels off; ring spots show only while the
//    face is visible.
// 3. Cruise beat (28.3-34.2 s): the greeting nod comes straight up into a
//    look up-left, today's weather appears on the projector, then back to the
//    front with a small happy smile.
// 4. Construction rail moves toward the monitor (-0.04 m, end of travel).
// 5. Every nod/bow low point goes to -15 deg (the wobble excluded).
// 6. Pace rule for tilt and rail: never crawl.
import { readFileSync, writeFileSync } from 'node:fs';

const SOURCE = 'examples/_backup_08_exhibition_final_before_motion_v42.lieu.json';
const FILES = ['examples/08_exhibition_final.lieu.json', 'public/examples/08_exhibition_final.lieu.json'];
// Bump together with the check in src/App.tsx whenever this script changes the scenario: an editor
// whose autosave carries an older marker reloads the preset, otherwise it keeps restoring the old copy.
const MARKER = '[MOTION_V80]';
const PREFIX = { railX: 'rail', bodyYaw: 'body', yawY: 'yaw', tiltZ: 'tilt' };

// Night aegyo is danced to "Love is Gonna Save Us" (bgm_night_dance.mp3, 132 BPM house). The song
// fades in over 2 s and the fade ends with song time 51.0 s at the night switch (63 s); the bass
// drops out from ~50 s and the drop's first big kick hits at 51.777 s (measured on the kick drum,
// 132 BPM grid), so the drop - and beat 0 of the dance - lands at NIGHT_BEAT_FROM = 63.777 s. Every night time below is a beat number b
// (NB(b) seconds), so moves, winks, hearts, lights and projections land on the kicks. The whole
// dance runs inside the song's drop section. What the song does there (measured per beat): a kick
// on every beat, clap + hat on the odd beats (the backbeat, "2" and "4" of each bar), hats and a
// pumping bass synth on every off-beat; the claps get brighter from beat 16 and the lead synth comes
// in at beat 32 (16-beat phrases); before the drop the bass is silent from ~50 s. The dance:
//   beat -1      breath in    the head lifts a little in the silence before the drop
//   beats  0-8   drop groove  nods on the claps (deeper on the backbeat), looks left/right every 2 beats
//   beats  8-16  body roll    the body sways wide over each bar, the head a little against it; a wink
//   beats 16-23  heartbeat    centred, heart eyes beating on every beat, a heartbeat nod on the claps
//   beats 23-34  slow turn    one graceful full turn from a one-beat pickup, read through the face like
//                             the joy spin: the head lifts, turns right and fades past the side, swings
//                             back unseen (4.5 beats, the body under its 100 deg/s) and comes back in from
//                             the left exactly on beat 32 as the lead synth comes in, stopping at the front
//   beats 34-40  finale       a nod into a bow with a wink on the bar, up to the front with the eyes open
// The rail stays where it is (toward the monitor) the whole time.
const SONG_BEAT = 60 / 132;
const NIGHT_BEAT_FROM = 63.777;
const NB = (b) => +(NIGHT_BEAT_FROM + b * SONG_BEAT).toFixed(3);
const beatKeys = (keys) => keys.map(([b, ...rest]) => [NB(b), ...rest]);
// Slow turn: heading (body + yaw) per beat, body two thirds and yaw one third as in the joy spin.
// Face out at beat 25.5 (heading 90, still turning), hidden swing 26.5 -> 31, face back at 32.
const NIGHT_TURN = [[23, 0], [25.5, 90], [26.5, 100], [31, -100], [32, -90], [34.5, 0]];

// [channel, fromSec, toSec, keys]: keys strictly inside (from, to) are replaced.
// Keys whose id ends in _wob are wobble, not nods.
const MOTION = [
  ['yawY', 6.833333, 14, [[7.75, -20], [8.95, -20], [9.8, 0], [10.6, 20], [11.2, 20], [12.17, 0]]],
  ['bodyYaw', 6.833333, 14, [[7.75, -22], [8.95, -22], [9.8, 0], [10.6, 22], [11.2, 22], [12.17, 0]]],
  ['tiltZ', 6.833333, 14, [[7.75, -15], [8.95, -15], [9.8, -5], [10.6, -15], [11.2, -15], [12.17, 3], [13.6, 3]]],
  // Starts on the button release. Heading 0 -> 90 (moving, face fades) -> 120 stop | hidden swing
  // -> -120 | -90 (moving, face back) -> 0. Body carries two thirds of the heading, yaw one third.
  ['yawY', 14.2, 23.5, [[15.6, 30], [16.15, 40], [18.65, -40], [19.2, -30], [20.7, 0]]],
  ['bodyYaw', 14.2, 23.5, [[15.6, 60], [16.15, 80], [18.65, -80], [19.2, -60], [20.7, 0]]],
  // Waddle: one rock every 0.84 s from the release to the settle, never levelling - also while
  // the face is away, so the hidden swing never shows as a "level off and re-seat". Peaks at
  // +/-12 deg (+/-15 read too big).
  ['tiltZ', 14.2, 23.5, [...[-10, 12, -12, 12, -12, 12, -12, 12, -8, 4].map((v, k) => [+(14.62 + 0.84 * k).toFixed(2), v]), [22.8, 0]]
    .map(([t, v]) => [t, v, 'wob'])],
  // Greeting nod comes up straight into a look up-left ("nice weather today").
  ['yawY', 23.5, 38.4, [[28.6, 0], [29.9, -35], [31.7, -35], [33.1, 0]]],
  ['bodyYaw', 24.95, 38.4, [[28.6, 0], [29.9, -10], [31.7, -10], [33.1, 0]]],
  ['tiltZ', 28.33, 38.4, [[29.9, 12], [31.7, 12], [33.1, 0], [33.6, 4], [34.2, 0]]],
  // Night aegyo (see NB / NIGHT_TURN above). Dance tilt keys are tagged so they stay bobs.
  // Drop groove looks left/right every 2 beats; in the body roll the body swings wide over each bar
  // with the head turned a little against it (heading +/-10); centred for the hearts; the turn; front.
  ['yawY', 63, 82.24, beatKeys([[0, 0], [2, -15], [4, 15], [6, -15], [8, 0],
    [10, -10], [14, 10], [16, 0],
    ...NIGHT_TURN.map(([b, h]) => [b, +(h / 3).toFixed(2)]), [38.6, 0]])],
  ['bodyYaw', 63, 82.24, beatKeys([[0, 0], [2, -10], [4, 10], [6, -10], [8, 0],
    [10, 20], [14, -20], [16, 0],
    ...NIGHT_TURN.map(([b, h]) => [b, +((2 * h) / 3).toFixed(2)]), [38.6, 0]])],
  // Nods: lighter on the kick-only beats, deeper on the claps; the phrase's last clap goes all the way.
  ['tiltZ', 63, 82.24, beatKeys([[-1, 3],                                      // breath in before the drop
    ...Array.from({ length: 15 }, (_, b) => [b, b % 2 ? -13 : -6]), [15, -15], // drop groove + body roll
    ...[16, 18, 20].flatMap((b) => [[b, -9], [b + 1, -15]]), [22, -9],         // heartbeat on the claps
    [24.5, -5], [32.5, -5],                                                     // head lifted through the turn
    [35, -13], [36, -15], [37.2, -15], [38.6, 0]]).map(([t, v]) => [t, v, 'wob'])], // nod on the clap, bow, up
  // Positive railX moves toward the monitor; -0.04 m is the calibrated end of travel.
  ['railX', 40.2, 47, [[43, -0.04], [43.9, -0.04]]],
  // Greeting bow: from the breath straight down into the bow (no stop at -3 deg on the way).
  ['tiltZ', 25.82, 27.37, []],
  // Back home (rail -0.12 m, yaw 90) only once the video is over (82.24 s), in one move each,
  // and home well before the loop starts again (92.24 s).
  ['railX', 72, 92.24, [[82.24, -0.04], [90, -0.12]]],
  ['yawY', 82.24, 92.24, [[90, 90]]],
];

// Eyes (both sides), replaced strictly inside the windows.
const SHAPES = {
  open: [[0, 16, 56, 56, 56, 56, 16, 0], [0, 8, 28, 28, 28, 28, 8, 0]],
  smile: [[0, 16, 56, 56, 56, 0, 0, 0], [0, 8, 28, 28, 28, 0, 0, 0]],
  half: [[0, 0, 16, 56, 56, 0, 0, 0], [0, 0, 8, 28, 28, 0, 0, 0]],
  closed: [[0, 0, 0, 56, 56, 0, 0, 0], [0, 0, 0, 28, 28, 0, 0, 0]],
  upLeft: [[32, 112, 112, 112, 112, 32, 0, 0], [16, 56, 56, 56, 56, 16, 0, 0]],
  // Mini hearts that fit the three-column eyes; alternating them makes the heart beat.
  heart: [[0, 40, 56, 56, 16, 0, 0, 0], [0, 20, 28, 28, 8, 0, 0, 0]],
  heartSmall: [[0, 0, 40, 56, 16, 0, 0, 0], [0, 0, 20, 28, 8, 0, 0, 0]],
  winkLeft: [[0, 0, 0, 0, 56, 0, 0, 0], [0, 8, 28, 28, 28, 0, 0, 0]],
};
const blink = (t, back) => [[t, 'half'], [+(t + 0.07).toFixed(3), 'closed'], [+(t + 0.19).toFixed(3), back]];
const EYES = [
  [6.84, 23.49, [
    [7.75, 'open'], [7.95, 'smile'], ...blink(8.4, 'smile'),     // left guest: contact, smile, blink
    [9, 'open'], [10.6, 'open'], [10.75, 'smile'], ...blink(10.9, 'smile'), // right guest, same beat
    [11.2, 'open'], [13.75, 'smile'],                              // watch the button, joy on press
  ]],
  [27.83, 38.39, [
    [29, 'upLeft'], ...blink(31, 'upLeft'), [32.6, 'open'], [33.2, 'smile'], [34.8, 'open'], ...blink(36.5, 'open'),
  ]],
  // Night aegyo: eyes wide in the silence, a smile on the drop, a wink on a bar, hearts beating on
  // every beat, smiling into the turn, wide open as the face comes back with the lead synth, a wink on
  // the bow, eyes open again as it settles at the front.
  [62.9, 82.2, [[63, 'open'], ...beatKeys([
    [0, 'smile'], [12, 'winkLeft'], [12.7, 'smile'],
    ...[16, 17, 18, 19, 20, 21, 22].map((b, i) => [b, i % 2 ? 'heartSmall' : 'heart']),
    [23, 'smile'], [32, 'open'], [33, 'smile'], [36, 'winkLeft'], [36.8, 'smile'], [38.6, 'open'],
  ])]],
];
// Eye intensity inside (from, to): the face fades as it passes the right side
// and comes back as it reaches the left side (joy spin, then the night turn).
const INTENSITY = [
  [13.76, 23.49, [[15.35, 0.9], [15.6, 0], [18.95, 0], [19.2, 0.9]]],
  [NB(23), NB(34.5), beatKeys([[25.2, 0.88], [25.5, 0], [31.7, 0], [32, 0.88]])],
];

// The one orange of the scenario (spin spots, construction, detour): a red-leaning orange. The
// LEDs' green is far brighter than their red, so green stays at about a seventh of red with no
// blue or white; more reads yellow.
const ORANGE = [255, 35, 0, 0];
// Ring layers on top of the existing scene colours (appended so scene lookups keep their order).
const fx = (id, type, fromSec, toSec, params) => ({ id, type, fromSec, toSec, seed: 1, priority: 1, blend: 'max', params });
// Joy spin light. The ring turns with the head, so a light fixed on it would be seen swinging back
// with the head during the hidden swing. These two comets are locked to the room instead
// (worldLock) and only ever flow the way the spin goes: with the head while the face is out,
// on around while the head swings back unseen, and with it again as the face comes back from the
// left, then they slow down and fade as the waddle settles. The flow (`SPIN_FLOW`, degrees the way
// the heading turns) leads the head a little so the light seems to pull the spin; it never stops
// or reverses (Hermite keys carry the speed through). Warm white heads with rose tails that melt
// into the purple underneath. The hidden swing moves the light ~13 LEDs/s against the ring, which
// the firmware's 10 Hz glide still blends smoothly because the tail is a long soft gradient.
const SPIN_FLOW = [[14.2, 0], [15.6, 120], [16.15, 170], [17.4, 270], [18.65, 370], [19.2, 415], [20.7, 520], [21.8, 575], [22.9, 590]];
const SPIN_COMET = {
  id: 'fx_spin_comet', type: 'comet', fromSec: 14.2, toSec: 23.2, seed: 1, priority: 1, blend: 'replace',
  params: { color: [255, 120, 50, 190], colorB: [255, 35, 90, 10], count: 2, tail: 8, lead: 1.5, tailCurve: 1.6, direction: -1, speedHz: 0, worldLock: true },
  // LED i sits at -15*i deg, so turning the heading way is towards lower indices.
  parameterTracks: { pos: { kind: 'numeric', keys: SPIN_FLOW.map(([tSec, deg], i) => ({ id: `comet_pos_${i}`, tSec, value: +(-deg / 15).toFixed(4), interpolationToNext: 'smoothstep' })) } },
};
const RING = [SPIN_COMET];
// Base colour: purple, started from the lavender the ring showed during the weather and pushed
// further towards purple (less green, less white, which wash it out on the real LEDs), in the
// two brightness tiers the blue had. The weather itself turns the ring a light sky blue (a scene
// of its own, cross-fading in and out).
const LAVENDER = { bright: [180, 90, 255, 16], dim: [140, 70, 200, 12] };
const BASE_TIER = {
  fx_welcome: 'bright', fx_loop_reset: 'bright', fx_depart: 'bright', fx_single_breath: 'bright', fx_greeting_hold: 'bright',
  fx_cruise_base: 'dim', fx_resume: 'dim', fx_night_return: 'dim',
};
// The sky blue ends with the smile after the look up-left, then the ring rests in the cruise
// purple for a moment before the construction lights come in.
const WEATHER_SKY = { from: 29.9, to: 32.8, color: [90, 185, 235, 30] };
const FULL_WHITE = [255, 255, 255, 255];
// Construction starts a little after the site comes into view in the video (~33.5 s, barriers +
// excavator ahead), as if Lieu notices it, after a short rest in purple once the weather is over.
// First an orange band (about three LEDs full, soft edges) runs two laps over full white, like
// loading; then the whole ring breathes
// slowly between orange and full white (the huge wavelength makes every LED the same, so the wave
// only moves in time), starting from white so the lap's end blends into it. The detour after it
// lights plain orange and cross-fades back to the base purple. The two laps end and the breathing
// starts right as the car stops (38.4 s).
const CONSTRUCTION_SEEN = 35.3;
const CONSTRUCTION_LOAD_SEC = 3.2;
const CONSTRUCTION_LOAD_LAPS = 2;
const CONSTRUCTION_BREATHE = +(CONSTRUCTION_SEEN + CONSTRUCTION_LOAD_SEC).toFixed(2);
const CONSTRUCTION_LOAD = {
  id: 'fx_construction_load', type: 'chase', fromSec: CONSTRUCTION_SEEN, toSec: CONSTRUCTION_BREATHE,
  params: { color: ORANGE, colorB: FULL_WHITE, speedHz: CONSTRUCTION_LOAD_LAPS / CONSTRUCTION_LOAD_SEC, core: 1, width: 3, direction: 1 },
};
const CONSTRUCTION_BEACON = { type: 'wave', fromSec: CONSTRUCTION_BREATHE,
  // Full white outshines orange: even a little white in the blend already reads as white, so a
  // balanced breath looks mostly white. sharpness + bias hold pure orange (white channel under
  // ~10%) for ~62% of each 2.9 s breath (~1.8 s), ease over ~0.33 s each way, and keep white for
  // only ~15% (~0.4 s).
  params: { color: ORANGE, colorB: FULL_WHITE, speedHz: 0.35, width: 1e6, direction: 1, phase: -Math.PI / 2, sharpness: 2.677, bias: 0.8926 } };
const DETOUR = { type: 'solid', params: { color: ORANGE } };
const SHORT_FADES = {
  fx_spin_comet: { fadeInSec: 0.5, fadeOutSec: 0.9 },
  // Night: hits start sharp (no fade in) on their beat; washes ease in and out.
  fx_night_drop_flash: { fadeInSec: 0, fadeOutSec: 0.45 }, fx_night_reveal_flash: { fadeInSec: 0, fadeOutSec: 0.4 },
  fx_night_kick: { fadeInSec: 0, fadeOutSec: 0.3 }, fx_night_clap: { fadeInSec: 0, fadeOutSec: 0.3 }, fx_night_kick_lead: { fadeInSec: 0, fadeOutSec: 0.3 },
  fx_night_hats: { fadeInSec: 0.3, fadeOutSec: 0.4 }, fx_night_roll: { fadeInSec: 0.6, fadeOutSec: 0.4 }, fx_night_heartbeat: { fadeInSec: 0.15, fadeOutSec: 0.3 },
  fx_night_turn_comet: { fadeInSec: 0.4, fadeOutSec: 0.8 }, fx_night_turn_twinkle: { fadeInSec: 0.5, fadeOutSec: 0.3 },
  fx_night_reveal_sparkle: { fadeInSec: 0, fadeOutSec: 0.6 }, fx_night_lead_pink: { fadeInSec: 0.3, fadeOutSec: 0.8 }, fx_night_lead_aqua: { fadeInSec: 0.3, fadeOutSec: 0.8 },
  fx_night_bow_glow: { fadeInSec: 0.4, fadeOutSec: 0.8 }, fx_night_twinkle: { fadeInSec: 0.5, fadeOutSec: 0.8 },
  // The loading lap snaps in (0.15 s) right on the caution hit, so the sound lands as the orange
  // starts going round rather than somewhere in a slow fade.
  fx_weather_sky: { fadeOutSec: 0.8 }, fx_cruise_base_mid: { fadeInSec: 0.8, fadeOutSec: 0.15 }, fx_construction_load: { fadeInSec: 0.15, fadeOutSec: 0.6 }, fx_construction: { fadeInSec: 0.6 },
};
// Night dance lighting (replaces every ring effect that starts in 63-79.5 s, including the old
// purple night return: the night look lasts until the video ends): a soft light-pink breath under
// everything, pink/lavender waves in the shy sway, a heartbeat pulse with the heart eyes, during
// the turn two pastel comets locked to the room flowing one way round (like the joy spin's light),
// and waves with twinkles in the finale. Breaths, waves and the heartbeat follow the song's beat (a
// breath or wave lap every 4 beats, a heartbeat every 2).
const NIGHT = { from: 63, to: 79.5 };
const BEATS_HZ = (beats) => +(1 / (beats * SONG_BEAT)).toFixed(4);
const night = (id, type, fromBeat, toBeat, params, priority = 1) => ({ ...fx(id, type, NB(fromBeat), NB(toBeat), params), priority });
// Comet flow during the turn, degrees the way the heading turns: leads the head while the face is
// out, keeps going while it swings back unseen, comes round with it again and eases to a stop.
// Night lighting, designed on the song like the dance (the robot's ring gets ~10 frames a second and
// glides between them, so every hit stays lit for 0.2 s or more to survive that):
//   all night     a deep violet base breathing once a bar, under everything
//   drop          a pink-white flash on the drop that decays over a beat
//   beats  0-16   a hot-pink pump on every kick, white-lilac bursts on the claps, four blue dots running
//                 a lap per bar with the hats; from beat 8 a pink/lilac swirl turning with the body roll
//   beats 16-23   red heartbeats on the claps (with the heart eyes), white bursts still on the claps
//   beats 23-35   the room-locked pastel comets of the turn over soft lilac twinkles
//   beat  32      the face comes back with the lead synth: a lilac flash and a burst of sparkles
//   beats 32-40   pink and aqua waves turning against each other for the lead, a softer pump on the kicks,
//                 then a warm rose glow for the bow and twinkles to the end
// Waves with a huge wavelength light the whole ring at once (kicks: every beat from beat 0; claps:
// the odd beats). Their swell is symmetric, so centred on the hit it would start brightening ~0.14 s
// early; each is delayed (lagSec) so the light comes up on the hit and holds just after it.
const NIGHT_TURN_FLOW = [[23, 0], [25.5, 110], [26.5, 150], [31, 290], [32, 330], [34.5, 420], [35.3, 440]];
const BEAT_HZ = (beats) => +(1 / (beats * SONG_BEAT)).toFixed(5);
const hitPhase = (centre, beats, lagSec) => +(centre + (2 * Math.PI * lagSec) / (beats * SONG_BEAT)).toFixed(4);
const onKicks = (color, extra = {}) => ({ color, speedHz: BEAT_HZ(1), width: 1e6, direction: 1, phase: hitPhase(Math.PI / 2, 1, 0.1), sharpness: 2, bias: -0.2, ...extra });
const onClaps = (color, extra = {}, lagSec = 0.17) => ({ color, speedHz: BEAT_HZ(2), width: 1e6, direction: 1, phase: hitPhase((3 * Math.PI) / 2, 2, lagSec), sharpness: 3, bias: -0.3, ...extra });
const NIGHT_RING = [
  { ...fx('fx_night_base', 'breathe', 63, 82.24, { color: [120, 30, 200, 10], speedHz: BEATS_HZ(4), floor: 0.4 }), priority: 0 },
  night('fx_night_drop_flash', 'solid', 0, 1.2, { color: [255, 170, 230, 220] }, 2),
  night('fx_night_kick', 'wave', 0, 16, onKicks([255, 30, 150, 30])),
  night('fx_night_clap', 'wave', 0, 23, onClaps([220, 190, 255, 170])),
  night('fx_night_hats', 'comet', 0, 16, { color: [140, 170, 255, 30], count: 4, tail: 3, lead: 0.6, speedHz: BEAT_HZ(4), direction: 1 }),
  night('fx_night_roll', 'wave', 8, 16, { color: [255, 80, 170, 20], colorB: [150, 120, 255, 20], speedHz: BEAT_HZ(4), width: 12, direction: -1 }),
  night('fx_night_heartbeat', 'wave', 16, 23, onClaps([255, 20, 80, 15], { sharpness: 2.5, bias: -0.1 }, 0.25)),
  {
    ...night('fx_night_turn_comet', 'comet', 23, 35.3, { color: [255, 200, 230, 140], colorB: [180, 140, 255, 20], count: 2, tail: 9, lead: 1.5, tailCurve: 1.6, direction: -1, speedHz: 0, worldLock: true }),
    blend: 'replace',
    parameterTracks: { pos: { kind: 'numeric', keys: NIGHT_TURN_FLOW.map(([b, deg], i) => ({ id: `night_comet_pos_${i}`, tSec: NB(b), value: +(-deg / 15).toFixed(4), interpolationToNext: 'smoothstep' })) } },
  },
  night('fx_night_turn_twinkle', 'sparkle', 23, 32, { color: [200, 180, 255, 60], rateHz: 1.2, density: 0.2 }),
  night('fx_night_reveal_flash', 'solid', 32, 33, { color: [230, 210, 255, 180] }, 2),
  night('fx_night_reveal_sparkle', 'sparkle', 32, 34, { color: [255, 240, 255, 200], rateHz: 3, density: 0.8 }),
  night('fx_night_lead_pink', 'wave', 32, 40, { color: [255, 90, 190, 40], speedHz: BEAT_HZ(4), width: 12, direction: 1 }),
  night('fx_night_lead_aqua', 'wave', 32, 40, { color: [60, 200, 255, 30], speedHz: BEAT_HZ(4), width: 12, direction: -1 }),
  night('fx_night_kick_lead', 'wave', 34, 36, onKicks([255, 100, 200, 50])),
  night('fx_night_bow_glow', 'solid', 36, 40, { color: [255, 120, 170, 70] }),
  night('fx_night_twinkle', 'sparkle', 36, 40, { color: [255, 220, 240, 120], rateHz: 1.6, density: 0.35 }),
];
// Projector: stars in the drop, hearts with the heart eyes, stars again from the turn to the video's end.
const NIGHT_PROJECTOR = [
  ['media/aegyo_stars_1.svg', 63, NB(16)], ['media/aegyo_hearts.svg', NB(16), NB(23)], ['media/aegyo_stars_3.svg', NB(23), 82.24],
];
// The sparkle sound comes with the face's return on the lead synth (its clip length is kept).
const NIGHT_SPARKLE_FROM = NB(32);

// UI click when the on-screen start button is pressed (screen_button pressDown 13.75 s).
// nativeRate keeps its pitch although 08 plays at 0.8x before drive start. The file already
// peaks at full scale, so it plays at gain 1.
const START_BUTTON_SOUND = {
  id: 'start_button_press', fromSec: 13.75, toSec: 14.6, assetId: 'media/sfx_start_button.mp3',
  mediaOffsetSec: 0, gain: 1, fadeInSec: 0, fadeOutSec: 0, loop: false, nativeRate: true,
};
// Deep chime as the detour route appears on the projector (proj_detour_1, 47 s). The file
// peaks at only ~0.3, so it plays at gain 3 (peak ~0.92).
const DETOUR_CHIME = {
  id: 'detour_chime', fromSec: 47, toSec: 49.2, assetId: 'media/sfx_detour_chime.mp3',
  mediaOffsetSec: 0, gain: 3, fadeInSec: 0, fadeOutSec: 0, loop: false, nativeRate: true,
};
// A soft UI tick on every blink: wherever either eye closes (two lit rows or fewer, coming
// from an open eye), across the whole scenario. The file's attack starts ~0.066 s in, so the
// clip starts slightly early to land on the closing frame.
// Only the blinks of the opening seat check (eye contact with each guest) get the tick.
// The confirm-blink file is short (0.21 s, its click ~0.044 s in, i.e. 0.035 s of scenario time at
// 0.8x) and quiet (peak ~0.15), so it plays at gain 4 (peak ~0.6).
const BLINK_SOUND = { assetId: 'media/sfx_eye_blink_confirm.mp3', lead: 0.035, length: 0.3, gain: 4, from: 6.833333, to: 14 };
// Caution as the orange starts going round (the loading lap starts at CONSTRUCTION_SEEN); its hit
// is 0.153 s into the file, so the clip starts that much early.
const CAUTION = {
  id: 'construction_caution', fromSec: +(CONSTRUCTION_SEEN - 0.153).toFixed(3), toSec: +(CONSTRUCTION_SEEN - 0.153 + 2.16).toFixed(3),
  assetId: 'media/sfx_caution.mp3', mediaOffsetSec: 0, gain: 1, fadeInSec: 0, fadeOutSec: 0, loop: false, nativeRate: true,
};
// Ambient bed under the whole scenario (23 s file, looped at native pitch through the 0.8x boarding),
// faded in/out at the loop point. At night it ducks to 35% while the night song fades in, and comes
// back up once the video is over. The night song fades in over 2 s from song time 49 s, so 51.0 s
// is reached exactly as the fade ends at the night switch (63 s); its drop (51.777 s) then lands on
// the dance's beat 0, and it fades out after the video ends. It is mastered very loud (about -7 dB
// in the drop, peaks above full scale), so it plays at gain 0.25 (about as loud as the earlier
// night song at 0.5). The supplied ambient (bgm_ambient_drive.mp3) is almost all 40-150 Hz road rumble
// (~-40 dB above 300 Hz), which laptop and small speakers can't play: it sounded silent. It plays
// from bgm_ambient_drive_audible.wav instead, rendered from it in the page (Web Audio): sub-30 Hz
// cut, the rumble softly saturated into its own 150-1500 Hz harmonics so the bass is heard on small
// speakers, a light 250/600 Hz lift, the original rumble kept, made as a seamless loop, peak 0.89
// (overall -16 dB). It sits under the night song (mastered loud, peak ~1) at gain 0.5.
const NIGHT_SONG_FADE_END = 63;     // night switch
const NIGHT_SONG_FADE_SEC = 2;
const NIGHT_SONG_AT_FADE_END = 51;  // song seconds heard as the fade-in completes
const AMBIENT = {
  id: 'bgm_ambient', fromSec: 0, toSec: 92.24, assetId: 'media/bgm_ambient_drive_audible.wav', mediaOffsetSec: 0, gain: 0.5,
  fadeInSec: 1.5, fadeOutSec: 1.5, loop: true, nativeRate: true,
  gainTrack: { kind: 'numeric', keys: [[NIGHT_SONG_FADE_END - NIGHT_SONG_FADE_SEC, 1], [NIGHT_SONG_FADE_END, 0.35], [82.24, 0.35], [84.5, 1]].map(([tSec, value], i) => ({ id: `amb_gain_${i}`, tSec, value, interpolationToNext: 'smoothstep' })) },
};
const NIGHT_SONG = {
  id: 'bgm_night', fromSec: NIGHT_SONG_FADE_END - NIGHT_SONG_FADE_SEC, toSec: 84.24, assetId: 'media/bgm_night_dance.mp3',
  mediaOffsetSec: NIGHT_SONG_AT_FADE_END - NIGHT_SONG_FADE_SEC, gain: 0.25,
  fadeInSec: NIGHT_SONG_FADE_SEC, fadeOutSec: 2, loop: false, nativeRate: true,
};
function blinkSounds(eyes) {
  const lit = (rows) => rows.filter((row) => row).length;
  const times = [];
  for (const side of ['left', 'right']) {
    eyes[side].keys.forEach((key, i) => {
      const prev = eyes[side].keys[i - 1];
      if (prev && lit(key.value) <= 2 && lit(prev.value) >= 3 && key.tSec > BLINK_SOUND.from && key.tSec < BLINK_SOUND.to) times.push(key.tSec);
    });
  }
  const unique = [...new Set(times.map((t) => +t.toFixed(3)))].sort((a, b) => a - b)
    .filter((t, i, all) => i === 0 || t - all[i - 1] > 0.15);
  return unique.map((t, i) => ({
    id: `blink_sfx_${i}`, fromSec: +(t - BLINK_SOUND.lead).toFixed(3), toSec: +(t - BLINK_SOUND.lead + BLINK_SOUND.length).toFixed(3),
    assetId: BLINK_SOUND.assetId, mediaOffsetSec: 0, gain: BLINK_SOUND.gain, fadeInSec: 0, fadeOutSec: 0, loop: false, nativeRate: true,
  }));
}
const WEATHER = { id: 'proj_weather', fromSec: 30, toSec: 33.2, assetId: 'media/weather_today.svg', visible: true };
const WEATHER_OPACITY = [[29.6, 0], [30, 0.85], [32.8, 0.85], [33.2, 0]];

const FULL_NOD = -15;
function fullNods(keys) {
  const groups = [];
  for (const k of keys) {
    const g = groups[groups.length - 1];
    if (g && g.value === k.value) g.keys.push(k); else groups.push({ value: k.value, keys: [k] });
  }
  groups.forEach((g, i) => {
    if (g.keys.some((k) => k.id.endsWith('_wob'))) return;
    const prev = groups[i - 1]?.value ?? Infinity, next = groups[i + 1]?.value ?? Infinity;
    if (g.value <= -2 && g.value < prev && g.value < next) for (const k of g.keys) k.value = FULL_NOD;
  });
  return keys;
}

const rateAt = (t) => (t < 14 ? 0.8 : 1); // 08 plays at 0.8x before drive start
// Rail metres -> raw, as SAFE_RAW.rail in src/runtime/hardwareMap.ts (-0.14 / -0.12 / -0.04 m).
const RAIL_RAW = { min: -1282, center: 335, max: 6396 };
const railRaw = (m) => (m <= -0.12 ? RAIL_RAW.center + (m + 0.12) * ((RAIL_RAW.center - RAIL_RAW.min) / 0.02) : RAIL_RAW.center + (m + 0.12) * ((RAIL_RAW.max - RAIL_RAW.center) / 0.08));
const PACE = {
  tiltZ: { size: (a, b) => Math.abs(b - a), speed: 12, minSec: 0.5 },
  railX: { size: (a, b) => Math.abs(railRaw(b) - railRaw(a)), speed: 500, minSec: 1 },
};
function pace(channel, keys) {
  const rule = PACE[channel];
  const out = [];
  keys.forEach((a, i) => {
    out.push(a);
    const b = keys[i + 1];
    if (!b || a.interpolationToNext !== 'smoothstep') return;
    const size = rule.size(a.value, b.value);
    if (size < 1e-6) return;
    const realSec = (b.tSec - a.tSec) / rateAt(a.tSec);
    const needSec = Math.max(rule.minSec, size / rule.speed);
    if (realSec <= needSec * 1.05) return;
    out.push({ id: `${a.id}_paced`, tSec: +(a.tSec + needSec * rateAt(a.tSec)).toFixed(3), value: b.value, interpolationToNext: 'smoothstep' });
  });
  return out;
}

const replaceInside = (keys, from, to, added) =>
  [...keys.filter((k) => k.tSec <= from + 1e-6 || k.tSec >= to - 1e-6), ...added].sort((a, b) => a.tSec - b.tSec);

const seq = JSON.parse(readFileSync(SOURCE, 'utf8'));
const motion = seq.tracks.motion;
for (const [channel, from, to, keys] of MOTION) {
  const track = motion[channel];
  if (!track.keys.some((k) => Math.abs(k.tSec - from) < 1e-3) || !track.keys.some((k) => Math.abs(k.tSec - to) < 1e-3)) {
    throw new Error(`${channel}: expected keys at ${from} and ${to}`);
  }
  track.keys = replaceInside(track.keys, from, to, keys.map(([tSec, value, tag], i) => ({
    id: `${PREFIX[channel]}_v45_${from}_${i}${tag ? `_${tag}` : ''}`, tSec, value, interpolationToNext: 'smoothstep',
  })));
}
for (const [from, to, keys] of EYES) {
  ['left', 'right'].forEach((side, s) => {
    const track = seq.tracks.eyes[side];
    track.keys = replaceInside(track.keys, from, to, keys.map(([tSec, shape], i) => ({
      id: `eye_${side[0]}_v45_${from}_${i}`, tSec, value: SHAPES[shape][s], interpolationToNext: 'hold',
    })));
  });
}
for (const [from, to, keys] of INTENSITY) {
  const track = seq.tracks.eyes.intensity;
  track.keys = replaceInside(track.keys, from, to, keys.map(([tSec, value], i) => ({ id: `eye_int_v45_${from}_${i}`, tSec, value, interpolationToNext: 'smoothstep' })));
}
seq.tracks.ring24.effects = seq.tracks.ring24.effects.filter((e) => (e.fromSec < NIGHT.from || e.fromSec >= NIGHT.to) && e.id !== 'fx_night_return');
seq.tracks.ring24.effects.push(...RING, ...NIGHT_RING);
for (const effect of seq.tracks.ring24.effects) if (BASE_TIER[effect.id]) effect.params = { ...effect.params, color: LAVENDER[BASE_TIER[effect.id]] };
Object.assign(seq.tracks.ring24.effects.find((e) => e.id === 'fx_detour'), DETOUR);
{
  // Cruise splits around the weather: lavender, sky blue while the weather is projected, lavender
  // again for a short rest, then the construction lights.
  const effects = seq.tracks.ring24.effects;
  const cruise = effects.find((e) => e.id === 'fx_cruise_base');
  const before = { ...cruise, id: 'fx_cruise_base_in', toSec: WEATHER_SKY.from, params: { ...cruise.params } };
  const sky = { ...cruise, id: 'fx_weather_sky', type: 'breathe', fromSec: WEATHER_SKY.from, toSec: WEATHER_SKY.to, params: { color: WEATHER_SKY.color, speedHz: 0.3, floor: 0.7 } };
  const rest = { ...cruise, id: 'fx_cruise_base_mid', fromSec: WEATHER_SKY.to, toSec: CONSTRUCTION_SEEN, params: { ...cruise.params } };
  effects.splice(effects.indexOf(cruise), 1, before, sky, rest);
  const construction = effects.find((e) => e.id === 'fx_construction');
  Object.assign(construction, CONSTRUCTION_BEACON);
  effects.splice(effects.indexOf(construction), 0, { ...construction, ...CONSTRUCTION_LOAD });
}
// Flowing ring: same colours and effects, but nothing cuts. Scene colours (priority 0) cross-fade
// into each other over ~2.4 s (1.2 s each side of the change, shorter for short clips); overlays
// swell in and out. Breathes start at their peak so a scene change never dips through dark first.
const RING_FADES = {};
for (const effect of seq.tracks.ring24.effects) {
  const fade = effect.priority === 0 ? 1.2 : RING_FADES[effect.id] ?? 0.6;
  // No fade at the loop point: the end flows straight back into the start.
  effect.params = { ...effect.params, fadeInSec: effect.fromSec <= 0 ? 0 : fade, fadeOutSec: effect.toSec >= seq.durationSec ? 0 : fade };
  // Scene breaths start at their peak and bottom out at 10% instead of going dark, so the
  // real LEDs never crawl through their few lowest (visibly stepped) levels.
  if (effect.priority === 0 && effect.type === 'breathe') Object.assign(effect.params, { phase: Math.PI, floor: effect.params.floor ?? 0.1 });
  if (SHORT_FADES[effect.id]) Object.assign(effect.params, SHORT_FADES[effect.id]);
}
seq.tracks.projector.clips = [
  ...seq.tracks.projector.clips.filter((c) => c.fromSec < NIGHT.from || c.fromSec >= NIGHT.to),
  ...NIGHT_PROJECTOR.map(([assetId, fromSec, toSec], i) => ({ id: `proj_night_${i}`, fromSec, toSec, assetId, visible: true })),
].sort((a, b) => a.fromSec - b.fromSec);
// No spinning in the night scene any more, so its spin whoosh goes.
seq.tracks.audio = seq.tracks.audio.filter((clip) => clip.id !== 'aegyo_spin');
for (const clip of seq.tracks.audio) if (clip.id === 'aegyo_sparkle') Object.assign(clip, { fromSec: NIGHT_SPARKLE_FROM, toSec: +Math.min(82.24, NIGHT_SPARKLE_FROM + (clip.toSec - clip.fromSec)).toFixed(3) });
seq.tracks.audio.push(START_BUTTON_SOUND, DETOUR_CHIME, CAUTION, AMBIENT, NIGHT_SONG, ...blinkSounds(seq.tracks.eyes));
// The exhibition video's own sound (extracted from the mp4) is muted; the clip stays on the
// timeline so it can be turned back on by raising its gain.
const main = seq.tracks.audio.find((clip) => clip.id === 'exhibition_audio');
main.gain = 0;
delete main.gainTrack;
seq.tracks.projector.clips = [...seq.tracks.projector.clips, WEATHER].sort((a, b) => a.fromSec - b.fromSec);
// The route now tries the alley on the right, finds it closed and carries on straight (detour_1-3 show this).
const EVENT_LABELS = { detour_route: '우측 골목 진입 시도 → 공사로 막힘 → 직진 안내', resume_drive: '직진 주행 재개' };
for (const event of seq.tracks.events) if (EVENT_LABELS[event.type]) event.payload.label = EVENT_LABELS[event.type];
const opacity = seq.tracks.projector.properties.opacity;
opacity.keys = replaceInside(opacity.keys, 3.633333, 47, WEATHER_OPACITY.map(([tSec, value], i) => ({ id: `proj_op_weather_${i}`, tSec, value, interpolationToNext: 'smoothstep' })));

motion.tiltZ.keys = fullNods(motion.tiltZ.keys);
for (const channel of Object.keys(PACE)) motion[channel].keys = pace(channel, motion[channel].keys);

seq.notes += ` ${MARKER} 착석 확인을 눈맞춤·미소·깜빡임 박자에 맞추고 시작 버튼 전에 정면 복귀, 시작 버튼 누를 때 UI 클릭음과 우회경로 투사 때 차임, 전시 영상(mp4) 소리는 음소거, 처음 좌우 살피기 깜빡임에만 효과음, 밤이 되면 고개를 최대한 숙인 채(-15° 근처) 신나는 노래에 맞춰 웃으며 좌우를 보며 애교, 하트 눈·연분홍 조명, 버튼을 떼자마자 뒤뚱뒤뚱 빙그르르 한 바퀴(얼굴이 오른쪽으로 돌아 사라지고, 안 보이는 사이 반대편으로 넘어가 왼쪽에서 다시 나타나 정면에 멈춤, 틸트는 끝까지 계속 흔들림), 인사 끄덕임에서 바로 왼쪽 위를 보고 오늘 날씨 투사 후 미소, 공사 확인 레일은 모니터 쪽 끝(-0.04 m)까지, 숙이는 동작은 -15°, 고개·레일은 느린 이동 없음.`;
for (const file of FILES) {
  writeFileSync(file, `${JSON.stringify(seq, null, 2)}\n`);
  console.log(`wrote ${file}`);
}
