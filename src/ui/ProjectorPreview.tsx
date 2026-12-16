import { useEffect, useState } from 'react';
import { projectorMissing } from '../runtime/outputStatus';

/**
 * TV window: true while there is no real projector output (same rule as the editor, which then
 * draws the projector minimap into the TV picture). The TV moves its status panel aside meanwhile.
 */
export function useProjectorMissing() {
  const [missing, setMissing] = useState(true);
  useEffect(() => {
    const check = () => setMissing(projectorMissing());
    check();
    const id = window.setInterval(check, 500);
    return () => window.clearInterval(id);
  }, []);
  return missing;
}
