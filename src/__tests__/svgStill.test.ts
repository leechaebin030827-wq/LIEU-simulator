import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stripSvgAnimation } from '../runtime/svgStill';

const media = (name: string) => readFileSync(`public/examples/media/${name}`, 'utf8');

describe('still projector graphics', () => {
  it('removes every SMIL element from the generated graphics and keeps their drawing', () => {
    for (const name of ['welcome.svg', 'detour_1.svg', 'detour_2.svg', 'detour_3.svg']) {
      const src = media(name), still = stripSvgAnimation(src);
      expect(src).toMatch(/<animate/); // the live graphic does move
      expect(still).not.toMatch(/<(animate|animateTransform|animateMotion|set)\b/);
      expect(still).not.toMatch(/<\/(animate|animateTransform|animateMotion|set)\s*>/);
      // Every path of the picture survives (text outlines, roads, the route band).
      expect(still.match(/<path\b/g)?.length).toBe(src.match(/<path\b/g)?.length);
      expect(still).toContain('</svg>');
    }
  });

  it('handles self-closing and nested animation elements alike', () => {
    const svg = '<svg><g><animate attributeName="opacity" values="0;1" fill="freeze"/><path d="M0 0"/>'
      + '<path d="M1 1"><animateMotion dur="1s" rotate="auto"><mpath href="#r"/></animateMotion><set attributeName="x" to="1"/></path></g></svg>';
    expect(stripSvgAnimation(svg)).toBe('<svg><g><path d="M0 0"/><path d="M1 1"></path></g></svg>');
  });
});
