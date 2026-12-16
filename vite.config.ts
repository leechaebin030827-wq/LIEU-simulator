import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdirSync, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import { EMOTIONS, DEFAULT_EXPORT, buildEmotionTimeline, renderGrayFrame } from './src/engine/emotions.ts';

/** Dev-only: renders the eye emotions to a 2:1 black & white mp4 (needs ffmpeg on PATH) and saves a copy in exports/. */
const exportEmotions = (): Plugin => ({
  name: 'export-emotions',
  configureServer(server) {
    server.middlewares.use('/__export-emotions', (req, res) => {
      if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return; }
      let body = '';
      req.on('data', (c) => { if (body.length > 1_000_000) return; body += c; });
      req.on('end', () => {
        try {
          if (body.length > 1_000_000) throw new Error('request too large');
          const q = JSON.parse(body || '{}') as { ids?: string[]; fps?: number; minSec?: number; gapSec?: number; width?: number };
          for (const [key, lo, hi] of [['fps', 1, 60], ['minSec', 0, 60], ['gapSec', 0, 10], ['width', 32, 3840]] as const) {
            const value = q[key];
            if (value !== undefined && (!Number.isFinite(value) || value < lo || value > hi)) throw new Error(`invalid ${key}`);
          }
          if (q.ids && (!Array.isArray(q.ids) || q.ids.length > EMOTIONS.length)) throw new Error('invalid emotion list');
          const list = (q.ids?.length ? q.ids.map((id) => EMOTIONS.find((e) => e.id === id)).filter((e) => !!e) : EMOTIONS) as typeof EMOTIONS;
          if (!list.length) { res.statusCode = 400; res.end('no emotions'); return; }
          const o = { ...DEFAULT_EXPORT, ...(q.fps ? { fps: q.fps } : {}), ...(q.minSec !== undefined ? { minSec: q.minSec } : {}), ...(q.gapSec !== undefined ? { gapSec: q.gapSec } : {}) };
          const W = Math.max(32, Math.min(3840, Math.round((q.width ?? 1280) / 16) * 16)), H = W / 2;
          mkdirSync('exports', { recursive: true });
          const name = list.length === EMOTIONS.length ? 'all' : list.map((e) => e.id).join('+');
          const out = `exports/lieu_eyes_${name}_${W}x${H}.mp4`;
          const ff = spawn('ffmpeg', ['-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-r', String(o.fps), '-i', '-',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', '-preset', 'medium', '-movflags', '+faststart', out], { stdio: ['pipe', 'ignore', 'pipe'] });
          let err = '';
          ff.stderr.on('data', (d) => { err += d; });
          let failed = false;
          const fail = (message: string) => { if (failed || res.writableEnded || res.destroyed) return; failed = true; res.statusCode = 500; res.end(message); };
          res.on('close', () => { if (!res.writableEnded) ff.kill(); });
          ff.on('error', () => fail('ffmpeg not found'));
          ff.on('close', (code) => {
            if (failed || res.writableEnded || res.destroyed) return;
            if (code !== 0) { fail(`ffmpeg failed: ${err.slice(-400)}`); return; }
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('X-Saved-As', out);
            void pipeline(createReadStream(out), res).catch(() => res.destroy());
          });
          // Respect ffmpeg backpressure: buffering every raw HD frame here can
          // allocate gigabytes and freeze both the dev server and browser.
          const frames = function* () {
            for (const f of buildEmotionTimeline(list, o)) yield Buffer.from(renderGrayFrame(f.l, f.r, W, H));
          };
          void pipeline(Readable.from(frames(), { objectMode: false, highWaterMark: W * H }), ff.stdin)
            .catch(() => { ff.kill(); fail('ffmpeg input failed'); });
        } catch (e) { res.statusCode = 400; res.end(String(e)); }
      });
    });
  },
});


/** Dev-only: lets the Save button overwrite a built-in preset (examples/ + public/examples/). */
const savePreset = (): Plugin => ({
  name: 'save-preset',
  configureServer(server) {
    server.middlewares.use('/__save-preset', (req, res) => {
      const id = new URL(req.url ?? '', 'http://x').searchParams.get('id') ?? '';
      if (req.method !== 'POST' || !/^\d\d_[a-z0-9_]+$/.test(id)) { res.statusCode = 400; res.end('bad request'); return; }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try {
          JSON.parse(body);
          for (const dir of ['examples', 'public/examples']) writeFileSync(`${dir}/${id}.lieu.json`, body);
          res.end('ok');
        } catch { res.statusCode = 400; res.end('invalid json'); }
      });
    });
  },
});
/** Dev-only: saves a WAV rendered in the page (e.g. a re-EQ'd sound) next to the presets' media (examples/media + public/examples/media). */
const saveMedia = (): Plugin => ({
  name: 'save-media',
  configureServer(server) {
    server.middlewares.use('/__save-media', (req, res) => {
      const name = new URL(req.url ?? '', 'http://x').searchParams.get('name') ?? '';
      if (req.method !== 'POST' || !/^[a-z0-9_]+\.wav$/.test(name)) { res.statusCode = 400; res.end('bad request'); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size <= 30_000_000) chunks.push(c); });
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (size > 30_000_000 || body.toString('ascii', 0, 4) !== 'RIFF' || body.toString('ascii', 8, 12) !== 'WAVE') { res.statusCode = 400; res.end('not a wav (or too large)'); return; }
        for (const dir of ['examples/media', 'public/examples/media']) writeFileSync(`${dir}/${name}`, body);
        res.end('ok');
      });
    });
  },
});
/**
 * Dev-only: after an operator confirmed the robot at the 0 pose, the app stores the motors' new
 * Homing Offsets as the recorded 0 (public/zero-reference.json, also written by tools/record_zero.ps1).
 */
const saveZeroRef = (): Plugin => ({
  name: 'save-zero-ref',
  configureServer(server) {
    server.middlewares.use('/__save-zero-ref', (req, res) => {
      if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return; }
      let body = '';
      req.on('data', (c) => { if (body.length < 10_000) body += c; });
      req.on('end', () => {
        try {
          const h = JSON.parse(body) as Record<string, unknown>;
          const homing = { yaw: h.yaw, tilt: h.tilt, body: h.body, rail: h.rail };
          if (!Object.values(homing).every((n) => Number.isInteger(n) && Math.abs(n as number) < 1_044_480)) throw new Error('bad homing offsets');
          const file = 'public/zero-reference.json';
          const prev = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
          const next = { ...prev, recordedAt: new Date().toISOString().slice(0, 16).replace('T', ' '), how: 'Confirmed at the 0 pose in the app (ZERO_CONFIRM: whole motor turns restored after a power loss).', homingOffset: homing };
          writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
          res.end('ok');
        } catch (e) { res.statusCode = 400; res.end(String(e)); }
      });
    });
  },
});

export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  plugins: [react(), savePreset(), saveMedia(), exportEmotions(), saveZeroRef()],
  server: {
    port: 5173,
    fs: { allow: ['.'] },
    // Native file events are missed in this synced workspace, which left the dev server
    // serving stale modules; polling picks every edit up.
    watch: { usePolling: true, interval: 300 },
  },
  // A single threads worker is faster and more reliable for this iCloud-hosted
  // workspace than Vitest's default multi-process fork pool.
  test: { environment: 'node', include: ['src/**/*.test.ts'], pool: 'threads', maxWorkers: 1 },
});
