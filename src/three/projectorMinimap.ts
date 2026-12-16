import { assetKind, useStore } from '../store';
import type { DesiredState } from '../engine/types';
import { projectorMissing } from '../runtime/outputStatus';
import { stillImageUrl } from '../runtime/svgStill';

/**
 * The projector picture for the TV's top-right "minimap" while no projector is connected:
 * the clip the projector would show right now, upright (no installation or clip rotation).
 */
export type ProjectorMinimap = { src: CanvasImageSource | null; w: number; h: number; opacity: number; brightness: number };
const EMPTY: ProjectorMinimap = { src: null, w: 16, h: 10, opacity: 0, brightness: 1 };

type Media = { el: HTMLImageElement | HTMLVideoElement; ready: boolean; w: number; h: number };
const cache = new Map<string, Media>();

function media(url: string, mime: string): Media | null {
  const hit = cache.get(url);
  if (hit) return hit;
  const kind = assetKind(mime);
  if (kind === 'video') {
    const v = document.createElement('video');
    const m: Media = { el: v, ready: false, w: 16, h: 9 };
    v.src = url; v.loop = true; v.muted = true; v.playsInline = true;
    v.onloadeddata = () => { m.ready = true; m.w = v.videoWidth || 16; m.h = v.videoHeight || 9; };
    cache.set(url, m); return m;
  }
  if (kind === 'image') {
    const img = new Image();
    const m: Media = { el: img, ready: false, w: 1, h: 1 };
    // SVG without intrinsic size reports 0: treat it as square.
    img.onload = () => { m.ready = true; m.w = img.naturalWidth || 1024; m.h = img.naturalHeight || 1024; };
    // The TV draws this image to a canvas, where an animated SVG renders its time-0 frame (blank): use the still version.
    void stillImageUrl(url, mime).then((still) => { img.src = still; });
    cache.set(url, m); return m;
  }
  return null;
}

export function projectorMinimap(st: DesiredState, playing: boolean): ProjectorMinimap | null {
  if (!projectorMissing()) return null;
  const p = st.projector;
  const clip = p.activeClips[p.activeClips.length - 1];
  if (!clip || p.opacity <= 0.001) return EMPTY; // the box stays, saying nothing is projected
  const s = useStore.getState();
  const a = s.assets[clip.assetId];
  const mime = a?.mime ?? (clip.assetId.endsWith('.svg') ? 'image/svg+xml' : /\.(mp4|webm|mov)$/.test(clip.assetId) ? 'video/mp4' : 'image/png');
  const url = a?.url ?? `${import.meta.env.BASE_URL}examples/${clip.assetId}`;
  const m = media(url, mime);
  if (!m || !m.ready) return EMPTY;
  if (m.el instanceof HTMLVideoElement) {
    const v = m.el, dur = v.duration || 1e9;
    const mt = Math.max(0, st.tSec - clip.fromSec + (clip.mediaOffsetSec ?? 0));
    const target = clip.loopMedia !== false ? mt % dur : Math.min(mt, dur);
    if (Math.abs(v.currentTime - target) > 0.5) v.currentTime = target;
    if (playing && v.paused) void v.play().catch(() => undefined);
    if (!playing && !v.paused) v.pause();
  }
  return { src: m.el, w: m.w, h: m.h, opacity: Math.min(1, p.opacity), brightness: Math.min(2, p.brightness) };
}
