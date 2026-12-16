import { audioGainAt } from '../engine/evaluate';
import type { LieuSequence } from '../engine/types';
import { elapsedAtScenarioTime, playbackRateAt, playbackRateBreaks, scenarioTimeAtElapsed } from './playbackRate';

/** WebAudio scheduler. Not part of the pure evaluator: it only follows the single transport clock. */
let ctx: AudioContext | null = null;
const buffers = new Map<string, Promise<AudioBuffer | null>>();
let active: { src: AudioBufferSourceNode; gain: GainNode; pan: StereoPannerNode; clipId: string; assetId: string }[] = [];
let token = 0;
/** Why an asset could not be played (fetch or decode failed), by URL; shown in the Sound tab. */
const loadErrors = new Map<string, string>();

export function unlockAudio() {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
  } catch { /* audio unavailable */ }
}

function load(url: string): Promise<AudioBuffer | null> {
  let p = buffers.get(url);
  if (!p) {
    p = fetch(url).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); }).then((b) => ctx!.decodeAudioData(b))
      .then((buf) => { loadErrors.delete(url); return buf; })
      .catch((e: unknown) => { loadErrors.set(url, String(e)); return null; });
    buffers.set(url, p);
  }
  return p;
}

/** What the sound engine is doing right now, for the Sound tab: the context, and every source that is scheduled with its live gain. */
export type AudioDiagnostics = {
  context: 'none' | AudioContextState; sampleRate: number | null; outputDevice: string;
  sources: { clipId: string; assetId: string; gain: number; loop: boolean }[];
  errors: { url: string; error: string }[];
};
export function audioDiagnostics(): AudioDiagnostics {
  const sink = ctx ? (ctx as AudioContext & { sinkId?: string | { type: string } }).sinkId : undefined;
  return {
    context: ctx ? ctx.state : 'none',
    sampleRate: ctx?.sampleRate ?? null,
    outputDevice: sink == null ? '시스템 기본 장치' : typeof sink === 'string' ? (sink || '시스템 기본 장치') : sink.type,
    sources: active.map((a) => ({ clipId: a.clipId, assetId: a.assetId, gain: a.gain.gain.value, loop: a.src.loop })),
    errors: [...loadErrors].map(([url, error]) => ({ url, error })),
  };
}

/** A short beep through the same context and output as the show, to tell "no sound at all" from "this clip is silent". */
export function playTestTone(seconds = 0.6) {
  unlockAudio();
  if (!ctx) return;
  const osc = ctx.createOscillator(), g = ctx.createGain();
  osc.frequency.value = 660; g.gain.value = 0.2;
  osc.connect(g).connect(ctx.destination);
  const t0 = ctx.currentTime + 0.02;
  g.gain.setValueAtTime(0.2, t0); g.gain.linearRampToValueAtTime(0, t0 + seconds);
  osc.start(t0); osc.stop(t0 + seconds);
}

let audition: AudioBufferSourceNode | null = null;
/** Plays one asset alone (from `offsetSec`, at `gain`) outside the timeline, so a clip can be checked by ear; stops anything auditioned before. */
export async function auditionAsset(url: string, gain = 0.5, offsetSec = 0, seconds = 6): Promise<string | null> {
  unlockAudio();
  stopAudition();
  if (!ctx) return 'AudioContext를 만들 수 없음';
  const buf = await load(url);
  if (!buf) return loadErrors.get(url) ?? '불러오기 실패';
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = buf; g.gain.value = gain;
  src.connect(g).connect(ctx.destination);
  src.start(ctx.currentTime + 0.02, Math.min(offsetSec, Math.max(0, buf.duration - 0.1)));
  src.stop(ctx.currentTime + 0.02 + seconds);
  src.onended = () => { src.disconnect(); g.disconnect(); if (audition === src) audition = null; };
  audition = src;
  return null;
}
export function stopAudition() { try { audition?.stop(); } catch { /* already stopped */ } audition = null; }

export function stopAudio() {
  token++;
  for (const a of active) { try { a.src.stop(); } catch { /* already stopped */ } a.src.disconnect(); a.gain.disconnect(); a.pan.disconnect(); }
  active = [];
}

/**
 * Stop everything and (if playing) schedule clips from transport time tSec. The scenario's own
 * speed can change while it plays (08 boards at 0.8x until drive start), so scenario times are
 * turned into wall-clock times with the playback-rate map, never with one fixed speed: otherwise
 * a clip scheduled before the change lands late (or a long one drifts) after it.
 */
export async function syncAudio(seq: LieuSequence, tSec: number, playing: boolean, urlOf: (id: string) => string | undefined) {
  stopAudio();
  if (!playing || !ctx) return;
  const my = token, startedAt = performance.now();
  const clips = seq.tracks.audio.filter((c) => c.toSec > tSec);
  const urls = new Set(clips.map((c) => urlOf(c.assetId)).filter((url): url is string => !!url));
  // Retain only media needed by this sequence, instead of every scenario ever opened.
  for (const url of buffers.keys()) if (!urls.has(url)) buffers.delete(url);
  const loaded = await Promise.all([...urls].map(async (url) => [url, await load(url)] as const));
  if (my !== token || !ctx) return;
  const decoded = new Map(loaded);
  const startCtx = ctx.currentTime + 0.03;
  // Wall-clock seconds from scenario time 0 (identity for scenarios that play at 1x throughout).
  const real = (t: number) => elapsedAtScenarioTime(seq, t);
  // Decoding can take seconds on first play. Skip that elapsed media, rather than
  // starting stale audio at a past AudioContext timestamp after the video advanced.
  const lateSec = (performance.now() - startedAt) / 1000 + 0.03;
  const currentT = scenarioTimeAtElapsed(seq, real(tSec) + lateSec);
  const breaks = playbackRateBreaks(seq);
  for (const c of clips) {
    const url = urlOf(c.assetId), buf = url ? decoded.get(url) : null;
    if (!buf || c.toSec <= currentT) continue;
    const from = Math.max(c.fromSec, currentT);
    const at = startCtx + real(from) - real(currentT);
    // A native-pitch clip plays one media second per wall-clock second; any other clip plays one
    // media second per scenario second (pitched with the scenario speed).
    let off = c.mediaOffsetSec + (c.nativeRate ? real(from) - real(c.fromSec) : from - c.fromSec);
    if (c.loop && buf.duration > 0) off %= buf.duration;
    if (!c.loop && off >= buf.duration) continue;
    const src = ctx.createBufferSource(); src.buffer = buf; src.loop = c.loop;
    src.playbackRate.value = c.nativeRate ? 1 : playbackRateAt(seq, from);
    if (!c.nativeRate) for (const b of breaks) if (b > from && b < c.toSec) src.playbackRate.setValueAtTime(playbackRateAt(seq, b), at + real(b) - real(from));
    const g = ctx.createGain(); g.gain.value = 0;
    const pan = ctx.createStereoPanner();
    src.connect(g).connect(pan).connect(ctx.destination);
    g.gain.setValueAtTime(audioGainAt(c, from), at);
    for (let tt = from; tt <= c.toSec; tt += 0.025) g.gain.linearRampToValueAtTime(audioGainAt(c, tt), at + real(tt) - real(from));
    if (c.panTrack?.keys.length) pan.pan.value = Math.max(-1, Math.min(1, c.panTrack.keys[0].value));
    const entry = { src, gain: g, pan, clipId: c.id, assetId: c.assetId };
    src.onended = () => {
      src.disconnect(); g.disconnect(); pan.disconnect();
      active = active.filter((a) => a !== entry);
    };
    // The stop time is given in wall-clock terms (a pitched clip's buffer time differs from it).
    src.start(at, off);
    src.stop(at + real(c.toSec) - real(from));
    active.push(entry);
  }
}
