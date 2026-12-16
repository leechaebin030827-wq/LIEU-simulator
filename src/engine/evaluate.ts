import type { AudioClip, Cue, DesiredState, EffectClip, EyeRows8, LieuSequence, ProjectorClip, Rgbw, RingFrame } from './types';
import { BLACK, LED_COUNT } from './types';
import { clamp, evalHold, evalNumeric, evalRingFrame, smoothstep01 } from './interp';
import { blendInto, effectPixel, resolveParams } from './effects';
import { TILT_LIMIT_DEG } from './rigDefaults';

const EMPTY_EYE: EyeRows8 = [0, 0, 0, 0, 0, 0, 0, 0];
const DARK_FRAME: RingFrame = Array.from({ length: LED_COUNT }, () => BLACK);

/** Base frames interpolated only (no overrides / effects). Used by editors to key edits. */
export function evalBaseFrame(seq: LieuSequence, t: number): RingFrame {
  return evalRingFrame(seq.tracks.ring24.baseFrames.keys, t) ?? DARK_FRAME;
}

/**
 * PURE. Same (sequence, tSec) -> same DesiredState regardless of history.
 * No Math.random, no Date, no I/O. Events/audio scheduling live outside.
 */
export function evaluateSequenceAt(seq: LieuSequence, tSec: number): DesiredState {
  const t = tSec;
  const { motion, ring24, eyes, projector, audio } = seq.tracks;

  // --- Ring: base -> per-pixel channel overrides -> effects (priority asc) -> clamp
  const base = evalBaseFrame(seq, t);
  const px: number[][] = base.map((p) => [p[0], p[1], p[2], p[3]]);
  const ov = ring24.pixelChannelOverrides;
  if (ov) {
    for (const [key, ch] of Object.entries(ov)) {
      const i = Number(key);
      if (!(i >= 0 && i < LED_COUNT)) continue;
      (['r', 'g', 'b', 'w'] as const).forEach((c, ci) => {
        const tr = ch[c];
        if (tr && tr.keys.length) px[i][ci] = evalNumeric(tr, t, px[i][ci]);
      });
    }
  }
  // Effects on the same layer (priority + blend) that end and start at the same
  // moment cross-fade over a window centred on that boundary: every clip ending
  // there is mixed into every clip starting there. The half-width is the clips'
  // fadeOutSec / fadeInSec params (default FADE), at most half of any clip.
  // Edges that do not join another clip fade the clip in / out over fadeInSec /
  // fadeOutSec instead. Without this an effect cuts in or out in one frame.
  const FADE = 0.18;
  const fx = ring24.effects;
  const fadeParam = (e: EffectClip, k: 'fadeInSec' | 'fadeOutSec') => (typeof e.params?.[k] === 'number' ? Math.max(0, e.params[k] as number) : 0);
  const sameLayer = (a: EffectClip, b: EffectClip) => a.priority === b.priority && a.blend === b.blend;
  type Join = { at: number; ending: number[]; starting: number[]; half: number; layer: EffectClip; first: number };
  const joins: Join[] = [];
  fx.forEach((a, ai) => fx.forEach((b, bi) => {
    if (ai === bi || Math.abs(a.toSec - b.fromSec) >= 1e-6 || !sameLayer(a, b)) return;
    let j = joins.find((x) => Math.abs(x.at - a.toSec) < 1e-6 && sameLayer(x.layer, a));
    if (!j) { j = { at: a.toSec, ending: [], starting: [], half: Infinity, layer: a, first: Math.min(ai, bi) }; joins.push(j); }
    if (!j.ending.includes(ai)) j.ending.push(ai);
    if (!j.starting.includes(bi)) j.starting.push(bi);
    j.first = Math.min(j.first, ai, bi);
  }));
  for (const j of joins) {
    const wanted = Math.max(FADE, Math.min(...j.ending.map((i) => fadeParam(fx[i], 'fadeOutSec')), ...j.starting.map((i) => fadeParam(fx[i], 'fadeInSec'))));
    j.half = Math.min(wanted, ...[...j.ending, ...j.starting].map((i) => (fx[i].toSec - fx[i].fromSec) / 2));
  }
  const activeJoins = joins.filter((j) => Math.abs(t - j.at) < j.half);
  const inJoin = new Set(activeJoins.flatMap((j) => [...j.ending, ...j.starting]));
  const startJoined = (i: number) => joins.some((j) => j.starting.includes(i));
  const endJoined = (i: number) => joins.some((j) => j.ending.includes(i));
  // The ring turns with the head (body + yaw). LED i sits at -15*i deg at rest, so in room terms
  // it is at index i - heading/15; worldLock effects are drawn in that room frame and stay put
  // (or keep flowing their own way) whatever the head does.
  const heading = (motion.bodyYaw?.keys.length ? evalNumeric(motion.bodyYaw, t, 0) : 0) + evalNumeric(motion.yawY, t, 0);
  const worldShift = heading / (360 / LED_COUNT);
  /** One clip at time t (allowed past its own ends inside a cross-fade), cover scaled by k. */
  const contribution = (e: EffectClip, i: number, params: ReturnType<typeof resolveParams>, k: number) => {
    const c = effectPixel(e, params, t - e.fromSec, params.worldLock === true ? i - worldShift : i);
    return { rgbw: c.rgbw, cover: c.cover * k };
  };
  type Item = { priority: number; order: number; apply: () => void };
  const items: Item[] = [];
  fx.forEach((e, idx) => {
    if (inJoin.has(idx) || t < e.fromSec || t >= e.toSec) return;
    const fi = startJoined(idx) ? 0 : fadeParam(e, 'fadeInSec'), fo = endJoined(idx) ? 0 : fadeParam(e, 'fadeOutSec');
    const k = (fi > 0 ? smoothstep01(clamp((t - e.fromSec) / fi, 0, 1)) : 1) * (fo > 0 ? smoothstep01(clamp((e.toSec - t) / fo, 0, 1)) : 1);
    if (k <= 0) return;
    items.push({ priority: e.priority, order: idx, apply: () => {
      const params = resolveParams(e, t);
      for (let i = 0; i < LED_COUNT; i++) blendInto(px[i], contribution(e, i, params, k), e.blend);
    } });
  });
  for (const j of activeJoins) {
    items.push({ priority: j.layer.priority, order: j.first, apply: () => {
      const mix = smoothstep01(clamp((t - (j.at - j.half)) / (2 * j.half), 0, 1));
      const side = (ids: number[]) => {
        const out = Array.from({ length: LED_COUNT }, () => [0, 0, 0, 0]);
        for (const id of ids) {
          const params = resolveParams(fx[id], t);
          for (let i = 0; i < LED_COUNT; i++) blendInto(out[i], contribution(fx[id], i, params, 1), fx[id].blend);
        }
        return out;
      };
      const a = side(j.ending), b = side(j.starting);
      for (let i = 0; i < LED_COUNT; i++) {
        blendInto(px[i], { rgbw: [0, 1, 2, 3].map((ch) => a[i][ch] + (b[i][ch] - a[i][ch]) * mix) as unknown as Rgbw, cover: 1 }, j.layer.blend);
      }
    } });
  }
  items.sort((a, b) => a.priority - b.priority || a.order - b.order).forEach((item) => item.apply());
  const pixels: RingFrame = px.map((p) => [0, 1, 2, 3].map((c) => clamp(Math.round(p[c]), 0, 255)) as unknown as Rgbw);

  // --- Eyes (hold)
  const left = evalHold(eyes.left.keys, t) ?? EMPTY_EYE;
  const right = evalHold(eyes.right.keys, t) ?? EMPTY_EYE;
  const shared = clamp(evalNumeric(eyes.intensity, t, 1), 0, 1);
  const leftIntensity = eyes.leftIntensity?.keys.length ? clamp(evalNumeric(eyes.leftIntensity, t, shared), 0, 1) : shared;
  const rightIntensity = eyes.rightIntensity?.keys.length ? clamp(evalNumeric(eyes.rightIntensity, t, shared), 0, 1) : shared;

  // --- Projector
  const pp = projector.properties;
  const activeClips: ProjectorClip[] = projector.clips.filter((c) => c.visible && t >= c.fromSec && t < c.toSec);
  const extra: Record<string, number> = {};
  for (const k of ['opticalOriginXm', 'opticalOriginYm', 'opticalOriginZm',
    'floorHeightYm', 'projectedWidthM', 'focusBlur', 'keystoneTop', 'keystoneBottom'] as const) {
    const tr = pp[k];
    if (tr && tr.keys.length) extra[k] = evalNumeric(tr, t, 0);
  }

  const activeAudio: AudioClip[] = audio.filter((c) => t >= c.fromSec && t < c.toSec);

  return {
    tSec: t,
    motion: {
      railX: evalNumeric(motion.railX, t, 0),
      bodyYaw: motion.bodyYaw?.keys.length ? evalNumeric(motion.bodyYaw, t, 0) : 0,
      yawY: evalNumeric(motion.yawY, t, 0),
      tiltZ: clamp(evalNumeric(motion.tiltZ, t, 0), -TILT_LIMIT_DEG, TILT_LIMIT_DEG),
      ...(motion.liftY?.keys.length ? { liftY: evalNumeric(motion.liftY, t, 0) } : {}),
    },
    ring24: { pixels, brightness: clamp(evalNumeric(ring24.brightness, t, 1), 0, 1) },
    eyes: { left, right, intensity: shared, leftIntensity, rightIntensity },
    projector: {
      activeClips,
      opacity: clamp(evalNumeric(pp.opacity, t, 1), 0, 1) * projectorClipFade(projector.clips, activeClips[activeClips.length - 1], t, pp.opacity.keys.map((k) => k.tSec)),
      brightness: Math.max(0, evalNumeric(pp.brightness, t, 1)),
      rotationDeg: evalNumeric(pp.rotationDeg, t, 0),
      scale: Math.max(0.01, evalNumeric(pp.scale, t, 1)),
      offsetXm: evalNumeric(pp.offsetXm, t, 0),
      offsetZm: evalNumeric(pp.offsetZm, t, 0),
      extraProperties: extra,
    },
    activeAudio,
  };
}

/** Projector clips ease in and out over this long instead of popping on and off. */
export const PROJECTOR_FADE_SEC = 0.45;

/**
 * Fade factor of the shown projector clip at t (0..1). A side does not fade when it touches another
 * visible clip (back-to-back steps such as detour 1 -> 2 -> 3: the picture switches without dipping
 * to black) or when the opacity track already has an authored fade there (a key within
 * 2 x PROJECTOR_FADE_SEC of that edge). Pure.
 */
export function projectorClipFade(clips: ProjectorClip[], clip: ProjectorClip | undefined, t: number, opacityKeyTimes: number[] = []): number {
  if (!clip) return 1;
  const touches = (sec: number, isStart: boolean) => clips.some((c) => c !== clip && c.visible && Math.abs((isStart ? c.toSec : c.fromSec) - sec) < 1e-3);
  const authored = (sec: number) => opacityKeyTimes.some((k) => Math.abs(k - sec) <= 2 * PROJECTOR_FADE_SEC);
  const len = Math.max(1e-3, Math.min(PROJECTOR_FADE_SEC, (clip.toSec - clip.fromSec) / 3));
  const ease = (x: number) => { const u = clamp(x, 0, 1); return u * u * (3 - 2 * u); };
  const fadeIn = touches(clip.fromSec, true) || authored(clip.fromSec) ? 1 : ease((t - clip.fromSec) / len);
  const fadeOut = touches(clip.toSec, false) || authored(clip.toSec) ? 1 : ease((clip.toSec - t) / len);
  return Math.min(fadeIn, fadeOut);
}

/** Audio gain of a clip at absolute time t (fades + gainTrack). Pure. */
export function audioGainAt(c: AudioClip, t: number): number {
  const rel = t - c.fromSec, left = c.toSec - t;
  let g = c.gain;
  if (c.gainTrack?.keys.length) g *= evalNumeric(c.gainTrack, t, 1);
  if (c.fadeInSec > 0) g *= clamp(rel / c.fadeInSec, 0, 1);
  if (c.fadeOutSec > 0) g *= clamp(left / c.fadeOutSec, 0, 1);
  return Math.max(0, g);
}

/** Cues in the half-open interval (prev, cur]; handles loop wrap when cur < prev. */
export function cuesCrossed(seq: LieuSequence, prev: number, cur: number): Cue[] {
  const ev = seq.tracks.events;
  if (cur >= prev) return ev.filter((c) => c.tSec > prev && c.tSec <= cur);
  return ev.filter((c) => c.tSec > prev || c.tSec <= cur);
}
