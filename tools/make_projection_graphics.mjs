// Generates the floor-projector graphics of 08 Final Exhibition: welcome and the three detour steps.
// Icons: Google Material Symbols (Rounded, filled; Apache-2.0, @material-symbols/svg-400).
// Type: Pretendard (OFL), converted to outlines here so every PC renders it the same.
// Motion: SMIL inside the SVG (plays when the projector window shows the clip), Material easing,
// no filters and no scripts. Base attributes are always the settled picture; the still renders
// (3D preview texture, TV minimap) strip the SMIL elements first (src/runtime/svgStill.ts), because
// Chrome draws an animated SVG to a canvas at time 0 of its timeline, where everything that enters is
// still invisible. Weather is hand-made and not touched here.
// Writes examples/media and public/examples/media.   Usage: node tools/make_projection_graphics.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import opentype from 'opentype.js';

// ---------------------------------------------------------------- assets
const fontFile = (w) => `node_modules/pretendard/dist/public/static/Pretendard-${w}.otf`;
const fonts = {};
function font(weight) {
  if (!fonts[weight]) { const b = readFileSync(fontFile(weight)); fonts[weight] = opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }
  return fonts[weight];
}
/** Material Symbols Rounded (filled) path data, in its 0..960 box (y from -960 to 0). */
function iconPath(name) {
  const svg = readFileSync(`node_modules/@material-symbols/svg-400/rounded/${name}-fill.svg`, 'utf8');
  return [...svg.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]).join(' ');
}

const f = (n) => Number(n.toFixed(2));

/** Text as an outline path. anchor: 'start' | 'middle'. tracking in px between letters. */
function text(str, { x, y, size, weight = 'Bold', anchor = 'start', tracking = 0, fill = '#fff', opacity = 1 }) {
  const ft = font(weight);
  const widths = [...str].map((ch) => ft.getAdvanceWidth(ch, size));
  const total = widths.reduce((a, b) => a + b, 0) + tracking * (widths.length - 1);
  let cx = anchor === 'middle' ? x - total / 2 : x;
  let d = '';
  [...str].forEach((ch, i) => { d += ft.getPath(ch, cx, y, size).toPathData(1); cx += widths[i] + tracking; });
  return `<path d="${d}" fill="${fill}"${opacity !== 1 ? ` opacity="${opacity}"` : ''}/>`;
}

/** A Material icon drawn into a size x size square whose top-left is (x, y). */
function icon(name, { x, y, size, fill = '#fff' }) {
  const s = size / 960;
  return `<path d="${iconPath(name)}" transform="translate(${f(x)} ${f(y + size)}) scale(${f(s)})" fill="${fill}"/>`;
}

// ---------------------------------------------------------------- motion helpers (SMIL)
// Material 3 easing: emphasized decelerate for entrances, standard for loops.
const DECEL = '0.05 0.7 0.1 1';
const STANDARD = '0.2 0 0 1';
/** keyTimes/values holding the start value until `delay`, then easing to the end over the rest of `dur`. */
function hold(delay, dur) { const k = f(Math.min(0.999, delay / dur)); return { keyTimes: `0;${k};1`, splines: `0 0 1 1;${DECEL}` }; }

/** Wraps content in a group that fades and slides into place (base = settled). */
function enter(inner, { delay = 0, dur = 0.7, dx = 0, dy = 24, scale = null }) {
  const total = delay + dur, h = hold(delay, total);
  const anims = [
    `<animate attributeName="opacity" values="0;0;1" keyTimes="${h.keyTimes}" dur="${f(total)}s" fill="freeze" calcMode="spline" keySplines="${h.splines}"/>`,
  ];
  if (dx || dy) anims.push(`<animateTransform attributeName="transform" type="translate" values="${dx} ${dy};${dx} ${dy};0 0" keyTimes="${h.keyTimes}" dur="${f(total)}s" fill="freeze" calcMode="spline" keySplines="${h.splines}"/>`);
  const body = scale ? scaleIn(inner, scale, delay, dur) : inner;
  return `<g>${anims.join('')}${body}</g>`;
}

/** Scales content in about a pivot (pop with a little overshoot). */
function scaleIn(inner, { cx, cy, from = 0.6 }, delay, dur) {
  const total = delay + dur, k1 = f(Math.min(0.99, delay / total)), k2 = f(k1 + (1 - k1) * 0.6);
  return `<g transform="translate(${f(cx)} ${f(cy)})"><g>`
    + `<animateTransform attributeName="transform" type="scale" values="${from};${from};1.06;1" keyTimes="0;${k1};${k2};1" dur="${f(total)}s" fill="freeze" calcMode="spline" keySplines="0 0 1 1;${DECEL};${STANDARD}"/>`
    + `<g transform="translate(${f(-cx)} ${f(-cy)})">${inner}</g></g></g>`;
}

/** Repeating soft pulse of opacity (badges, markers). */
const breathe = (lo, dur, begin) => `<animate attributeName="opacity" values="1;${lo};1" dur="${dur}s" begin="${begin}s" repeatCount="indefinite" calcMode="spline" keySplines="${STANDARD};${STANDARD}"/>`;

/** Draws a stroke on (pathLength 1) after `delay`. */
const drawOn = (delay, dur) => { const h = hold(delay, delay + dur); return `<animate attributeName="stroke-dashoffset" values="1;1;0" keyTimes="${h.keyTimes}" dur="${f(delay + dur)}s" fill="freeze" calcMode="spline" keySplines="${h.splines}"/>`; };

// ---------------------------------------------------------------- palette: white only
// Hierarchy comes from brightness and weight alone: full white for what matters (route, badges,
// headline), dimmer white for context (roads, subtitles). Icons and chevrons are cut out in black.
const WHITE = '#ffffff';
const ROAD = '#8a8a8a';     // road edges: dim white on the floor
const LANE = '#4a4a4a';     // centre dashes: dimmer still
const ROUTE = WHITE;        // route band
const AMBER = WHITE;        // roadworks marker (was amber: white only)
const INK = '#000000';      // cut-outs on white (icons, chevrons, cross)

const svg = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="${w}" height="${h}" fill="#000"/>
${body}
</svg>
`;

// ---------------------------------------------------------------- shared map (detours)
// Perspective street from the car (bottom) forward; an alley opens to the right.
const ROADS = 'M200 1000L436 430M824 1000L712 724H1000M664 608L588 430M664 608H1000';
const LANES = 'M512 1000V450';
function mapBase({ drawIn }) {
  const edge = (d) => `<path d="${d}" stroke="${ROAD}" stroke-width="9" fill="none" stroke-linecap="round" stroke-linejoin="round" pathLength="1" stroke-dasharray="1">${drawIn ? drawOn(0.05, 0.7) : ''}</path>`;
  return `  <g>${ROADS.split('M').filter(Boolean).map((p) => edge('M' + p)).join('')}
    <path d="${LANES}" stroke="${LANE}" stroke-width="6" stroke-dasharray="26 30" fill="none" stroke-linecap="round" opacity="${drawIn ? 1 : 1}">${drawIn ? '<animate attributeName="opacity" values="0;0;1" keyTimes="0;0.5;1" dur="0.9s" fill="freeze"/>' : ''}</path>
  </g>`;
}

/** "You are here" puck at the bottom: Material navigation arrow in a ring, with a pulsing halo. */
function puck(delay) {
  const halo = `<circle cx="512" cy="948" r="44" fill="none" stroke="${WHITE}" stroke-width="4" opacity="0"><animate attributeName="r" values="44;80" dur="1.8s" begin="${delay + 0.5}s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.6;0" dur="1.8s" begin="${delay + 0.5}s" repeatCount="indefinite"/></circle>`;
  // A black gap keeps the white puck apart from the white route band under it.
  const body = `<circle cx="512" cy="948" r="50" fill="${INK}"/><circle cx="512" cy="948" r="42" fill="${WHITE}"/>${icon('navigation', { x: 486, y: 922, size: 52, fill: INK })}`;
  return halo + enter(body, { delay, dur: 0.6, dy: 0, scale: { cx: 512, cy: 948, from: 0.4 } });
}

/** Header: a rounded badge with a Material icon, a big line and a smaller line (slide in from the left). */
function header({ iconName, badge = WHITE, ink = INK, title, sub, titleSize = 128, pulse = false }) {
  const badgeSvg = `<rect x="88" y="88" width="168" height="168" rx="48" fill="${badge}"/>${icon(iconName, { x: 112, y: 112, size: 120, fill: ink })}`;
  return [
    enter(`<g>${pulse ? breathe(0.55, 1.1, 1.0) : ''}${badgeSvg}</g>`, { delay: 0.1, dur: 0.6, dy: 0, scale: { cx: 172, cy: 172, from: 0.5 } }),
    enter(text(title, { x: 300, y: 196, size: titleSize, weight: 'Bold' }), { delay: 0.22, dur: 0.7, dx: -40, dy: 0 }),
    enter(text(sub, { x: 304, y: 258, size: 52, weight: 'SemiBold', fill: WHITE, opacity: 0.78 }), { delay: 0.34, dur: 0.7, dx: -40, dy: 0 }),
  ].join('\n  ');
}

/** Chevrons (white, rounded) flowing along a path id, `n` at a time; hidden in still renders. */
function flowing(pathId, { n, dur, begin, size = 22, shrink = null }) {
  const chev = `M${-size * 0.5} ${-size}L${size * 0.5} 0L${-size * 0.5} ${size}`;
  let out = `<g opacity="0"><animate attributeName="opacity" values="0;1" dur="0.01s" begin="${begin}s" fill="freeze"/>`;
  for (let i = 0; i < n; i++) {
    const b = f(begin + (dur / n) * i);
    out += `<path d="${chev}" stroke="${INK}" stroke-width="11" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0">`
      + `<animateMotion dur="${dur}s" begin="${b}s" repeatCount="indefinite" rotate="auto"><mpath href="#${pathId}"/></animateMotion>`
      + (shrink ? `<animateTransform attributeName="transform" type="scale" values="1;${shrink}" dur="${dur}s" begin="${b}s" repeatCount="indefinite"/>` : '')
      + `<animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.82;1" dur="${dur}s" begin="${b}s" repeatCount="indefinite"/></path>`;
  }
  return out + '</g>';
}

/** Still chevrons for still renders only (hidden as soon as the motion runs). */
function stillChevrons(points, size = 22) {
  const chev = (x, y, a) => `<path d="M${-size * 0.5} ${-size}L${size * 0.5} 0L${-size * 0.5} ${size}" transform="translate(${x} ${y}) rotate(${a})" stroke="${INK}" stroke-width="11" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<g><animate attributeName="opacity" values="0;0" dur="0.01s" fill="freeze"/>${points.map(([x, y, a]) => chev(x, y, a)).join('')}</g>`;
}

/** Roadworks marker on the alley: amber disc with the Material construction icon, gently pulsing. */
function roadworks({ delay, pulse }) {
  const cx = 846, cy = 666;
  const ring = pulse ? `<circle cx="${cx}" cy="${cy}" r="58" fill="none" stroke="${AMBER}" stroke-width="6" opacity="0"><animate attributeName="r" values="58;96" dur="1.4s" begin="${delay + 0.6}s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.7;0" dur="1.4s" begin="${delay + 0.6}s" repeatCount="indefinite"/></circle>` : '';
  const body = `<circle cx="${cx}" cy="${cy}" r="58" fill="${AMBER}"/>${icon('construction', { x: cx - 38, y: cy - 38, size: 76, fill: INK })}`;
  // Without the pulse it is only context (step 3): dimmed.
  return ring + enter(pulse ? body : `<g opacity="0.45">${body}</g>`, { delay, dur: 0.6, dy: 0, scale: { cx, cy, from: 0.3 } });
}

// ---------------------------------------------------------------- scenes
function detour1() {
  const route = 'M512 1000V720Q512 664 568 664H936';
  return svg(1024, 1024, `  <defs><path id="r1" d="M512 930V720Q512 664 568 664H900"/></defs>
${mapBase({ drawIn: true })}
  <path d="${route}" stroke="${ROUTE}" stroke-width="66" fill="none" stroke-linecap="round" stroke-linejoin="round" pathLength="1" stroke-dasharray="1">${drawOn(0.35, 0.8)}</path>
  ${enter(`<path d="M906 612L986 664L906 716Z" fill="${ROUTE}" stroke="${ROUTE}" stroke-width="14" stroke-linejoin="round"/>`, { delay: 1.05, dur: 0.4, dx: -24, dy: 0 })}
  ${stillChevrons([[512, 900, -90], [512, 790, -90], [740, 664, 0], [840, 664, 0]])}
  ${flowing('r1', { n: 4, dur: 2.2, begin: 1.1 })}
  ${puck(0)}
  ${header({ iconName: 'turn_right', title: '30 m', sub: '우측 골목으로 진입' })}`);
}

function detour2() {
  // The turn is cancelled: the route into the alley greys out and stops short of the roadworks.
  return svg(1024, 1024, `${mapBase({ drawIn: false })}
  <path d="M512 1000V720Q512 664 568 664H690" stroke="${ROAD}" stroke-width="26" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="0 52">
    <animate attributeName="stroke-dashoffset" values="156;0" dur="1.2s" fill="freeze" calcMode="spline" keySplines="${DECEL}"/>
  </path>
  ${roadworks({ delay: 0.25, pulse: true })}
  ${enter(`<circle cx="740" cy="664" r="26" fill="${WHITE}"/><path d="M728 652L752 676M752 652L728 676" stroke="${INK}" stroke-width="8" stroke-linecap="round"/>`, { delay: 0.75, dur: 0.5, dy: 0, scale: { cx: 740, cy: 664, from: 0.2 } })}
  ${puck(0)}
  ${header({ iconName: 'construction', title: '진입 불가', sub: '골목 공사 중', titleSize: 120, pulse: true })}`);
}

function detour3() {
  // Rerouted: straight on past the closed alley; the route grows ahead, chevrons stream up it.
  return svg(1024, 1024, `  <defs>
    <path id="r3" d="M512 900V500"/>
    <clipPath id="grow"><rect x="420" y="420" width="184" height="600"><animate attributeName="y" values="1000;420" dur="0.9s" fill="freeze" calcMode="spline" keySplines="${DECEL}"/><animate attributeName="height" values="0;600" dur="0.9s" fill="freeze" calcMode="spline" keySplines="${DECEL}"/></rect></clipPath>
  </defs>
${mapBase({ drawIn: false })}
  ${roadworks({ delay: 0, pulse: false })}
  <g clip-path="url(#grow)">
    <path d="M472 1000L494 488H530L552 1000Z" fill="${ROUTE}"/>
    <path d="M512 430L560 500H464Z" fill="${ROUTE}" stroke="${ROUTE}" stroke-width="12" stroke-linejoin="round">${breathe(0.55, 1.2, 1.0)}</path>
  </g>
  ${stillChevrons([[512, 880, -90], [512, 760, -90], [512, 640, -90], [512, 540, -90]], 18)}
  ${flowing('r3', { n: 4, dur: 1.8, begin: 0.9, size: 18, shrink: 0.55 })}
  ${puck(0)}
  ${header({ iconName: 'straight', title: '직진', sub: '경로를 다시 찾았어요' })}`);
}

/** Quiet, half-size route graphics for the 3D simulator only. Physical projection keeps the animated originals. */
function detourPreview(step) {
  const labels = [
    ['우측 골목', '30m 후 진입'],
    ['공사 구간', '진입할 수 없어요'],
    ['직진 안내', '새 경로를 찾았어요'],
  ];
  const [title, sub] = labels[step - 1];
  const route = step === 1
    ? '<path d="M512 980V720Q512 664 568 664H930" stroke="#fff" stroke-width="40" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M908 626L956 664L908 702" stroke="#fff" stroke-width="28" fill="none" stroke-linecap="round" stroke-linejoin="round"/>'
    : step === 2
      ? '<circle cx="846" cy="664" r="58" fill="none" stroke="#fff" stroke-width="20"/><path d="M820 638L872 690M872 638L820 690" stroke="#fff" stroke-width="18" stroke-linecap="round"/>'
      : '<path d="M512 980V500" stroke="#fff" stroke-width="40" fill="none" stroke-linecap="round"/><path d="M474 530L512 482L550 530" stroke="#fff" stroke-width="28" fill="none" stroke-linecap="round" stroke-linejoin="round"/>';
  return svg(1024, 1024, `  ${text(title, { x: 512, y: 205, size: 82, weight: 'Medium', anchor: 'middle' })}
  ${text(sub, { x: 512, y: 279, size: 44, weight: 'Regular', anchor: 'middle', opacity: 0.84 })}
  <g transform="translate(256 320) scale(0.5)">
    <path d="${ROADS}" stroke="#777" stroke-width="10" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${LANES}" stroke="#555" stroke-width="7" stroke-dasharray="24 34" fill="none"/>
    ${route}
    <circle cx="512" cy="948" r="30" fill="#fff"/>
  </g>`);
}

function welcome() {
  // WELCOME, a hairline drawing out from the centre, then HIDE LAB revealed by an upward wipe.
  return svg(1024, 512, `  <defs><clipPath id="wipe"><rect x="0" y="230" width="1024" height="200"><animate attributeName="y" values="430;430;230" keyTimes="0;0.4;1" dur="1.2s" fill="freeze" calcMode="spline" keySplines="0 0 1 1;${DECEL}"/></rect></clipPath></defs>
  ${enter(text('WELCOME', { x: 512, y: 170, size: 46, weight: 'Medium', anchor: 'middle', tracking: 22, opacity: 0.85 }), { delay: 0.05, dur: 0.8, dy: -16 })}
  <path d="M432 214H592" stroke="${WHITE}" stroke-width="3" stroke-linecap="round" opacity="0.6" pathLength="1" stroke-dasharray="1" fill="none">${drawOn(0.35, 0.7)}</path>
  <g clip-path="url(#wipe)">${enter(text('HIDE LAB', { x: 512, y: 384, size: 150, weight: 'Bold', anchor: 'middle', tracking: 6 }), { delay: 0.45, dur: 0.8, dy: 30 })}</g>`);
}

const out = {
  'welcome.svg': welcome(), 'detour_1.svg': detour1(), 'detour_2.svg': detour2(), 'detour_3.svg': detour3(),
  'detour_preview_1.svg': detourPreview(1), 'detour_preview_2.svg': detourPreview(2), 'detour_preview_3.svg': detourPreview(3),
};
for (const [name, body] of Object.entries(out)) {
  for (const dir of ['examples/media', 'public/examples/media']) writeFileSync(`${dir}/${name}`, body);
  console.log(`${name}: ${(body.length / 1024).toFixed(1)} KB`);
}
