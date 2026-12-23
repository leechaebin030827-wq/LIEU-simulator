import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { evaluateSequenceAt, cuesCrossed, audioGainAt, projectorClipFade, PROJECTOR_FADE_SEC } from '../engine/evaluate';
import { emptySequence, setNumeric, setRingPixels, setEyeBitmap } from '../engine/edit';
import { EYE_PRESETS } from '../engine/eyePresets';
import { migrate, validateSequence, serializeProject, UNKNOWN_CALIBRATION, buildZip, readZip } from '../engine/project';
import { computeStageMatrices } from '../engine/rig';
import { defaultRig } from '../engine/rigDefaults';
import { motionWarnings } from '../engine/limits';
import { evalNumeric } from '../engine/interp';
import { downwardFloorHit, floorArtworkHeadingDeg, projectorCorrectionDeg } from '../engine/projection';
import type { LieuSequence } from '../engine/types';
import { elapsedAtScenarioTime, playbackRateAt, scenarioTimeAtElapsed } from '../runtime/playbackRate';

const ex = (f: string) => JSON.parse(readFileSync(`examples/${f}`, 'utf8'));
// Backups are authoring snapshots, not shipped scenarios. Including every backup
// made the determinism test do the same expensive sequence work dozens of times.
const examples = readdirSync('examples').filter((f) => f.endsWith('.lieu.json') && !f.startsWith('_backup_'));

describe('evaluateSequenceAt', () => {
  it('plays the arrival announcement at the end of the final exhibition', () => {
    const seq = validateSequence(ex('08_exhibition_final.lieu.json'));
    const voice = seq.tracks.audio.find((clip) => clip.id === 'lieu_voice_arrival')!;
    expect(voice).toEqual(expect.objectContaining({ fromSec: 81, toSec: 90.404, nativeRate: true }));
    expect(readFileSync(`public/examples/${voice.assetId}`).length).toBeGreaterThan(0);
    expect(evaluateSequenceAt(seq, 83).activeAudio.map((clip) => clip.id)).toContain(voice.id);
    expect(evaluateSequenceAt(seq, 92).activeAudio.map((clip) => clip.id)).not.toContain(voice.id);
    expect(validateSequence(ex('03_arrival.lieu.json')).tracks.audio.some((clip) => clip.id === voice.id)).toBe(false);
  });
  it('final exhibition stays aligned and presents the opening welcome to the right-side guest', () => {
    const seq = validateSequence(ex('08_exhibition_final.lieu.json'));
    expect(seq.durationSec).toBeCloseTo(92.24, 2);
    expect(seq.loop).toBe(true);
    const video = seq.tracks.events.find((e) => e.type === 'screen_video');
    expect((video?.payload.clips as { src: string; dur: number }[])[0]).toEqual(expect.objectContaining({
      src: 'assets/LIEU-Exhibition-Scenario-web.mp4', dur: 82.24,
    }));
    expect(seq.tracks.events.filter((e) => ['drive_start', 'construction_stop', 'night_aegyo'].includes(e.type)).map((e) => e.tSec)).toEqual([14, 38.4, 63]);
    expect(seq.notes).toContain('[SERVICE_V40]');
    expect(seq.tracks.motion.bodyYaw?.keys.length).toBeGreaterThan(10);
    expect(Math.max(...(seq.tracks.motion.bodyYaw?.keys.map((k) => Math.abs(k.value)) ?? []))).toBeLessThanOrEqual(180);
    expect(Math.max(...seq.tracks.motion.yawY.keys.map((k) => Math.abs(k.value)))).toBeLessThanOrEqual(90);
    expect(Math.max(...seq.tracks.motion.tiltZ.keys.map((k) => Math.abs(k.value)))).toBeLessThanOrEqual(15);
    const yawKeys = seq.tracks.motion.yawY.keys;
    const peakYawSpeed = Math.max(...yawKeys.slice(3).map((k, i) => 1.5 * Math.abs(k.value - yawKeys[i + 2].value) / (k.tSec - yawKeys[i + 2].tSec)));
    expect(peakYawSpeed).toBeLessThanOrEqual(60.5);
    expect(evaluateSequenceAt(seq, 0).motion).toEqual(expect.objectContaining({ railX: -0.12, bodyYaw: 0, yawY: 90, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 3.633333).motion.yawY).toBeCloseTo(90, 1);
    expect(evaluateSequenceAt(seq, 4.783333).motion.yawY).toBeCloseTo(45, 1);
    expect(evaluateSequenceAt(seq, 5.933333).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 6.833333).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(seq.notes).toContain('[MOTION_V80]');
    // (App.tsx reloads an autosave of this scenario that lacks one of these)
    expect(seq.notes).toContain('[NIGHT_DANCE_V4]');
    expect(seq.notes).toContain('[SHOW_TIMING_V2]');
    // Seat check: arrive, eye contact, smile, blink while holding; same beat on the right.
    const smileL = [0, 16, 56, 56, 56, 0, 0, 0], closedL = [0, 0, 0, 56, 56, 0, 0, 0];
    const smileR = [0, 8, 28, 28, 28, 0, 0, 0], closedR = [0, 0, 0, 28, 28, 0, 0, 0];
    expect(evaluateSequenceAt(seq, 8.5).motion).toEqual(expect.objectContaining({ bodyYaw: -19, yawY: -17, tiltZ: -15 }));
    expect(evaluateSequenceAt(seq, 8.0).eyes.left).toEqual(smileL);
    expect(evaluateSequenceAt(seq, 8.5).eyes.left).toEqual(closedL);
    expect(evaluateSequenceAt(seq, 8.6).eyes.left).toEqual(smileL);
    expect(evaluateSequenceAt(seq, 10.95).motion).toEqual(expect.objectContaining({ bodyYaw: 19, yawY: 17, tiltZ: -15 }));
    expect(evaluateSequenceAt(seq, 10.8).eyes.right).toEqual(smileR);
    expect(evaluateSequenceAt(seq, 10.99).eyes.right).toEqual(closedR);
    expect(evaluateSequenceAt(seq, 11.1).eyes.right).toEqual(smileR);
    // Back at the front, watching, before the start button appears (12.17) and is pressed (13.75).
    expect(evaluateSequenceAt(seq, 12.17).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 3 }));
    expect(evaluateSequenceAt(seq, 13.75).eyes.left).toEqual(smileL);
    // UI click on the start button press, at its own pitch. Decoded, sfx_start_button.mp3 hits 0.065 s in and peaks
    // at 0.085 s (tools/show_timing_08.mjs): the glass bottoms out on the hit and springs back with its ring on the peak.
    const button = seq.tracks.events.find((event) => event.type === 'screen_button')!.payload as { pressDown: number; hold: number; release: number };
    const click = seq.tracks.audio.find((clip) => clip.assetId === 'media/sfx_start_button.mp3')!;
    expect(click).toEqual(expect.objectContaining({ fromSec: 13.75, nativeRate: true, gain: 1 }));
    expect(button.hold - (click.fromSec + 0.065)).toBeCloseTo(0, 3);
    expect(button.release - (click.fromSec + 0.085)).toBeCloseTo(0, 3);
    expect(button.hold - button.pressDown).toBeLessThanOrEqual(0.12); // a quick tap
    // The exhibition video's own sound is muted.
    const mainTrack = seq.tracks.audio.find((clip) => clip.id === 'exhibition_audio')!;
    for (const t of [0, 12, 30, 50, 80]) expect(audioGainAt(mainTrack, t)).toBe(0);
    // Deep chime exactly when the detour route appears on the projector.
    const detour = seq.tracks.projector.clips.find((clip) => clip.assetId === 'media/detour_1.svg')!;
    expect(seq.tracks.audio.find((clip) => clip.assetId === 'media/sfx_detour_chime.mp3')).toEqual(expect.objectContaining({ fromSec: detour.fromSec }));
    // A blink tick only on the seat-check blinks (eye contact with each guest).
    const litRows = (rows: readonly number[]) => rows.filter((row) => row).length;
    const seatClosings = [...new Set((['left', 'right'] as const).flatMap((side) => seq.tracks.eyes[side].keys
      .filter((key, i, keys) => i > 0 && key.tSec > 6.83 && key.tSec < 14 && litRows(key.value) <= 2 && litRows(keys[i - 1].value) >= 3)
      .map((key) => key.tSec)))];
    const blinkSfx = seq.tracks.audio.filter((clip) => clip.assetId === 'media/sfx_eye_blink_confirm.mp3');
    expect(seatClosings).toHaveLength(2);
    expect(blinkSfx).toHaveLength(2);
    for (const t of seatClosings) expect(blinkSfx.some((clip) => Math.abs(clip.fromSec + 0.05 - t) < 0.16)).toBe(true);
    expect(evaluateSequenceAt(seq, 14).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(seq.tracks.ring24.effects.find((effect) => effect.fromSec <= 13 && effect.toSec > 13)?.type).toBe('breathe');
    // Joy spin, read through the face: whenever the eyes are lit the heading
    // (body + yaw) turns right only; the face fades as it passes the right side
    // (~90 deg, still moving), swings back unseen, and comes back lit from the
    // left side (~-90 deg) still turning right, stopping at the front.
    const heading = (t: number) => { const m = evaluateSequenceAt(seq, t).motion; return (m.bodyYaw ?? 0) + m.yawY; };
    const lit = (t: number) => evaluateSequenceAt(seq, t).eyes.intensity > 0.05;
    for (let t = 14.2; t < 20.65; t += 0.05) if (lit(t) || lit(t + 0.05)) expect(heading(t + 0.05)).toBeGreaterThanOrEqual(heading(t) - 1e-9);
    expect(heading(15.6)).toBeCloseTo(90, 0);
    expect(heading(15.6) - heading(15.5)).toBeGreaterThan(3); // still turning when the face goes
    expect(evaluateSequenceAt(seq, 15.6).eyes.intensity).toBeCloseTo(0, 2);
    expect(heading(19.2)).toBeCloseTo(-90, 0);
    expect(heading(19.2) - heading(19.1)).toBeGreaterThan(3); // already turning when the face returns
    expect(evaluateSequenceAt(seq, 19.2).eyes.intensity).toBeCloseTo(0.9, 2);
    for (let t = 16.15; t < 18.6; t += 0.05) expect(heading(t + 0.05)).toBeLessThan(heading(t)); // the unseen swing
    expect(heading(18.65)).toBeCloseTo(-120, 6);
    // The waddle never levels off between the release and the settle, also during the unseen swing.
    for (let t = 14.6; t < 22.2; t += 0.1) {
      const window = [0, 0.15, 0.3, 0.45, 0.6, 0.75].map((d) => Math.abs(evaluateSequenceAt(seq, t + d).motion.tiltZ));
      expect(Math.max(...window)).toBeGreaterThan(3);
    }
    // The waddle peaks at +/-12 deg.
    expect(evaluateSequenceAt(seq, 16.3).motion.tiltZ).toBe(-12);
    expect(evaluateSequenceAt(seq, 17.14).motion.tiltZ).toBe(12);
    for (let t = 14.2; t < 23.5; t += 0.02) expect(Math.abs(evaluateSequenceAt(seq, t).motion.tiltZ)).toBeLessThanOrEqual(12 + 1e-9);
    expect(evaluateSequenceAt(seq, 20.7).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0 }));
    // Spin light: two comets locked to the room that only ever flow the way the spin turns, also
    // while the head swings back unseen. In room terms a comet head is at pos (LED units, falling).
    const comet = seq.tracks.ring24.effects.find((effect) => effect.id === 'fx_spin_comet')!;
    expect(comet).toEqual(expect.objectContaining({ type: 'comet', fromSec: 14.2, blend: 'replace', params: expect.objectContaining({ worldLock: true, count: 2 }) }));
    expect(seq.tracks.ring24.effects.some((effect) => effect.id.startsWith('fx_spin_spot'))).toBe(false);
    const cometPos = (t: number) => evalNumeric(comet.parameterTracks!.pos, t, 0);
    for (let t = 14.2; t < 22.86; t += 0.02) expect(cometPos(t + 0.02)).toBeLessThan(cometPos(t));
    // On the ring the brightest LED is the head, shifted by the heading (15 deg per LED), also mid-swing.
    for (const t of [15, 16.6, 17.4, 18.2, 19.6]) {
      const px = evaluateSequenceAt(seq, t).ring24.pixels;
      const brightest = px.reduce((best, p, i) => (p[3] > px[best][3] ? i : best), 0);
      const onRing = (((cometPos(t) + heading(t) / 15) % 12) + 12) % 12;
      const gap = Math.abs((brightest % 12) - onRing);
      expect(Math.min(gap, 12 - gap)).toBeLessThanOrEqual(1);
    }
    expect(evaluateSequenceAt(seq, 23.5).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 24.66).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 2 }));
    expect(evaluateSequenceAt(seq, 25.82).eyes.left).toEqual([0, 16, 56, 56, 56, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 25.82).eyes.right).toEqual([0, 8, 28, 28, 28, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 26.4).eyes.left).toEqual([0, 16, 56, 56, 56, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 26.4).eyes.right).toEqual([0, 8, 28, 28, 28, 0, 0, 0]);
    const forbiddenSmileShapes = new Set([
      JSON.stringify([0, 0, 24, 36, 66, 0, 0, 0]),
      JSON.stringify([0, 24, 60, 102, 195, 195, 0, 0]),
    ]);
    expect([...seq.tracks.eyes.left.keys, ...seq.tracks.eyes.right.keys]
      .some((key) => forbiddenSmileShapes.has(JSON.stringify(key.value)))).toBe(false);
    const smileLeftIds = new Set(['eye_l_2', 'eye_l_3', 'eye_l_check_left_open', 'eye_l_4', 'eye_l_5', 'eye_l_6', 'eye_l_check_right_open', 'eye_l_7', 'eye_l_8', 'eye_l_9', 'eye_l_safety_0', 'eye_l_safety_2', 'eye_l_16', 'eye_l_18']);
    const smileRightIds = new Set(['eye_r_2', 'eye_r_3', 'eye_r_check_left_open', 'eye_r_4', 'eye_r_5', 'eye_r_6', 'eye_r_check_right_open', 'eye_r_7', 'eye_r_8', 'eye_r_9', 'eye_r_safety_0', 'eye_r_safety_1', 'eye_r_safety_2', 'eye_r_16', 'eye_r_18']);
    expect(seq.tracks.eyes.left.keys.filter((key) => smileLeftIds.has(key.id)).every((key) =>
      JSON.stringify(key.value) === JSON.stringify([0, 16, 56, 56, 56, 0, 0, 0]))).toBe(true);
    expect(seq.tracks.eyes.right.keys.filter((key) => smileRightIds.has(key.id)).every((key) =>
      JSON.stringify(key.value) === JSON.stringify([0, 8, 28, 28, 28, 0, 0, 0]))).toBe(true);
    expect(evaluateSequenceAt(seq, 27.37).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: -15 }));
    // The greeting bow goes straight down from the breath, with no stop on the way.
    for (let t = 25.86; t < 26.9; t += 0.04) expect(evaluateSequenceAt(seq, t + 0.04).motion.tiltZ).toBeLessThan(evaluateSequenceAt(seq, t).motion.tiltZ);
    expect(evaluateSequenceAt(seq, 27.37).eyes.left).toEqual([0, 0, 0, 56, 0, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 27.37).eyes.right).toEqual([0, 8, 28, 28, 28, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 28.1).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0 }));
    expect(seq.tracks.ring24.effects.find((effect) => effect.fromSec <= 25.5 && effect.toSec > 25.5)?.id).toBe('fx_single_breath');
    // After the weather the ring rests in purple, then the construction lights come in before the car stops.
    const sceneAt = (t: number) => seq.tracks.ring24.effects.find((effect) => effect.priority === 0 && effect.fromSec <= t && effect.toSec > t);
    expect(sceneAt(32)).toEqual(expect.objectContaining({ id: 'fx_weather_sky', toSec: 32.3 }));
    expect(sceneAt(34.3)).toEqual(expect.objectContaining({ id: 'fx_cruise_base_mid', fromSec: 32.3, toSec: 35.3 }));
    expect(sceneAt(36)).toEqual(expect.objectContaining({ id: 'fx_construction_load', fromSec: 35.3 }));
    expect(evaluateSequenceAt(seq, 34.3).ring24.pixels[0]).toEqual([140, 70, 200, 12]);
    // Cruise beat: look up to the left while today's weather is projected, then a small smile.
    // Comes up from the greeting nod straight into the look up-left.
    for (let t = 27.83; t < 29.35; t += 0.05) expect(evaluateSequenceAt(seq, t + 0.05).motion.tiltZ).toBeGreaterThan(evaluateSequenceAt(seq, t).motion.tiltZ);
    expect(evaluateSequenceAt(seq, 30.5).motion).toEqual(expect.objectContaining({ bodyYaw: -10, yawY: -35, tiltZ: 12 }));
    expect(evaluateSequenceAt(seq, 30).eyes.left).toEqual([32, 112, 112, 112, 112, 32, 0, 0]);
    expect(evaluateSequenceAt(seq, 32.5).projector.activeClips[0]?.assetId).toBe('media/weather_today.svg');
    expect(evaluateSequenceAt(seq, 32.5).projector.opacity).toBeCloseTo(0.85, 2);
    expect(evaluateSequenceAt(seq, 33.4).projector.opacity).toBeCloseTo(0.85, 2); // stays through the nod
    expect(evaluateSequenceAt(seq, 34.4).projector.activeClips).toHaveLength(0); // gone before the caution sound
    expect(evaluateSequenceAt(seq, 34).eyes.left).toEqual(smileL);
    expect(evaluateSequenceAt(seq, 34.2).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 38.4).eyes.intensity).toBeCloseTo(0.82, 2);
    expect(evaluateSequenceAt(seq, 39.6).eyes.intensity).toBeCloseTo(0.82, 2);
    expect(evaluateSequenceAt(seq, 40.2).eyes.intensity).toBeCloseTo(0, 3);
    expect(seq.tracks.ring24.effects.find((effect) => effect.id === 'fx_construction')).toEqual(expect.objectContaining({
      type: 'wave', fromSec: 38.5, toSec: 47, params: expect.objectContaining({ color: [255, 35, 0, 0], colorB: [255, 255, 255, 255], speedHz: 0.35 }),
    }));
    const isOrange = (p: readonly number[]) => p[0] >= 240 && p[1] <= 100 && p[2] <= 15 && p[3] <= 15;
    const isWhite = (p: readonly number[]) => p.every((c) => c >= 240);
    // Construction loading: a three-LED orange band runs two laps over full white (head at LED 12 at 36.1 s).
    expect(seq.tracks.ring24.effects.find((effect) => effect.id === 'fx_construction_load')).toEqual(expect.objectContaining({
      type: 'chase', fromSec: 35.3, toSec: 38.5, params: expect.objectContaining({ speedHz: 2 / 3.2 }),
    }));
    const lap = evaluateSequenceAt(seq, 36.1).ring24.pixels;
    expect(lap.filter(isWhite).length).toBeGreaterThanOrEqual(15);
    expect([11, 12, 13].every((i) => isOrange(lap[i]))).toBe(true);
    // Then the whole ring breathes slowly between orange and full white, in place.
    const sameAll = (px: readonly (readonly number[])[]) => px.every((p) => p.join() === px[0].join());
    const white = evaluateSequenceAt(seq, 38.5 + 1 / 0.35 * 2).ring24.pixels, orange = evaluateSequenceAt(seq, 38.5 + 1 / 0.35 * 2.5).ring24.pixels;
    expect(sameAll(white) && isWhite(white[0])).toBe(true);
    expect(sameAll(orange) && isOrange(orange[0])).toBe(true);
    // Orange holds much longer than white: over one breath, pure-looking orange (white channel under
    // ~10%) most of the time, full white only briefly.
    let orangeShare = 0, whiteShare = 0;
    for (let n = 0; n < 200; n++) {
      const w = evaluateSequenceAt(seq, 38.5 + 1 / 0.35 * (1 + n / 200)).ring24.pixels[0][3];
      if (w <= 26) orangeShare += 1 / 200; else if (w >= 204) whiteShare += 1 / 200;
    }
    expect(orangeShare).toBeGreaterThan(0.58);
    expect(whiteShare).toBeGreaterThan(0.1);
    expect(whiteShare).toBeLessThan(0.2);
    // Detour: plain orange, no yellow.
    expect(seq.tracks.ring24.effects.find((effect) => effect.id === 'fx_detour')).toEqual(expect.objectContaining({
      type: 'solid', params: expect.objectContaining({ color: [255, 35, 0, 0] }),
    }));
    // One red-leaning orange everywhere in the scenario.
    const oranges = seq.tracks.ring24.effects.map((effect) => effect.params.color as number[])
      .filter((c) => c && c[0] >= 200 && c[1] >= 20 && c[1] <= 200 && c[2] <= 60 && c[3] <= 60);
    expect(oranges.length).toBeGreaterThanOrEqual(3);
    expect(oranges.every((c) => c.join() === '255,35,0,0')).toBe(true);
    expect(isOrange(evaluateSequenceAt(seq, 52).ring24.pixels[0])).toBe(true);
    // Night aegyo is danced to the night song (132 BPM): its drop lands at 63.777 s and beat n at 63.777 + n * 60/132 s.
    const beat = (n: number) => +(63.777 + n * 60 / 132).toFixed(3);
    // Night lighting on the song: a violet base all night, a drop flash, a pump on the kicks and bursts on the claps,
    // hat dots and a body-roll swirl, heartbeats on the claps, the turn's room-locked comets over twinkles, a flash and
    // sparkles as the face returns with the lead synth, lead waves, a pump, a bow glow and twinkles to the end.
    expect(seq.tracks.ring24.effects.filter((effect) => effect.fromSec >= 63 && effect.fromSec < 82).map((effect) => [effect.id, effect.type, effect.fromSec, effect.toSec])).toEqual([
      ['fx_night_base', 'breathe', 63, 82.24],
      ['fx_night_drop_flash', 'solid', beat(0), beat(1.2)],
      ['fx_night_kick', 'wave', beat(0), beat(16)],
      ['fx_night_clap', 'wave', beat(0), beat(23)],
      ['fx_night_hats', 'comet', beat(0), beat(16)],
      ['fx_night_roll', 'wave', beat(8), beat(16)],
      ['fx_night_heartbeat', 'wave', beat(16), beat(23)],
      ['fx_night_turn_comet', 'comet', beat(23), beat(35.3)],
      ['fx_night_turn_twinkle', 'sparkle', beat(23), beat(25.5)],
      ['fx_night_reveal_flash', 'solid', beat(32), beat(33)],
      ['fx_night_reveal_sparkle', 'sparkle', beat(32), beat(34)],
      ['fx_night_lead_pink', 'wave', beat(32), beat(40)],
      ['fx_night_lead_aqua', 'wave', beat(32), beat(40)],
      ['fx_night_kick_lead', 'wave', beat(34), beat(36)],
      ['fx_night_bow_glow', 'solid', beat(36), beat(40)],
      ['fx_night_twinkle', 'sparkle', beat(36), beat(40)],
    ]);
    expect(seq.tracks.ring24.effects.some((effect) => effect.id === 'fx_night_return')).toBe(false);
    // The ring hits land on the music, coming up on the hit and holding just after it: the pump is bright just after
    // each kick and dark before it, the white bursts follow the claps (odd beats), and the drop and the face's return flash.
    const ringAt = (t: number) => evaluateSequenceAt(seq, t).ring24.pixels[0];
    for (const b of [2, 4, 6, 10, 14]) expect(ringAt(beat(b) + 0.1)[0]).toBeGreaterThanOrEqual(230);
    for (const b of [3, 5, 7]) { expect(ringAt(beat(b) - 0.12)[0]).toBeLessThan(200); expect(ringAt(beat(b) + 0.1)[0]).toBeGreaterThanOrEqual(230); } // before the pink swirl
    for (const b of [3, 5, 9, 13, 19, 21]) expect(ringAt(beat(b) + 0.17)[3] - ringAt(beat(b) - 0.15)[3]).toBeGreaterThan(80);
    expect(ringAt(beat(0.05))[3]).toBeGreaterThanOrEqual(200);
    expect(ringAt(beat(32.05))[3]).toBeGreaterThanOrEqual(170);
    expect(ringAt(beat(-0.5))[3]).toBeLessThan(30); // the silence before the drop is dim
    for (const t of [57, 63, 82.24]) {
      expect(evaluateSequenceAt(seq, t).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    }
    // Breath in before the drop, then nods on the claps (deeper on the backbeat) while looking left/right every two beats.
    expect(evaluateSequenceAt(seq, beat(-1)).motion.tiltZ).toBe(3);
    expect(evaluateSequenceAt(seq, beat(0)).eyes.left).toEqual(smileL);
    expect(evaluateSequenceAt(seq, beat(-0.5)).eyes.left).toEqual([0, 16, 56, 56, 56, 56, 16, 0]);
    // Groove (tools/choreo_night_dance.mjs): the body sways on two-beat swings, the head leading it by ~0.15 s.
    expect(evaluateSequenceAt(seq, beat(2)).motion).toEqual(expect.objectContaining({ bodyYaw: -12, tiltZ: -6 }));
    expect(evaluateSequenceAt(seq, beat(2) - 0.15).motion.yawY).toBeCloseTo(-14, 1);
    expect(evaluateSequenceAt(seq, beat(3)).motion.tiltZ).toBe(-13);
    expect(evaluateSequenceAt(seq, beat(4)).motion).toEqual(expect.objectContaining({ bodyYaw: 12, tiltZ: -6 }));
    expect(evaluateSequenceAt(seq, beat(15)).motion.tiltZ).toBe(-15); // the phrase's last clap goes all the way
    // Body roll: the body swings wide over each bar with the head a little against it; the nods carry on.
    expect(evaluateSequenceAt(seq, beat(10)).motion).toEqual(expect.objectContaining({ bodyYaw: 25, tiltZ: -6 }));
    expect(evaluateSequenceAt(seq, beat(10) - 0.15).motion.yawY).toBeCloseTo(-12, 1);
    expect(evaluateSequenceAt(seq, beat(14)).motion).toEqual(expect.objectContaining({ bodyYaw: -25, tiltZ: -6 }));
    expect(evaluateSequenceAt(seq, beat(12.3)).eyes.left).toEqual([0, 0, 0, 0, 56, 0, 0, 0]);
    // Heartbeat: nearly centred, the head bobbing side to side, a nod on the claps.
    expect(Math.abs(evaluateSequenceAt(seq, beat(19)).motion.bodyYaw ?? 0)).toBeLessThanOrEqual(6);
    expect(evaluateSequenceAt(seq, beat(19)).motion.tiltZ).toBe(-15);
    expect(evaluateSequenceAt(seq, beat(20)).motion.tiltZ).toBe(-9);
    // The turn, as an illusion (tools/choreo_night_dance.mjs): the face can only span -270..+270, so while the eyes are
    // lit it only ever turns right; past the side (+120) the eyes go dark, it swings back unseen to -120, and comes round
    // from the left already turning right as the eyes flash back on with the lead synth.
    const nightHeading = (t: number) => { const m = evaluateSequenceAt(seq, t).motion; return (m.bodyYaw ?? 0) + m.yawY; };
    const eyesLit = (t: number) => evaluateSequenceAt(seq, t).eyes.intensity > 0.05;
    // (from the end of the little anticipation dip left at 73.95 s)
    for (let t = 73.95; t + 0.02 <= 79.5; t += 0.02) if (eyesLit(t) || eyesLit(t + 0.02)) expect(nightHeading(t + 0.02)).toBeGreaterThanOrEqual(nightHeading(t) - 1e-9);
    expect(nightHeading(75.368)).toBeGreaterThan(100); // past the side when the eyes go
    expect(nightHeading(75.6)).toBeCloseTo(120, 0);
    expect(nightHeading(77.9)).toBeCloseTo(-120, 0);
    for (let t = 75.4; t < 78.18; t += 0.05) expect(eyesLit(t)).toBe(false); // the unseen swing
    expect(nightHeading(beat(32))).toBeLessThan(-90); // relit from the left side...
    expect(nightHeading(beat(32) + 0.05) - nightHeading(beat(32))).toBeGreaterThan(2); // ...already turning right
    expect(evaluateSequenceAt(seq, beat(32)).eyes.intensity).toBeCloseTo(0.88, 2);
    expect(evaluateSequenceAt(seq, beat(32)).eyes.left).toEqual([0, 16, 56, 56, 56, 56, 16, 0]);
    expect(evaluateSequenceAt(seq, 79.5).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0 }));
    for (let t = beat(25); t < beat(32.5); t += 0.1) expect(evaluateSequenceAt(seq, t).motion.tiltZ).toBeCloseTo(-5, 0); // head lifted, graceful
    // The ring does not go dark, it carries the turn: one comet locked to the room runs exactly one lap the way the turn
    // goes. It leaves with the face, keeps its speed round the back while the head rewinds unseen (on the ring the
    // brightest LED is its head, shifted by the heading), comes out ahead of the face and reaches the front with it.
    const nightComet = seq.tracks.ring24.effects.find((effect) => effect.id === 'fx_night_turn_comet')!;
    expect(nightComet).toEqual(expect.objectContaining({ blend: 'replace', params: expect.objectContaining({ worldLock: true, count: 1 }) }));
    const nightCometPos = (t: number) => evalNumeric(nightComet.parameterTracks!.pos, t, 0);
    const cometDeg = (t: number) => -15 * nightCometPos(t);
    for (let t = beat(23); t < beat(35.3) - 0.02; t += 0.02) expect(cometDeg(t + 0.02)).toBeGreaterThan(cometDeg(t));
    expect(cometDeg(beat(23))).toBeCloseTo(nightHeading(beat(23)), 0);
    expect(cometDeg(79.5)).toBeCloseTo(nightHeading(79.5) + 360, 6);
    for (let t = 75.4; t < 78.18; t += 0.05) {
      const speed = (cometDeg(t + 0.01) - cometDeg(t)) / 0.01;
      expect(speed).toBeGreaterThan(55);
      expect(speed).toBeLessThan(90);
      const st = evaluateSequenceAt(seq, t);
      expect(st.ring24.brightness).toBeGreaterThan(0.6);
      const brightest = st.ring24.pixels.reduce((best, p, i) => (p[3] > st.ring24.pixels[best][3] ? i : best), 0);
      const onRing = (((nightCometPos(t) + nightHeading(t) / 15) % 24) + 24) % 24;
      const gap = Math.abs(brightest - onRing);
      expect(Math.min(gap, 24 - gap)).toBeLessThanOrEqual(1);
    }
    const ahead = cometDeg(beat(32)) - (nightHeading(beat(32)) + 360);
    expect(ahead).toBeGreaterThan(10);
    expect(ahead).toBeLessThan(40);
    // The lead-synth waves that come in with the eyes flow the same way too (wave direction -1 = toward lower LEDs,
    // the way the heading grows), pink and aqua alternating.
    for (const id of ['fx_night_lead_pink', 'fx_night_lead_aqua']) {
      expect(seq.tracks.ring24.effects.find((effect) => effect.id === id)!.params.direction).toBe(-1);
    }
    // Finale: a bow with a wink on beat 36, then up.
    expect(evaluateSequenceAt(seq, beat(36)).motion.tiltZ).toBe(-12);
    expect(evaluateSequenceAt(seq, beat(36)).eyes.left).toEqual([0, 0, 0, 0, 56, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, 80.504).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: -15 }));
    // Settled at the front, eyes open, before the video ends.
    expect(evaluateSequenceAt(seq, 82).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 82.2).eyes.left).toEqual([0, 16, 56, 56, 56, 56, 16, 0]);
    expect(evaluateSequenceAt(seq, 40.8).motion).toEqual(expect.objectContaining({ bodyYaw: 90, yawY: 90, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 43).motion.railX).toBeCloseTo(-0.04, 3); // toward the monitor, end of calibrated travel
    expect(evaluateSequenceAt(seq, 42.8).motion.bodyYaw).toBeCloseTo(120, 2);
    expect(evaluateSequenceAt(seq, 43.7).motion.bodyYaw).toBeCloseTo(100, 2);
    expect(evaluateSequenceAt(seq, 47).motion).toEqual(expect.objectContaining({ bodyYaw: 0, yawY: 0, tiltZ: 0 }));
    // Apart from its one trip to the monitor the rail stands at its default, through the night dance too.
    for (const t of [0, 14.2, 18.2, 30, 37.6, 49.3, 55, 66.6, 72, 80, 82.24, 86]) expect(evaluateSequenceAt(seq, t).motion.railX).toBeCloseTo(-0.12, 6);
    expect(seq.notes).toContain('[RAIL_DEFAULT_V2]'); // App.tsx refreshes older autosaves of this scenario by this tag
    expect(evaluateSequenceAt(seq, 50.5).motion.bodyYaw).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 50.5).motion.yawY).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 54).motion.bodyYaw).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 54).motion.yawY).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 57).motion.bodyYaw).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 45.8).eyes.intensity).toBeCloseTo(0, 3);
    expect(evaluateSequenceAt(seq, 46.6).eyes.intensity).toBeCloseTo(0.92, 2);
    expect(seq.tracks.ring24.effects.filter((effect) => effect.type === 'sparkle').every((effect) => effect.fromSec >= 63 && effect.toSec <= 82.24)).toBe(true);
    expect(seq.tracks.projector.clips.map((clip) => clip.assetId)).toEqual([
      'media/welcome.svg', 'media/seatbelt_lock_open.svg', 'media/seatbelt_lock_engage.svg', 'media/seatbelt_lock_locked.svg', 'media/weather_today.svg',
      'media/detour_1.svg', 'media/detour_2.svg', 'media/detour_3.svg',
      'media/aegyo_stars_1.svg', 'media/aegyo_hearts.svg', 'media/aegyo_stars_3.svg',
    ]);
    expect(evaluateSequenceAt(seq, 2).projector.activeClips[0]?.assetId).toBe('media/welcome.svg');
    expect(evaluateSequenceAt(seq, 1.7).projector.opacity).toBeCloseTo(0.78, 2);
    expect(evaluateSequenceAt(seq, 3.62).motion.yawY).toBeCloseTo(90, 2);
    expect(evaluateSequenceAt(seq, 5.5).projector.opacity).toBeCloseTo(0.78, 2); // stays while the head comes round
    expect(evaluateSequenceAt(seq, 6.5).projector.activeClips).toEqual([]); // gone before the seat check
    expect(evaluateSequenceAt(seq, 2).projector.rotationDeg).toBeCloseTo(0, 2);
    expect(evaluateSequenceAt(seq, 8).projector.activeClips[0]?.assetId).toBe('media/seatbelt_lock_open.svg');
    expect(evaluateSequenceAt(seq, 11.5).projector.activeClips[0]?.assetId).toBe('media/seatbelt_lock_engage.svg');
    expect(evaluateSequenceAt(seq, 12).projector.activeClips[0]?.assetId).toBe('media/seatbelt_lock_locked.svg');
    expect(evaluateSequenceAt(seq, 13.55).projector.activeClips).toEqual([]);
    for (const clip of seq.tracks.projector.clips.filter((item) => item.id.startsWith('proj_seatbelt_'))) {
      expect(readFileSync(`public/examples/${clip.assetId}`).length).toBeGreaterThan(0);
      expect(floorArtworkHeadingDeg(clip.assetId, 'carriage', -19, -17, 0, 90)).toBe(90);
      expect(floorArtworkHeadingDeg(clip.assetId, 'yaw', 19, 17, 0, 90)).toBe(90);
    }
    for (const id of ['media/weather_today.svg', 'media/seatbelt_lock_locked.svg']) {
      for (const body of [-42, 0, 36]) {
        expect(projectorCorrectionDeg(id, 'carriage', body, 17)).toBe(body);
        expect(projectorCorrectionDeg(id, 'yaw', body, 17)).toBe(body + 17);
        expect(floorArtworkHeadingDeg(id, 'yaw', body, 17, 0, 90)).toBe(90);
      }
    }
    expect(floorArtworkHeadingDeg('media/welcome.svg', 'carriage', -19, -17, 0, 90)).toBe(71);
    // Every graphic eases in and out over ~0.8-1 s and stays a while at full (not a 3 s flash with a 0.4 s cut).
    const projOpacity = (t: number) => evaluateSequenceAt(seq, t).projector.opacity;
    for (const [from, to] of [[0.7, 6.5], [7, 13.55], [29.1, 34.4], [43.9, 59.6], [63, 82.24]]) {
      expect(projOpacity(from + 0.01)).toBeLessThan(0.05);
      expect(projOpacity(from + 0.4)).toBeGreaterThan(0.2);
      expect(projOpacity(from + 0.4)).toBeLessThan(0.65);
      expect(projOpacity(to - 0.4)).toBeGreaterThan(0.2);
      expect(projOpacity(to - 0.4)).toBeLessThan(0.65);
      expect(projOpacity(to - 0.01)).toBeLessThan(0.05);
      let full = 0;
      for (let t = from; t < to; t += 0.05) if (projOpacity(t) >= 0.75) full += 0.05;
      expect(full).toBeGreaterThan(3.5);
    }
    // The detour map comes up as soon as the robot turns away from the monitor and heads back.
    expect(evaluateSequenceAt(seq, 43.85).projector.activeClips).toEqual([]);
    expect(evaluateSequenceAt(seq, 43.9).projector.activeClips[0]?.assetId).toBe('media/detour_1.svg');
    expect(evaluateSequenceAt(seq, 43.9).motion.railX).toBeCloseTo(-0.04, 3);
    expect(evaluateSequenceAt(seq, 44.4).motion.railX).toBeLessThan(-0.041);
    expect(evaluateSequenceAt(seq, 44.4).motion.bodyYaw).toBeLessThan(100);
    expect(evaluateSequenceAt(seq, 54).projector.activeClips[0]?.assetId).toBe('media/detour_3.svg');
    expect(evaluateSequenceAt(seq, 59).projector.activeClips[0]?.assetId).toBe('media/detour_3.svg'); // into the resumed drive
    expect(evaluateSequenceAt(seq, 78).projector.activeClips[0]?.assetId).toBe('media/aegyo_stars_3.svg');
    // Night eyes: smiling, a wink, and a beating mini heart.
    expect(evaluateSequenceAt(seq, 64).eyes.left).toEqual(smileL);
    expect(evaluateSequenceAt(seq, beat(12) + 0.1).eyes.right).toEqual(smileR);
    // Hearts beat on the song: big on even beats, small on odd ones.
    expect(evaluateSequenceAt(seq, beat(16) + 0.1).eyes.left).toEqual([0, 40, 56, 56, 16, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, beat(17) + 0.1).eyes.left).toEqual([0, 0, 40, 56, 16, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, beat(18) + 0.1).eyes.right).toEqual([0, 20, 28, 28, 8, 0, 0, 0]);
    expect(evaluateSequenceAt(seq, beat(18)).projector.activeClips[0]?.assetId).toBe('media/aegyo_hearts.svg');
    expect(evaluateSequenceAt(seq, beat(30)).eyes.left).toEqual(smileL);
    // The sparkle sound comes with the face's return on the lead synth.
    expect(seq.tracks.audio.find((clip) => clip.id === 'aegyo_sparkle')?.fromSec).toBe(beat(32));
    // The rail never goes past its default toward the audience (railX below -0.12 m), in 08 or 09.
    for (const s of [seq, validateSequence(ex('09_smooth_motion.lieu.json'))]) {
      for (let t = 0; t <= s.durationSec; t += 0.05) expect(evaluateSequenceAt(s, t).motion.railX).toBeGreaterThanOrEqual(-0.12 - 1e-9);
    }
    expect(evaluateSequenceAt(seq, 66).activeAudio.map((clip) => clip.assetId)).not.toContain('media/sfx_spin_long.wav');
    // Sound plan: ambient bed throughout, ducked under the night song; caution with the construction orange.
    const clipOf = (id: string) => seq.tracks.audio.find((clip) => clip.id === id)!;
    // 2026-11-03: the ambient bed is the comedy-cartoon track (169.7 s, longer than the show, so it never loops).
    expect(clipOf('bgm_ambient')).toEqual(expect.objectContaining({ fromSec: 0, toSec: 92.24, loop: true, nativeRate: true, assetId: 'media/bgm_comedy_cartoon.mp3' }));
    const bgm = readFileSync('public/examples/media/bgm_comedy_cartoon.mp3');
    expect(bgm.toString('ascii', 0, 3) === 'ID3' || (bgm[0] === 0xff && (bgm[1] & 0xe0) === 0xe0)).toBe(true); // an MP3 (ID3 tag or frame sync)
    expect(seq.notes).toContain('[BGM_COMEDY_V1]'); // App.tsx refreshes older autosaves of this scenario by this tag
    const voices = seq.tracks.audio.filter((clip) => clip.id.startsWith('lieu_voice_'));
    expect(voices).toHaveLength(7);
    expect(voices.every((clip) => clip.nativeRate && clip.gain > 0 && readFileSync(`public/examples/${clip.assetId}`).length > 0)).toBe(true);
    expect(voices.map((clip) => clip.fromSec)).toEqual([1.9, 6.9, 14.05, 29.5, 38.4, 52.2, 81]);
    expect(evaluateSequenceAt(seq, 29.3).activeAudio.map((clip) => clip.id)).not.toContain('lieu_voice_weather');
    expect(evaluateSequenceAt(seq, 29.6).activeAudio.map((clip) => clip.id)).toContain('lieu_voice_weather');
    expect(evaluateSequenceAt(seq, 1.8).activeAudio.map((clip) => clip.id)).not.toContain('lieu_voice_welcome');
    expect(evaluateSequenceAt(seq, 2).activeAudio.map((clip) => clip.id)).toContain('lieu_voice_welcome');
    expect(elapsedAtScenarioTime(seq, voices[0].toSec) - elapsedAtScenarioTime(seq, voices[0].fromSec)).toBeCloseTo(3.12, 2);
    expect(elapsedAtScenarioTime(seq, voices[1].toSec) - elapsedAtScenarioTime(seq, voices[1].fromSec)).toBeCloseTo(3.79, 2);
    expect(audioGainAt(clipOf('bgm_ambient'), 40)).toBeCloseTo(0.1, 3);
    expect(audioGainAt(clipOf('bgm_ambient'), 45)).toBeCloseTo(0.5, 3);
    expect(audioGainAt(clipOf('bgm_ambient'), 70)).toBeCloseTo(0.5 * 0.35, 3);
    expect(audioGainAt(clipOf('bgm_ambient'), 85)).toBeCloseTo(0.1, 3);
    // The night song fades in over 2 s and reaches song time 51 s exactly as the fade ends, at the night switch (63 s).
    expect(clipOf('bgm_night')).toEqual(expect.objectContaining({ fromSec: 61, toSec: 82.24, fadeInSec: 2, fadeOutSec: 3, mediaOffsetSec: 49, gain: 0.25, assetId: 'media/bgm_night_dance.mp3' }));
    const night = clipOf('bgm_night');
    expect(night.mediaOffsetSec + (63 - night.fromSec)).toBe(51);
    expect(audioGainAt(night, 63)).toBeCloseTo(0.25, 3);
    expect(audioGainAt(night, 62)).toBeLessThan(0.25);
    expect(audioGainAt(night, 81)).toBeLessThan(0.11);
    expect(evaluateSequenceAt(seq, 60).activeAudio.map((clip) => clip.id)).not.toContain('bgm_night');
    expect(evaluateSequenceAt(seq, 70).activeAudio.map((clip) => clip.id)).toEqual(expect.arrayContaining(['bgm_ambient', 'bgm_night']));
    expect(clipOf('construction_caution')).toEqual(expect.objectContaining({ fromSec: 35.147, assetId: 'media/sfx_caution.mp3' }));
    // The orange lap is already circling on the caution hit (35.3 s): still purple just before, white + orange just after.
    expect(evaluateSequenceAt(seq, 35.1).ring24.pixels[5]).toEqual([140, 70, 200, 12]);
    expect(evaluateSequenceAt(seq, 35.5).ring24.pixels.filter((p) => p.every((c) => c >= 240)).length).toBeGreaterThanOrEqual(12);
    const loopCue = seq.tracks.events.find((event) => event.type === 'screen_loop_transition');
    expect(loopCue?.payload).toEqual({ from: 82.24, blackFrom: 85.74, blackUntil: 88.74, to: 92.24 });
    // Nothing heads home while the video still plays; the return starts once it is over.
    for (let t = 81.97; t <= 82.24; t += 0.05) {
      const m = evaluateSequenceAt(seq, t).motion;
      for (const v of [m.bodyYaw ?? 0, m.yawY, m.tiltZ]) expect(v).toBeCloseTo(0, 6);
    }
    expect(evaluateSequenceAt(seq, 86).motion.yawY).toBeGreaterThan(30);
    expect(evaluateSequenceAt(seq, 90).motion).toEqual(expect.objectContaining({ railX: -0.12, bodyYaw: 0, yawY: 90, tiltZ: 0 }));
    expect(evaluateSequenceAt(seq, 92.24).motion).toEqual(expect.objectContaining({ railX: -0.12, bodyYaw: 0, yawY: 90, tiltZ: 0 }));
    const litPixels = (row: number) => row.toString(2).replaceAll('0', '').length;
    for (const key of [...seq.tracks.eyes.left.keys, ...seq.tracks.eyes.right.keys]) {
      expect(key.value.every((row) => litPixels(row) <= 3)).toBe(true);
      expect(key.value.reduce((sum, row) => sum + litPixels(row), 0)).toBeLessThanOrEqual(18);
    }
    expect(motionWarnings(seq)).toEqual([]);
    expect(playbackRateAt(seq, 13.99)).toBe(0.8);
    expect(playbackRateAt(seq, 14)).toBe(1);
    expect(elapsedAtScenarioTime(seq, 14)).toBeCloseTo(17.5, 5);
    expect(elapsedAtScenarioTime(seq, seq.durationSec)).toBeCloseTo(95.74, 2);
    expect(scenarioTimeAtElapsed(seq, 17.5)).toBeCloseTo(14, 5);
  });
  it('is history independent (seek determinism) for all examples', () => {
    for (const f of examples) {
      const seq = validateSequence(ex(f));
      const times = [0, 1.37, 3, 4.2, 7.77, 9, seq.durationSec];
      const first = times.map((t) => JSON.stringify(evaluateSequenceAt(seq, t)));
      // evaluate in scrambled order, then again
      for (const t of [...times].reverse()) evaluateSequenceAt(seq, t);
      const again = times.map((t) => JSON.stringify(evaluateSequenceAt(seq, t)));
      expect(again).toEqual(first);
    }
  });
  it('sparkle is deterministic from seed (no Math.random)', () => {
    const seq = emptySequence();
    seq.tracks.ring24.effects.push({ id: 'e', type: 'sparkle', fromSec: 0, toSec: 5, seed: 7, priority: 0, blend: 'max', params: { whiteLevel: 200, density: 0.5 } });
    const a = evaluateSequenceAt(seq, 2.31).ring24.pixels, b = evaluateSequenceAt(seq, 2.31).ring24.pixels;
    expect(a).toEqual(b);
    expect(a.some((p) => p[3] > 0)).toBe(true);
  });
  it('does not mutate its input', () => {
    const seq = validateSequence(ex(examples[0]));
    const snap = JSON.stringify(seq);
    evaluateSequenceAt(seq, 4);
    expect(JSON.stringify(seq)).toBe(snap);
  });
  it('mandatory demo @3s: LED7 W=255, left eye smile, tilt +5, projector welcome.svg', () => {
    let s: LieuSequence = emptySequence();
    s = setRingPixels(s, 3, { 7: [0, 0, 0, 255] });
    s = setEyeBitmap(s, 'left', 3, EYE_PRESETS.smile);
    s = setNumeric(s, { type: 'motion', ch: 'tiltZ' }, 3, 5, 0);
    s.tracks.projector.clips.push({ id: 'p', fromSec: 3, toSec: 6, assetId: 'media/welcome.svg', visible: true });
    for (const t of [3, 0, 3]) {
      const st = evaluateSequenceAt(s, t === 0 ? 3 : t);
      expect(st.ring24.pixels[7][3]).toBe(255);
      expect(st.ring24.pixels.filter((_, i) => i !== 7).every((p) => p[3] === 0)).toBe(true);
      expect(st.eyes.left).toEqual(EYE_PRESETS.smile);
      expect(st.motion.tiltZ).toBeCloseTo(5);
      expect(st.projector.activeClips[0].assetId).toBe('media/welcome.svg');
    }
    expect(evaluateSequenceAt(s, 0).motion.tiltZ).toBeCloseTo(0);
    expect(evaluateSequenceAt(s, 0).ring24.pixels[7][3]).toBe(0);
  });
  it('right eye independent; all 24 LEDs keep RGBW', () => {
    let s = emptySequence();
    const edits: Record<number, [number, number, number, number]> = {};
    for (let i = 0; i < 24; i++) edits[i] = [i * 10, 255 - i, i, 255 - i * 10 > 0 ? 255 - i * 10 : 0];
    s = setRingPixels(s, 0, edits);
    const st = evaluateSequenceAt(s, 0);
    for (let i = 0; i < 24; i++) expect(st.ring24.pixels[i]).toEqual(edits[i]);
    s = setEyeBitmap(s, 'right', 0, EYE_PRESETS.full);
    const e = evaluateSequenceAt(s, 0).eyes;
    expect(e.right).toEqual(EYE_PRESETS.full); expect(e.left).toEqual(EYE_PRESETS.off);
  });
  it('events fire only for crossed interval', () => {
    const seq = validateSequence(ex(examples[0]));
    expect(cuesCrossed(seq, 0, 1).map((c) => c.type)).toEqual(['vehicle_arrived']);
    expect(cuesCrossed(seq, 2, 2.5)).toEqual([]);
  });
});

describe('projector clip fades', () => {
  const clip = (fromSec: number, toSec: number, assetId: string) => ({ id: assetId, fromSec, toSec, assetId, visible: true });
  const clips = [clip(1, 4, 'a'), clip(10, 13, 'b1'), clip(13, 16, 'b2')];
  it('eases a lone clip in and out instead of popping', () => {
    expect(projectorClipFade(clips, clips[0], 1)).toBe(0);
    expect(projectorClipFade(clips, clips[0], 1 + PROJECTOR_FADE_SEC / 2)).toBeCloseTo(0.5, 5);
    expect(projectorClipFade(clips, clips[0], 2.5)).toBe(1);
    expect(projectorClipFade(clips, clips[0], 4 - PROJECTOR_FADE_SEC / 2)).toBeCloseTo(0.5, 5);
  });
  it('does not dip to black between back-to-back clips', () => {
    expect(projectorClipFade(clips, clips[1], 13 - 0.01)).toBe(1);
    expect(projectorClipFade(clips, clips[2], 13)).toBe(1);
    expect(projectorClipFade(clips, clips[1], 10)).toBe(0);
    expect(projectorClipFade(clips, clips[2], 16 - 0.01)).toBeLessThan(0.1);
  });
  it('leaves an authored opacity fade alone', () => {
    expect(projectorClipFade(clips, clips[0], 1, [0.9, 1.4, 3.6, 4])).toBe(1);
    expect(projectorClipFade(clips, clips[0], 3.99, [0.9, 1.4])).toBeLessThan(0.1);
  });
});

describe('project IO', () => {
  it('round-trips JSON and zip, preserving unknown calibration', () => {
    const seq = validateSequence(ex(examples[1]));
    const proj = { schema: 'lieu.project/v1' as const, sequence: seq, rig: defaultRig(), assets: [{ assetId: 'up1', filename: 'a.wav', mime: 'audio/wav' }], calibrationStatus: UNKNOWN_CALIBRATION };
    const back: any = migrate(JSON.parse(serializeProject(proj)));
    expect(back.sequence).toEqual(seq);
    expect(back.calibrationStatus.unknowns.eyeLeftI2cAddress).toBeNull();
    const z = readZip(buildZip(proj, { up1: new Uint8Array([1, 2, 3]) }));
    expect(z.project.sequence).toEqual(seq);
    expect(Array.from(z.blobs['up1'])).toEqual([1, 2, 3]);
  });
  it('accepts every bare example and rejects bad schema', () => {
    for (const f of examples) expect(() => migrate(ex(f))).not.toThrow();
    expect(() => migrate({ schema: 'x' })).toThrow();
  });
});

describe('rig', () => {
  it('moves the preview toward the monitor as authored rail values increase', () => {
    const rig = defaultRig();
    const x = (railX: number) => computeStageMatrices({ railX, yawY: 0, tiltZ: 0 }, rig).carriage.elements[12];
    expect(x(-0.12)).toBeCloseTo(-0.12);
    expect(x(-0.04)).toBeLessThan(x(-0.12));
    expect(x(-0.14)).toBeGreaterThan(x(-0.12));
  });
  it('keeps the projector hit directly below its moving origin', () => {
    expect(downwardFloorHit([1.2, 0.5, -0.7], -1.4)).toEqual([1.2, -1.4, -0.7]);
    expect(downwardFloorHit([-2, 4, 3], -1.4)).toEqual([-2, -1.4, 3]);
    expect(downwardFloorHit([0, -2, 0], -1.4)).toBeNull();
  });
  it('mounts the projector to the body carriage, independently of yaw', () => {
    expect(defaultRig().owner[18]).toBe('carriage');
  });
  it('is recomputed from rest every call (no accumulation) and rail stays fixed', () => {
    const rig = defaultRig();
    expect(rig.owner[143]).toBe('fixedRail');
    const a = computeStageMatrices({ railX: -0.1, yawY: 30, tiltZ: 5 }, rig);
    computeStageMatrices({ railX: 0.2, yawY: -20, tiltZ: 9 }, rig);
    const b = computeStageMatrices({ railX: -0.1, yawY: 30, tiltZ: 5 }, rig);
    expect(a.tilt.elements).toEqual(b.tilt.elements);
    expect(a.fixedRail.elements).toEqual(computeStageMatrices({ railX: 0, yawY: 0, tiltZ: 0 }, rig).fixedRail.elements);
    expect(computeStageMatrices({ railX: 0, bodyYaw: 45, yawY: 0, tiltZ: 0 }, rig).carriage.elements).not.toEqual(computeStageMatrices({ railX: 0, bodyYaw: 0, yawY: 0, tiltZ: 0 }, rig).carriage.elements);
  });
  it('every config mesh node has exactly one owner', () => {
    const rig = defaultRig();
    expect(Object.keys(rig.owner).length).toBe(61);
  });
  it('flags preview-limit violations', () => {
    let s = emptySequence();
    s = setNumeric(s, { type: 'motion', ch: 'yawY' }, 0, 0, 0);
    s = setNumeric(s, { type: 'motion', ch: 'yawY' }, 0.5, 90, 0);
    expect(motionWarnings(s).some((w) => w.ch === 'yawY')).toBe(true);
  });
});

describe('tilt limit', () => {
  it('clamps tilt to +/-15 deg even if keys exceed it', () => {
    let s = emptySequence();
    s = setNumeric(s, { type: 'motion', ch: 'tiltZ' }, 0, 40, 0);
    s = setNumeric(s, { type: 'motion', ch: 'tiltZ' }, 2, -40, 0);
    expect(evaluateSequenceAt(s, 0).motion.tiltZ).toBe(15);
    expect(evaluateSequenceAt(s, 2).motion.tiltZ).toBe(-15);
  });
});
