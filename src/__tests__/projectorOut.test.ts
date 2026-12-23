import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateSequence } from '../engine/project';
import { useStore } from '../store';
import { currentProjMsg } from '../runtime/projectorOut';
import { setHardwareOutputsEnabled } from '../runtime/outputGate';

it('sends corrected angles in the rotation field read by existing projector windows', () => {
  const before = useStore.getState();
  vi.stubGlobal('location', new URL('https://example.test/'));
  setHardwareOutputsEnabled(true);
  try {
    const seq = validateSequence(JSON.parse(readFileSync('examples/08_exhibition_final.lieu.json', 'utf8')));
    useStore.setState({ seq, playing: true });
    for (const [time, angle] of [[8, -19], [10.8, 19], [30, -10], [33, 0]]) {
      useStore.getState().setTime(time);
      const msg = currentProjMsg();
      expect(msg.rotationDeg).toBeCloseTo(angle);
      expect(msg.mirrorRotationDeg).toBeCloseTo(-angle);
    }
  } finally {
    useStore.setState(before);
    setHardwareOutputsEnabled(false);
    vi.unstubAllGlobals();
  }
});
