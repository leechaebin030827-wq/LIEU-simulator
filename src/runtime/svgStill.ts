/**
 * Still pictures of the projector graphics (3D preview texture, TV minimap, exports).
 *
 * The graphics are SVGs with SMIL motion whose base attributes are the settled picture. The
 * projector window shows them in an <img>, where the motion plays. But Chrome's canvas drawImage
 * and WebGL texture upload render an animated SVG at time 0 of its timeline (the HTML spec's
 * "default image" of an animation), not at its base values: everything that fades or slides in
 * is still invisible there, so the welcome graphic came out black and the detour maps showed only
 * the still chevrons. For those renders the animation elements are removed first, which leaves
 * the settled picture.
 */
const ANIMATION = /<(animate|animateTransform|animateMotion|set)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1\s*>)/g;

/** The SVG with every SMIL element removed: its base attributes, i.e. the finished graphic. */
export const stripSvgAnimation = (svg: string) => svg.replace(ANIMATION, '');

const isSvg = (url: string, mime: string) => mime === 'image/svg+xml' || /\.svg(?:[?#]|$)/i.test(url);
const stills = new Map<string, Promise<string>>();

/** URL to load into an <img> that will be drawn to a canvas or a texture: the still version of an SVG, or the url itself. */
export function stillImageUrl(url: string, mime: string): Promise<string> {
  if (!isSvg(url, mime)) return Promise.resolve(url);
  let p = stills.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
      .then((text) => URL.createObjectURL(new Blob([stripSvgAnimation(text)], { type: 'image/svg+xml' })))
      .catch(() => url); // unreadable (e.g. a cross-origin asset): draw it as it is
    stills.set(url, p);
  }
  return p;
}
