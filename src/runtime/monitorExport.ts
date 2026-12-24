import type { LieuSequence } from '../engine/types';
import { clipState, loopBlack, sceneCaption, type ScreenClip } from '../three/monitorScene';
import { composeScreen, SCREEN_W, SCREEN_H } from '../three/screenOut';
import { drawStartButton, type ButtonTimes } from '../three/startButton';

function waitFor(video: HTMLVideoElement, event: string, action: () => void) {
  return new Promise<void>((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('모니터 영상 프레임을 읽지 못했습니다.')); };
    const timer = window.setTimeout(fail, 15000);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener(event, done);
      video.removeEventListener('error', fail);
    };
    video.addEventListener(event, done);
    video.addEventListener('error', fail);
    action();
  });
}

/** Decode in isolation so seeking for export cannot move the live robot or passenger screen. */
export function createMonitorRenderer(seq: LieuSequence) {
  const events = seq.tracks.events;
  const payload = (type: string) => events.find(e => e.type === type)?.payload;
  const clips = (payload('screen_video')?.clips ?? []) as ScreenClip[];
  const button = payload('screen_button') as ButtonTimes | undefined;
  const fade = payload('screen_loop_transition');
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true;
  const still = new Image();
  const canvas = document.createElement('canvas');
  canvas.width = SCREEN_W; canvas.height = SCREEN_H;
  const ctx = canvas.getContext('2d')!;
  const buttonCanvas = canvas.cloneNode() as HTMLCanvasElement;
  let current = '';
  return {
    async draw(out: HTMLCanvasElement, t: number) {
      const clip = clips.filter(c => c.from <= t).pop() ?? clips[0];
      let src: CanvasImageSource;
      if (clip) {
        if (current !== clip.src) {
          await waitFor(video, 'loadeddata', () => { video.src = import.meta.env.BASE_URL + clip.src; video.load(); });
          current = clip.src;
        }
        const pos = clip.hold === 'first' ? 0 : clip.hold === 'last' ? video.duration : clipState(clip, video.duration, t - clip.from).pos;
        const target = Math.max(0, Math.min(pos, video.duration - 0.04));
        if (Math.abs(video.currentTime - target) > .001) await waitFor(video, 'seeked', () => { video.currentTime = target; });
        src = video;
      } else {
        if (!still.src) { still.src = import.meta.env.BASE_URL + 'assets/screen.jpg'; await still.decode(); }
        src = still;
      }
      if (button && drawStartButton(buttonCanvas.getContext('2d')!, SCREEN_W, SCREEN_H, src, button, t)) src = buttonCanvas;
      composeScreen(src, { title: seq.title, scene: sceneCaption(events, t) }, ctx);
      if (fade) { ctx.fillStyle = `rgba(0,0,0,${loopBlack(fade, t)})`; ctx.fillRect(0, 0, SCREEN_W, SCREEN_H); }
      out.getContext('2d')!.drawImage(canvas, 0, 0, out.width, out.height);
    },
    close() { video.removeAttribute('src'); video.load(); },
  };
}
