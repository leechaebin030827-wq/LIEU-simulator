import { useStore, assetKind } from '../store';
import { projectorCorrectionDeg } from '../engine/projection';
import { hardwareOutputsEnabled } from './outputGate';

/** What the real projector shows: only the clip's graphic on black (no editor, no wallpaper). Sent to the /?projector window. */
export type ProjMsg = {
  url: string | null; kind: 'image' | 'video' | null;
  opacity: number; brightness: number; mirrorRotationDeg?: number; rotationDeg: number; scale: number;
  playing: boolean; mediaT: number; loop: boolean; // wanted media time in seconds
};
export const PROJ_CHANNEL = 'lieu-projector';

let chan: BroadcastChannel | null = null, last = '', lastAt = 0;
let receiverSeenAt = -Infinity;
let projWin: Window | null = null;
export const PROJ_FULLSCREEN_MSG = 'lieu-projector-fullscreen';

/** Any click / key in the editor hands its user gesture to the projector window (Chrome capability delegation),
 *  so the output goes fullscreen (no browser title bar, no Windows taskbar) without clicking on the projector screen. */
function delegateFullscreen(e: Event) {
  if (!hardwareOutputsEnabled()) return;
  const w = projWin;
  if (!w || w.closed) return;
  // Delegating spends this gesture, so leave the ones that must open a popup alone.
  if ((e.target as Element | null)?.closest?.('[data-opens-window]')) return;
  try {
    if (w.document.fullscreenElement) return;
    w.postMessage(PROJ_FULLSCREEN_MSG, { targetOrigin: location.origin, delegate: 'fullscreen' } as WindowPostMessageOptions);
  } catch { /* delegation unsupported: one click in the projector window still works */ }
}

export function currentProjMsg(): ProjMsg {
  const s = useStore.getState();
  if (!hardwareOutputsEnabled() || !s.playing) return { url: null, kind: null, opacity: 0, brightness: 1, rotationDeg: 0, scale: 1, playing: false, mediaT: 0, loop: true };
  const { projector: p, motion } = s.evalNow();
  const clip = p.activeClips[p.activeClips.length - 1];
  if (!clip || p.opacity <= 0.001) return { url: null, kind: null, opacity: 0, brightness: 1, rotationDeg: 0, scale: 1, playing: s.playing, mediaT: 0, loop: true };
  const a = s.assets[clip.assetId];
  const mime = a?.mime ?? (clip.assetId.endsWith('.svg') ? 'image/svg+xml' : clip.assetId.match(/\.(mp4|webm|mov)$/) ? 'video/mp4' : 'image/png');
  const url = a?.url ?? new URL(`${import.meta.env.BASE_URL}examples/${clip.assetId}`, location.href).href;
  const k = assetKind(mime);
  const correction = projectorCorrectionDeg(clip.assetId, s.rig.owner[s.rig.emitterNodes.projector] ?? 'yaw', motion.bodyYaw ?? 0, motion.yawY);
  return {
    url, kind: k === 'video' ? 'video' : k === 'image' ? 'image' : null,
    // Reused fullscreen windows may still run an older bundle that reads only rotationDeg.
    mirrorRotationDeg: p.rotationDeg - correction,
    opacity: p.opacity, brightness: p.brightness, rotationDeg: p.rotationDeg + correction, scale: p.scale,
    playing: s.playing, mediaT: Math.max(0, s.tSec - clip.fromSec + (clip.mediaOffsetSec ?? 0)), loop: clip.loopMedia !== false,
  };
}

export function startProjectorBroadcast() {
  if (chan || typeof BroadcastChannel === 'undefined') return;
  chan = new BroadcastChannel(PROJ_CHANNEL);
  window.addEventListener('pointerdown', delegateFullscreen, true);
  window.addEventListener('keydown', delegateFullscreen, true);
  chan.onmessage = (e) => {
    if (e.data === 'hello') {
      receiverSeenAt = performance.now();
      last = '';
    }
  }; // a new output window asks for the current picture
  window.setInterval(() => {
    // Do no projector work until an output window is alive. The output sends a
    // heartbeat, so closing it also stops this loop from evaluating the full
    // sequence forever in the editor tab.
    const now = performance.now();
    if (now - receiverSeenAt > 2500) return;
    const m = currentProjMsg(), key = JSON.stringify({ ...m, mediaT: 0 }); // media time changes constantly: video is resent on a slow beat below
    // The video element advances on its own. A one-second correction is enough
    // to prevent drift; seeking it five times a second causes decode thrash in
    // Chromium, especially while the editor is also rendering WebGL.
    if (key !== last || (m.kind === 'video' && m.playing && now - lastAt > 1000) || now - lastAt > 2000) {
      chan!.postMessage(m); last = key; lastAt = now;
    }
  }, 1000 / 30);
}

/** Opens ONLY the projector window, covering the second display (the editor window stays on its own screen). A first click in it (or F) makes it true
 *  fullscreen: browsers insist on a user gesture inside the window itself, so we try right away and fall back to that one click. */
export async function openProjectorWindow(reuse = false) {
  // Open synchronously while the button click still owns user activation.
  // Awaiting getScreenDetails first makes popup blockers reject this window.
  const url = new URL(location.href);
  url.search = '?projector'; url.hash = '';
  // reuse: an output window that is already open (e.g. the editor was reloaded) keeps running
  // instead of being reloaded, so it stays fullscreen.
  const w = window.open(reuse ? '' : url.href, 'lieu-projector', 'popup,width=1280,height=800');
  if (!w) return false;
  projWin = w;
  if (reuse) {
    let blank = true;
    try { blank = w.location.href === 'about:blank'; } catch { /* not readable: treat as new */ }
    if (!blank) { window.focus(); return true; }
    w.location.replace(url.href);
  }
  try {
    // Physical installation order: projector is external display 1, passenger
    // TV is external display 2. A single external display is still used.
    const ext = await extScreen(0);
    if (ext) { w.moveTo(ext.left, ext.top); w.resizeTo(ext.width, ext.height); }
  } catch { /* permission denied: leave it open so it can be dragged */ }
  // Do not leave the black output as Chrome's last active window. macOS will
  // otherwise restore that fullscreen Space when Chrome is clicked in the
  // Dock, making the healthy editor appear to be frozen.
  window.focus();
  return true;
}

/** Once physical outputs are enabled, opens the projector window when a second display is attached. Browsers
 *  only allow a popup without a click once pop-ups are allowed for this site; until then it opens on
 *  the first click or key press in the editor. */
export async function autoOpenProjectorWindow() {
  if (!hardwareOutputsEnabled()) return;
  if ((window.screen as Screen & { isExtended?: boolean }).isExtended === false) return; // no second display
  // Projector = external display 1, TV = external display 2. With only one external display (the TV)
  // there is no projector: do not put a projector window on the TV (it shows the projector preview).
  // Only checked when display access was already granted, so this never raises a permission prompt.
  try {
    const perm = await navigator.permissions.query({ name: 'window-management' as PermissionName });
    if (perm.state === 'granted') {
      const details = await (window as unknown as { getScreenDetails?: () => Promise<{ screens: { isPrimary: boolean }[] }> }).getScreenDetails?.();
      if (details && details.screens.filter((s) => !s.isPrimary).length < 2) return;
    }
  } catch { /* permission name unknown in this browser: keep the old behaviour */ }
  if (!hardwareOutputsEnabled()) return;
  void openProjectorWindow(true).then((opened) => {
    if (opened) return;
    const onGesture = () => {
      window.removeEventListener('pointerdown', onGesture, true);
      window.removeEventListener('keydown', onGesture, true);
      if (hardwareOutputsEnabled()) void openProjectorWindow(true);
    };
    window.addEventListener('pointerdown', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
  });
}

let screens: any = null;
/** The non-primary display (needs Chrome's window-management permission, asked once); null when there is none. */
export async function extScreen(preferredIndex = 0): Promise<any | null> {
  try {
    screens ??= await (window as any).getScreenDetails?.();
    const external = screens?.screens?.filter((x: any) => !x.isPrimary) ?? [];
    return external[preferredIndex] ?? external[0] ?? null;
  } catch { return null; }
}

/** Move this output window to the requested external display and enter real
 * browser fullscreen. Must be called from a click/key gesture. If the browser
 * cannot enumerate displays, fullscreen applies to whichever display the
 * window is currently on (so dragging it to the TV first remains reliable). */
export async function fullscreenOutput(preferredIndex = 0): Promise<boolean> {
  const ext = await extScreen(preferredIndex);
  if (ext) {
    window.moveTo(ext.left, ext.top);
    window.resizeTo(ext.width, ext.height);
  }
  if (!document.fullscreenElement) {
    const opts = ext ? ({ screen: ext } as FullscreenOptions) : undefined;
    await document.documentElement.requestFullscreen(opts);
  }
  // Once the external display is in fullscreen, hand keyboard focus back to
  // the editor on the primary display. The output keeps rendering normally.
  const editor = window.opener;
  if (editor && !editor.closed) {
    window.setTimeout(() => {
      try { editor.focus(); } catch { /* cross-window focus may be restricted */ }
    }, 120);
  }
  return !!ext;
}
