// Generates the night-dance projector graphics of 08 Final Exhibition (63-82 s): fields of very small
// particles that glint briefly, like light catching glitter. No text, black = projector dark.
// Kept cheap to render: no filters, plain circles and four-point glints, opacity-only animation
// (plus one slow group drift or rotation per layer). Base opacities are a still frame of the field,
// so a still render (3D preview, TV minimap) shows the glitter instead of an empty picture.
// White only (like the rest of the projection): the glitter varies in brightness, never in colour.
// The heart is the Material Symbols Rounded "favorite" shape.
// Writes examples/media and public/examples/media.   Usage: node tools/make_dance_particles.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const W = 1024, H = 512;
const WHITES = ['#ffffff'];
/** Material "favorite" (filled, rounded), recentred so the heart sits on (0, 0), about 125 units wide. */
const HEART = [...readFileSync('node_modules/@material-symbols/svg-400/rounded/favorite-fill.svg', 'utf8').matchAll(/ d="([^"]+)"/g)].map((m) => m[1]).join(' ');

/** Deterministic random, so regenerating gives the same picture. */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const f = (n) => Number(n.toFixed(2));

const DEFS = `
  <defs>
    <path id="glint" d="M0-24C1.5-5 5-1.5 24 0C5 1.5 1.5 5 0 24C-1.5 5-5 1.5-24 0C-5-1.5-1.5-5 0-24Z"/>
    <path id="heart" d="${HEART}" transform="scale(0.14) translate(-480 480)"/>
  </defs>`;
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#000"/>${DEFS}
${body}
</svg>
`;

/** One glint: dim (`low`) most of the time, a short bright flash once per cycle (about a tenth of it). */
function flash(dur, begin, peak, low) {
  return `<animate attributeName="opacity" values="${low};${low};${peak};${low};${low}" keyTimes="0;0.44;0.5;0.6;1" dur="${f(dur)}s" begin="${f(begin)}s" repeatCount="indefinite"/>`;
}

/** A tiny dot (about 1.3-2.8 px: a few millimetres on the floor) that glints. */
function dot(r, x, y, color) {
  const peak = f(0.85 + r() * 0.15), low = f(0.15 + r() * 0.2), still = f(low + (peak - low) * r() * 0.6);
  return `    <circle cx="${f(x)}" cy="${f(y)}" r="${f(1.3 + r() * 1.5)}" fill="${color}" opacity="${still}">${flash(1.6 + r() * 3.2, -r() * 5, peak, low)}</circle>`;
}

/** A small four-point glint (6-16 px across) that flashes. */
function glint(r, x, y, color) {
  const s = 0.13 + r() * 0.2, peak = f(0.9 + r() * 0.1), still = f(0.15 + r() * 0.35);
  return `    <use href="#glint" transform="translate(${f(x)} ${f(y)}) scale(${f(s)})" fill="${color}" opacity="${still}">${flash(2.4 + r() * 3.6, -r() * 6, peak, 0)}</use>`;
}

function field(r, n, colors, place, glintShare) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const [x, y] = place();
    const c = colors[Math.floor(r() * colors.length)];
    out.push(r() < glintShare ? glint(r, x, y, c) : dot(r, x, y, c));
  }
  return out.join('\n');
}

// 1) 63-71 s: glitter, the whole field drifting up very slowly.
function glitterRise() {
  const r = rng(63);
  const colors = WHITES;
  const layer = (seedShift, n, dy, dur) => `  <g>
    <animateTransform attributeName="transform" type="translate" values="0 ${dy};0 ${-dy}" dur="${dur}s" repeatCount="indefinite" calcMode="spline" keySplines="0.45 0 0.55 1" begin="${-seedShift}s"/>
${field(r, n, colors, () => [20 + r() * (W - 40), 20 + r() * (H - 40)], 0.18)}
  </g>`;
  return svg([layer(1, 70, 10, 9), layer(4, 60, 16, 13)].join('\n'));
}

// 2) 71-74.2 s: a few small hearts floating up through the glitter.
function heartsRise() {
  const r = rng(71);
  const pinks = WHITES;
  const hearts = [];
  for (let i = 0; i < 12; i++) {
    const x = 120 + r() * (W - 240), s = 0.07 + r() * 0.07, c = pinks[Math.floor(r() * pinks.length)];
    const dur = 3 + r() * 2, begin = -r() * dur, sway = (r() - 0.5) * 50, y0 = 60 + r() * (H - 120);
    hearts.push(`  <g transform="translate(${f(x)} ${f(y0)})">
    <animateTransform attributeName="transform" type="translate" values="${f(x)} ${H + 30};${f(x + sway)} ${f(H * 0.5)};${f(x - sway)} -30" dur="${f(dur)}s" begin="${f(begin)}s" repeatCount="indefinite"/>
    <use href="#heart" transform="scale(${f(s)})" fill="${c}" opacity="0.8">
      <animate attributeName="opacity" values="0;0.85;0.85;0" keyTimes="0;0.15;0.75;1" dur="${f(dur)}s" begin="${f(begin)}s" repeatCount="indefinite"/>
    </use>
  </g>`);
  }
  const glitter = field(r, 90, WHITES, () => [20 + r() * (W - 40), 20 + r() * (H - 40)], 0.15);
  return svg(`  <g>\n${glitter}\n  </g>\n${hearts.join('\n')}`);
}

/**
 * One burst of glints flying out from the middle, once, `begin` s after the clip appears (it is not
 * part of a still render). In 08 this lands on the robot's blackout during the turn illusion
 * (clip from 74.232 s + 1.1 s = the 75.37 s eye/ring cut): eyes go to the floor while the robot
 * swings back in the dark.
 */
function burst(r, begin) {
  const parts = [];
  for (let i = 0; i < 36; i++) {
    const a = (i / 36) * Math.PI * 2 + r() * 0.15, d = 220 + r() * 160, dur = 0.9 + r() * 0.5;
    const x = Math.cos(a) * d * 1.25, y = Math.sin(a) * d * 0.62;
    const shape = r() < 0.5
      ? `<use href="#glint" transform="scale(${f(0.18 + r() * 0.2)})" fill="#fff"/>`
      : `<circle r="${f(2.2 + r() * 2)}" fill="#fff"/>`;
    parts.push(`    <g opacity="0">
      <animateTransform attributeName="transform" type="translate" values="${W / 2} ${H / 2};${f(W / 2 + x)} ${f(H / 2 + y)}" dur="${f(dur)}s" begin="${begin}s" fill="freeze" calcMode="spline" keySplines="0.05 0.7 0.1 1"/>
      <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.08;0.55;1" dur="${f(dur)}s" begin="${begin}s" fill="freeze"/>
      ${shape}
    </g>`);
  }
  // a soft ring that opens with the burst
  parts.push(`    <ellipse cx="${W / 2}" cy="${H / 2}" rx="10" ry="5" fill="none" stroke="#fff" stroke-width="3" opacity="0">
      <animate attributeName="rx" values="10;520" dur="1.1s" begin="${begin}s" fill="freeze" calcMode="spline" keySplines="0.05 0.7 0.1 1"/>
      <animate attributeName="ry" values="5;260" dur="1.1s" begin="${begin}s" fill="freeze" calcMode="spline" keySplines="0.05 0.7 0.1 1"/>
      <animate attributeName="opacity" values="0;0.8;0" keyTimes="0;0.1;1" dur="1.1s" begin="${begin}s" fill="freeze"/>
    </ellipse>`);
  return `  <g>\n${parts.join('\n')}\n  </g>`;
}

// 3) 74.2-82.2 s: glitter in slow counter-turning rings, with the burst at the robot's blackout.
function glitterSwirl() {
  const r = rng(74);
  const colors = WHITES;
  const rings = [];
  for (let k = 0; k < 4; k++) {
    const radius = 60 + k * 90, n = 22 + k * 12;
    const place = () => { const a = r() * Math.PI * 2, rr = radius + (r() - 0.5) * 70; return [W / 2 + Math.cos(a) * rr * 1.2, H / 2 + Math.sin(a) * rr * 0.6]; };
    rings.push(`  <g>
    <animateTransform attributeName="transform" type="rotate" from="0 ${W / 2} ${H / 2}" to="${k % 2 ? -360 : 360} ${W / 2} ${H / 2}" dur="${60 + k * 20}s" repeatCount="indefinite"/>
${field(r, n, colors, place, 0.16)}
  </g>`);
  }
  return svg(rings.join('\n') + '\n' + burst(rng(75), 1.1));
}

const out = { 'aegyo_stars_1.svg': glitterRise(), 'aegyo_hearts.svg': heartsRise(), 'aegyo_stars_3.svg': glitterSwirl() };
for (const [name, text] of Object.entries(out)) {
  for (const dir of ['examples/media', 'public/examples/media']) writeFileSync(`${dir}/${name}`, text);
  console.log(`${name}: ${text.length} bytes, ${(text.match(/<animate/g) ?? []).length} animations`);
}
