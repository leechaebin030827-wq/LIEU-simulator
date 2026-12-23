export type Point3 = readonly [number, number, number];

/** Projector optical axis is mechanically fixed to world-down; only its origin may move. */
export function downwardFloorHit(origin: Point3, floorY: number): [number, number, number] | null {
  return floorY < origin[1] ? [origin[0], floorY, origin[2]] : null;
}

/** Lens heading relative to the audience, positive counterclockwise viewed from above. */
function lensHeadingDeg(lens: string, bodyDeg: number, headDeg: number): number {
  if (lens === 'fixedRail') return 0;
  return bodyDeg + (lens === 'yaw' || lens === 'tilt' ? headDeg : 0);
}

export function audienceFixedArtwork(assetId?: string): boolean {
  return assetId === 'media/night_starlight.mp4' || /^media\/(?:detour_[123]|seatbelt_lock_(?:open|engage|locked)|weather_today)\.svg$/.test(assetId ?? '');
}

/** CSS rotates clockwise, so this angle cancels the physical lens heading on the floor. */
export function projectorCorrectionDeg(assetId: string | undefined, lens: string, bodyDeg: number, headDeg: number): number {
  return audienceFixedArtwork(assetId) ? lensHeadingDeg(lens, bodyDeg, headDeg) : 0;
}

export function floorArtworkHeadingDeg(assetId: string | undefined, lens: string, bodyDeg: number, headDeg: number, artworkDeg: number, frontDeg: number): number {
  return frontDeg + artworkDeg + lensHeadingDeg(lens, bodyDeg, headDeg) - projectorCorrectionDeg(assetId, lens, bodyDeg, headDeg);
}
