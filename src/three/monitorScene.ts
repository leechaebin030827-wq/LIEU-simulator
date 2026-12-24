import type { SceneCaption, TvCopy } from './screenOut';

/**
 * Cue-driven screen video ('screen_video' cue, payload {clips:[{src, from, dur, accel, decel}]}), treated like the wheels of the car: the clip
 * covers its whole length in `dur` scenario seconds, speeding up from rest over `accel` s (0 = already moving), cruising, and braking to a
 * smooth stop over `decel` s exactly on its last frame. It holds the last frame until the next clip and shows the first frame before the
 * first one. A reversed clip is just a pre-reversed file. Everything is a function of scenario time, so pause/scrub/loop show the same frame.
 */
export type ScreenClip = { src: string; from: number; dur: number; accel?: number; decel?: number; hold?: 'first' | 'last' };
/** playback position (s) and speed (video-s per scenario-s) of a clip of length D at local time s */
export function clipState(c: ScreenClip, D: number, s: number): { pos: number; v: number } {
  const T = Math.max(0.1, c.dur), a = Math.min(c.accel ?? 0, T / 2), d = Math.min(c.decel ?? 0, T / 2);
  if (s <= 0) return { pos: 0, v: 0 };
  if (s >= T) return { pos: D, v: 0 };
  const vc = D / (T - a / 2 - d / 2);
  if (a > 0 && s < a) return { pos: (vc * s * s) / (2 * a), v: (vc * s) / a };
  if (s < T - d) return { pos: (vc * a) / 2 + vc * (s - a), v: vc };
  const r = T - s;
  return { pos: D - (vc * r * r) / (2 * d), v: (vc * r) / d };
}

export function sceneCaption(events: { type: string; tSec: number; payload?: unknown }[], t: number): SceneCaption | null {
  const scenes = events.filter((e) => e.type === 'scene').sort((a, b) => a.tSec - b.tSec);
  let idx = -1;
  scenes.forEach((e, i) => { if (e.tSec <= t + 1e-6) idx = i; });
  if (idx < 0) return null;
  const p = scenes[idx].payload as { title?: string; desc?: string; tv?: TvCopy } | undefined;
  if (!p?.title) return null;
  return { title: p.title, desc: p.desc, tv: p.tv, idx, total: scenes.length, age: t - scenes[idx].tSec, remain: idx + 1 < scenes.length ? scenes[idx + 1].tSec - t : 1e9,
    prev: idx > 0 ? (() => { const q = scenes[idx - 1].payload as { title?: string; desc?: string; tv?: TvCopy } | undefined; return { tv: q?.tv, title: q?.title ?? '', desc: q?.desc }; })() : undefined };
}


export function loopBlack(payload: unknown, t: number) {
  const p = payload as { from: number; mid?: number; blackFrom?: number; blackUntil?: number; to: number };
  const blackFrom = p.blackFrom ?? p.mid ?? p.from;
  const blackUntil = p.blackUntil ?? p.mid ?? blackFrom;
  const ease = (u: number) => { const x = Math.max(0, Math.min(1, u)); return x * x * (3 - 2 * x); };
  return t < p.from || t > p.to ? 0
    : t <= blackFrom ? ease((t - p.from) / Math.max(1e-6, blackFrom - p.from))
      : t <= blackUntil ? 1
        : 1 - ease((t - blackUntil) / Math.max(1e-6, p.to - blackUntil));
}
