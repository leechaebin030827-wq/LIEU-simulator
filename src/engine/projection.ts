export type Point3 = readonly [number, number, number];

/** Projector optical axis is mechanically fixed to world-down; only its origin may move. */
export function downwardFloorHit(origin: Point3, floorY: number): [number, number, number] | null {
  return floorY < origin[1] ? [origin[0], floorY, origin[2]] : null;
}

/** Keep guidance graphics facing the audience while the robot body turns. */
export function floorArtworkHeadingDeg(assetId: string | undefined, lens: string, bodyDeg: number, headDeg: number, artworkDeg: number, frontDeg: number): number {
  const audienceFixed = /^media\/(?:detour_[123]|seatbelt_lock_(?:open|engage|locked))\.svg$/.test(assetId ?? '');
  const body = audienceFixed || lens === 'fixedRail' ? 0 : bodyDeg;
  const head = audienceFixed ? 0 : lens === 'yaw' || lens === 'tilt' ? headDeg : 0;
  return frontDeg + artworkDeg + body + head;
}
