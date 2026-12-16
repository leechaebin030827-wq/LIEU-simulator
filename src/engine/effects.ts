import type { EffectClip, LedBlend, Rgbw } from './types';
import { LED_COUNT, BLACK } from './types';
import { clamp, evalNumeric } from './interp';

/** Integer hash -> [0,1). Deterministic: the ONLY randomness source used by effects. */
export function hash01(a: number, b: number, c: number): number {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca6b) ^ Math.imul(c | 0, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16; h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export type Contribution = { rgbw: Rgbw; cover: number };
const NONE: Contribution = { rgbw: BLACK, cover: 0 };
type Params = Record<string, number | string | boolean | number[]>;

const num = (p: Params, k: string, d: number): number => (typeof p[k] === 'number' ? (p[k] as number) : d);
function color(p: Params, k: string): Rgbw | null {
  const v = p[k];
  if (Array.isArray(v) && v.length >= 3) return [v[0], v[1], v[2], v[3] ?? 0];
  return null;
}
/** Peak color: explicit `color` [r,g,b,w] or a warm-white default built from whiteLevel/warmth. */
function peak(p: Params): Rgbw {
  const c = color(p, 'color');
  if (c) return c;
  const w = num(p, 'whiteLevel', 60), warm = num(p, 'warmth', 0);
  return [warm * w, warm * w * 0.5, 0, w];
}
const smooth01 = (u: number) => u * u * (3 - 2 * u);
const scale = (c: Rgbw, k: number): Rgbw => [c[0] * k, c[1] * k, c[2] * k, c[3] * k];
const circDist = (a: number, b: number) => { const d = Math.abs(a - b) % LED_COUNT; return Math.min(d, LED_COUNT - d); };

/** Resolve numeric params at time t, overlaying parameterTracks. */
export function resolveParams(clip: EffectClip, t: number): Params {
  const out: Params = { ...clip.params };
  if (clip.parameterTracks) for (const [k, tr] of Object.entries(clip.parameterTracks)) out[k] = evalNumeric(tr, t, num(clip.params, k, 0));
  return out;
}

/** Pure per-pixel effect. rel = seconds since clip start. */
export function effectPixel(clip: EffectClip, p: Params, rel: number, i: number): Contribution {
  const dur = Math.max(1e-6, clip.toSec - clip.fromSec);
  const pk = peak(p);
  switch (clip.type) {
    case 'solid': return { rgbw: pk, cover: 1 };
    case 'breathe': {
      const f = num(p, 'speedHz', 0.5);
      const lo = clamp(num(p, 'floor', 0), 0, 1); // lowest point of the breath (0 = fully dark)
      const k = lo + (1 - lo) * (0.5 - 0.5 * Math.cos(2 * Math.PI * f * rel + num(p, 'phase', 0)));
      return { rgbw: scale(pk, k), cover: 1 };
    }
    case 'pulse': {
      const period = Math.max(1e-3, num(p, 'periodSec', 1));
      const k = 0.5 - 0.5 * Math.cos((2 * Math.PI * rel) / period + num(p, 'phase', 0));
      return { rgbw: scale(pk, k), cover: 1 };
    }
    case 'chase': {
      const dir = num(p, 'direction', 1) >= 0 ? 1 : -1;
      const head = (((dir * num(p, 'speedHz', 0.5) * rel * LED_COUNT + num(p, 'phase', 0)) % LED_COUNT) + LED_COUNT) % LED_COUNT;
      const width = Math.max(0.5, num(p, 'width', 4));
      // core: LEDs within this distance of the head stay fully lit; the falloff starts past it.
      const k = clamp(1 - Math.max(0, circDist(i, head) - num(p, 'core', 0)) / width, 0, 1);
      // With colorB the head runs over a ring lit in colorB instead of over dark.
      const b = color(p, 'colorB');
      if (b) return { rgbw: [0, 1, 2, 3].map((c) => b[c] + (pk[c] - b[c]) * k) as unknown as Rgbw, cover: 1 };
      return k > 0 ? { rgbw: scale(pk, k), cover: 1 } : NONE;
    }
    case 'wave': {
      const dir = num(p, 'direction', 1) >= 0 ? 1 : -1;
      const wl = Math.max(1, num(p, 'width', 8));
      const s = Math.sin(2 * Math.PI * (i / wl - dir * num(p, 'speedHz', 0.5) * rel) + num(p, 'phase', 0));
      // sharpness > 1 squares the wave off into stripes with short soft edges (1 = plain sine);
      // bias > 0 shifts the balance so `color` holds for longer and `colorB` (or dark) is shorter.
      const k = clamp(0.5 + num(p, 'bias', 0) + 0.5 * s * Math.max(1, num(p, 'sharpness', 1)), 0, 1);
      // With colorB the wave travels between two colours instead of between colour and dark.
      const b = color(p, 'colorB');
      // mixGamma < 1 keeps the blend nearer `color` for longer (a bright colorB such as full white
      // otherwise dominates every in-between step and `color` seems to flash by).
      const m = k ** Math.max(0.05, num(p, 'mixGamma', 1));
      if (b) return { rgbw: [0, 1, 2, 3].map((c) => b[c] + (pk[c] - b[c]) * m) as unknown as Rgbw, cover: 1 };
      return { rgbw: scale(pk, k), cover: 1 };
    }
    case 'comet': {
      // Bright head with a long tail fading behind it (count heads evenly spaced). The head runs
      // at speedHz laps/s from `pos` (LED units, usually a parameter track) in `direction`; the
      // tail blends from `color` at the head to `colorB` and out into whatever is underneath
      // (cover falls with the tail), and `lead` LEDs ahead of the head soften its front edge.
      const dir = num(p, 'direction', 1) >= 0 ? 1 : -1;
      const count = Math.max(1, Math.round(num(p, 'count', 1)));
      const tail = Math.max(0.5, num(p, 'tail', 8)), lead = Math.max(0.25, num(p, 'lead', 1.5));
      const pos = num(p, 'pos', 0) + dir * num(p, 'speedHz', 0) * rel * LED_COUNT;
      let k = 0;
      for (let c = 0; c < count; c++) {
        const behind = ((((pos + (c * LED_COUNT) / count - i) * dir) % LED_COUNT) + LED_COUNT) % LED_COUNT;
        const ahead = LED_COUNT - behind;
        k = Math.max(k, behind <= tail ? (1 - behind / tail) ** num(p, 'tailCurve', 1.6) : ahead <= lead ? smooth01(1 - ahead / lead) : 0);
      }
      if (k <= 0) return NONE;
      const b = color(p, 'colorB') ?? pk;
      return { rgbw: [0, 1, 2, 3].map((c) => b[c] + (pk[c] - b[c]) * k) as unknown as Rgbw, cover: k };
    }
    case 'sparkle': {
      const rate = Math.max(0.1, num(p, 'rateHz', 6)), density = clamp(num(p, 'density', 0.25), 0, 1);
      // Each LED runs on its own offset clock, so the sparkles overlap and flow instead of
      // all flashing on the same beat.
      const phase = rel * rate + hash01(clip.seed, i, -1);
      const slot = Math.floor(phase), frac = phase - slot;
      if (hash01(clip.seed, i, slot) > density) return NONE;
      const k = Math.sin(Math.PI * frac) ** 2; // swells up and back down inside the slot, no hard switch-on
      return { rgbw: scale(pk, k), cover: 1 };
    }
    case 'gradient': {
      const a = color(p, 'colorA') ?? [0, 0, 0, 0], b = color(p, 'colorB') ?? pk;
      const u = i / (LED_COUNT - 1);
      return { rgbw: [0, 1, 2, 3].map((c) => a[c] + (b[c] - a[c]) * u) as unknown as Rgbw, cover: 1 };
    }
    case 'progress': {
      const frac = clamp(typeof p.fraction === 'number' ? (p.fraction as number) : rel / dur, 0, 1);
      const lit = frac * LED_COUNT;
      const k = clamp(lit - i, 0, 1);
      return k > 0 ? { rgbw: scale(pk, k), cover: 1 } : NONE;
    }
    default: return NONE;
  }
}

export function blendInto(dst: number[], c: Contribution, mode: LedBlend) {
  for (let ch = 0; ch < 4; ch++) {
    const v = c.rgbw[ch];
    if (mode === 'replace') dst[ch] = dst[ch] + (v - dst[ch]) * c.cover;
    else if (mode === 'add') dst[ch] = dst[ch] + v * c.cover;
    else dst[ch] = Math.max(dst[ch], v * c.cover);
  }
}
