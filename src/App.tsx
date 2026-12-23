import { useEffect, useRef, useState } from 'react';
import { SceneTree } from './ui/SceneTree';
import { Viewport } from './ui/Viewport';
import { Inspector } from './ui/Inspector';
import { Timeline } from './ui/Timeline';
import { Dialogs } from './ui/Dialogs';
import { confirmDialog, openHelp, toast, toggleParts, useUi } from './ui/ui-store';
import { useStore } from './store';
import { HardwareMenu, HardwareModeBadge } from './ui/Hardware';
import { disconnectHw, emergencyTorqueOff } from './runtime/hardware';
import { holdAllMotors } from './runtime/motor';
import { hardwareOutputsEnabled, setHardwareOutputsEnabled, subscribeHardwareOutputs } from './runtime/outputGate';
import { startProjectorBroadcast, openProjectorWindow, autoOpenProjectorWindow } from './runtime/projectorOut';
import { openMonitorWindow, startMonitorBroadcast } from './runtime/monitorOut';
import { screenOut } from './three/screenOut';
import { startTransport } from './runtime/transport';
import { startBoothLink } from './runtime/boothLink';
import { startAutosave, readAutosave } from './runtime/autosave';
import { unlockAudio } from './runtime/audio';
import { validateSequence } from './engine/project';
import { emptySequence } from './engine/edit';
import { Menu, MenuItem, MenuSep, MenuKeep } from './ui/Menu';
import { ExportDialog } from './ui/ExportDialog';
import { openExport } from './ui/exportUi';
import { GROUPS, SCENARIOS, PRESET_IDS, scenarioOf } from './scenarios';
import { FinalMonitor } from './ui/FinalMonitor';
import { playWithFinalMonitor } from './runtime/finalMonitor';

/** Scenario switcher: the button shows what is open now; the list is grouped by purpose, the sequence name can be edited at the bottom. */
function ScenarioMenu({ onPick }: { onPick: (id: string) => void }) {
  const cur = useStore((s) => s.seq.id), title = useStore((s) => s.seq.title);
  const patchSeq = useStore((s) => s.patchSeq);
  const info = scenarioOf(cur);
  return (
    <Menu className="ico scn" width={360} title="시나리오 전환 · Load a scenario"
      label={<><span className="scnnum">{info ? cur.slice(0, 2) : '··'}</span><span className="scntxt">{title || '이름 없음'}</span></>}>
      {GROUPS.map((g) => (
        <div key={g.key} className="exgroup">
          <div className="exhead" title={g.note}><b>{g.title}</b><span>{g.en}</span></div>
          {SCENARIOS.filter((x) => x.group === g.key).map((x) => (
            <button key={x.id} role="menuitem" className={'exitem' + (x.id === cur ? ' cur' : '')} onClick={() => onPick(x.id)}>
              <span className="exnum">{x.id.slice(0, 2)}</span>
              <span className="extxt"><b>{x.label}</b><small>{x.desc}</small></span>
            </button>
          ))}
        </div>
      ))}
      <MenuSep />
      <MenuKeep>
        <label className="exname"><span>이름 (저장 파일명)</span>
          <input type="text" value={title} placeholder="Sequence name" onChange={(e) => patchSeq((q) => { q.title = e.target.value; }, 'title')} />
        </label>
      </MenuKeep>
    </Menu>
  );
}

const timeLabel = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const slug = (s: string) => (s.trim().replace(/[^\w가-힣.-]+/g, '_') || 'sequence');

async function loadPresetData(id: string) {
  const r = await fetch(`${import.meta.env.BASE_URL}examples/${id}.lieu.json`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`시나리오 로드 실패 (${r.status}): ${id}`);
  const seq = validateSequence(await r.json());
  const s = useStore.getState();
  for (const c of seq.tracks.projector.clips) s.registerBuiltin(c.assetId);
  for (const c of seq.tracks.audio) s.registerBuiltin(c.assetId);
  s.loadSequence(seq);
}

/** Ask before throwing away edits (anything done since the last load/import). */
async function confirmDiscard(what: string): Promise<boolean> {
  if (!useStore.getState().past.length) return true;
  return confirmDialog(`${what}`, 'Your edits so far will disappear from the screen.\n(Your last work is autosaved in this browser, but saving to a file is recommended.)', 'Continue', true);
}

function download(name: string, data: BlobPart, type: string) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function saveJson() {
  const s = useStore.getState();
  if (PRESET_IDS.includes(s.seq.id)) {
    try {
      const r = await fetch(`/__save-preset?id=${s.seq.id}`, { method: 'POST', body: JSON.stringify(s.seq, null, 2) });
      if (r.ok) { toast(`Saved → preset ${s.seq.id} (examples/${s.seq.id}.lieu.json overwritten)`, 'ok'); return; }
    } catch { /* fall back to file download */ }
  }
  const name = `${slug(s.seq.title)}.lieu.json`;
  download(name, s.exportJson(), 'application/json');
  toast(`Saved → ${name} (check your Downloads folder)`, 'ok');
}

async function newSequence() {
  if (!(await confirmDialog('New sequence', 'Starts an empty sequence with no keyframes or clips.\nYou can undo this with Ctrl/⌘+Z.', 'New sequence', true))) return;
  const st = useStore.getState();
  st.commit(emptySequence('New sequence')); st.setTime(0); st.clearLive();
  toast('Created an empty sequence. Pick a time on the timeline and change values on the right.', 'ok');
}

function TopBar({ onPresent }: { onPresent: () => void }) {
  const canUndo = useStore((s) => s.past.length > 0), canRedo = useStore((s) => s.future.length > 0);
  const { savedAt, saving, parts } = useUi();
  const fileRef = useRef<HTMLInputElement>(null);

  const openFile = async (f: File) => {
    if (!(await confirmDiscard('Open file'))) return;
    try { await useStore.getState().importFile(f.name, await f.arrayBuffer()); toast(`Loaded: ${f.name}`, 'ok'); }
    catch (x) { toast(`Cannot open file: ${String(x).replace(/^.*Error: /, '')}`, 'warn', 6000); }
  };

  return (
    <div className="top">
      <h1 title="LIEU Sequence Editor">LIEU</h1>
      <div className="grp">
        <ScenarioMenu onPick={async (id) => {
          if (!(await confirmDiscard('Load scenario'))) return;
          try { await loadPresetData(id); toast(`Loaded scenario: ${scenarioOf(id)?.label}`, 'ok'); } catch (x) { toast(String(x), 'warn'); }
        }} />
      </div>
      <div className="grp">
        <Menu label="파일" title="파일 · File">
          <MenuItem onClick={() => void newSequence()}>새로 만들기</MenuItem>
          <MenuItem onClick={() => fileRef.current?.click()}>열기…</MenuItem>
          <MenuSep />
          <MenuItem onClick={saveJson} hint="⌘S">저장 (.lieu.json)</MenuItem>
          <MenuItem onClick={async () => {
            const s = useStore.getState(); const name = `${slug(s.seq.title)}.lieu.zip`;
            download(name, (await s.exportZip()) as BlobPart, 'application/zip'); toast(`Saved as ZIP → ${name}`, 'ok');
          }}>ZIP으로 저장 (업로드한 이미지·소리 포함)</MenuItem>
        </Menu>
        <input ref={fileRef} type="file" hidden accept=".json,.zip" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void openFile(f); }} />
        <button className="ico" onClick={() => useStore.getState().undo()} disabled={!canUndo} title="되돌리기 — Ctrl/⌘+Z">↶ 되돌리기</button>
        <button className="ico" onClick={() => useStore.getState().redo()} disabled={!canRedo} title="다시 실행 — Ctrl/⌘+Shift+Z">↷ 다시</button>
      </div>
      <span className="sp" />
      <span className={'savestate' + (saving ? ' busy' : '')} title="작업 내용은 이 브라우저에 자동 저장됩니다 (업로드한 미디어 제외)">
        {saving ? '저장 중…' : savedAt ? `자동 저장 ${timeLabel(savedAt)}` : '자동 저장 켜짐'}
      </span>
      <HardwareModeBadge />
      <div className="grp out">
        <HardwareMenu />
        <button className="ico" data-opens-window onClick={() => void openMonitorWindow()} title="로봇 모니터에 보이는 영상 + UI를 연결된 TV에 전체화면으로 엽니다">TV 모니터</button>
        <button className="ico" data-opens-window onClick={() => void openProjectorWindow()} title="프로젝터 화면을 두 번째 모니터용 별도 창으로 엽니다 (편집기는 그대로)">프로젝터 창</button>
        <button className="ico cta" onClick={openExport} title="현재 시나리오를 16:9 MP4로 내보내기 — 세로 클로즈업 + 4개 시점">영상 내보내기</button>
      </div>
      <div className="grp">
        <button className="ico" onClick={onPresent} title="편집기를 숨기고 재생 화면만 보기">▶ 발표 모드</button>
        <button className={'ico' + (parts ? ' on' : '')} onClick={toggleParts} title="파트 목록: 부품을 보고, 각 부품이 어느 스테이지에 속하는지 바꿉니다">파트</button>
        <button className="ico" onClick={openHelp} title="사용법과 단축키 (?)">? 도움말</button>
      </div>
    </div>
  );
}

export function App() {
  const [tlH, setTlH] = useState(226);
  const [vpW, setVpW] = useState<number | null>(null);
  const showParts = useUi((s) => s.parts);
  const [present, setPresent] = useState(false);

  useEffect(() => {
    startTransport();
    startBoothLink(); // booth dashboard: status + stop/start from the control PC
    startProjectorBroadcast();
    // Same-origin TV popup reads this canvas directly, so its picture is the
    // exact frame used on the 3D robot monitor without a second timing path.
    (window as Window & { __lieuScreenCanvas?: HTMLCanvasElement }).__lieuScreenCanvas = screenOut.canvas;
    startMonitorBroadcast(screenOut.canvas);
    const initHost = window as unknown as { __lieuInitVersion?: string };
    if (initHost.__lieuInitVersion === 'SERVICE_V40') return;
    initHost.__lieuInitVersion = 'SERVICE_V40';
    // A disconnected preview must never open the physical projector window.
    subscribeHardwareOutputs(() => { if (hardwareOutputsEnabled()) void autoOpenProjectorWindow(); });
    if (hardwareOutputsEnabled()) void autoOpenProjectorWindow();
    (async () => {
      const saved = readAutosave();
      let restored = false;
      if (saved) {
        try {
          await useStore.getState().importFile('autosave.lieu.json', new TextEncoder().encode(saved.json).buffer as ArrayBuffer);
          const restoredSeq = useStore.getState().seq;
          const hasLegacyIconEyes = restoredSeq.id === '08_exhibition_final'
            && [...restoredSeq.tracks.eyes.left.keys, ...restoredSeq.tracks.eyes.right.keys]
              .some((key) => key.value.some((row) => row.toString(2).replaceAll('0', '').length > 3));
          const hasWrongFinalProjection = restoredSeq.id === '08_exhibition_final'
            && (!restoredSeq.tracks.projector.clips.length
              || restoredSeq.tracks.projector.clips.some((clip) => clip.assetId === 'media/seatbelt.svg'));
          const hasOldFinalDynamics = restoredSeq.id === '08_exhibition_final'
            && ['[MOTION_V80]', '[NIGHT_DANCE_V4]', '[SHOW_TIMING_V2]', '[BGM_COMEDY_V1]', '[RAIL_DEFAULT_V2]'].some((tag) => !restoredSeq.notes?.includes(tag));
          const needsFinalVoice = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[VOICE_EUNHA_V2]');
          const needsEarlierWeather = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[WEATHER_EARLY_V1]');
          const needsFinalArrivalVoice = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[VOICE_ARRIVAL_FINAL_V1]');
          const needsVoiceRetiming = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[VOICE_TIMING_V3]');
          const needsWeatherVoiceRetiming = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[WEATHER_VOICE_LATE_V1]');
          const needsSeatbeltProjection = restoredSeq.id === '08_exhibition_final' && !restoredSeq.notes?.includes('[SEATBELT_PROJECTION_V1]');
          const hasStaleArrivalVoice = restoredSeq.id === '03_arrival' && restoredSeq.tracks.audio.some((clip) => clip.id === 'lieu_voice_arrival');
          if (restoredSeq.id === '08_exhibition_final'
            && (!restoredSeq.tracks.motion.bodyYaw?.keys.length || hasLegacyIconEyes || hasWrongFinalProjection || hasOldFinalDynamics)) {
            await loadPresetData('08_exhibition_final');
            toast('Final Exhibition을 최신 버전(레일 디폴트 위치·기본 배경음 교체·보라 기본색·날씨 하늘색·공사 주황 로딩·주황/흰색 숨쉬기·우회 주황·부드러운 링·밤 애교·영상 음소거)으로 갱신했습니다.', 'ok', 6000);
          } else if (needsFinalVoice || needsEarlierWeather || needsFinalArrivalVoice || needsVoiceRetiming || needsWeatherVoiceRetiming || needsSeatbeltProjection) {
            const response = await fetch(`${import.meta.env.BASE_URL}examples/08_exhibition_final.lieu.json`, { cache: 'no-store' });
            if (!response.ok) throw new Error(`음성 프리셋 로드 실패 (${response.status})`);
            const preset = validateSequence(await response.json());
            const voices = preset.tracks.audio.filter((clip) => clip.id.startsWith('lieu_voice_'));
            for (const voice of voices) useStore.getState().registerBuiltin(voice.assetId);
            const seatbeltClips = preset.tracks.projector.clips.filter((clip) => clip.id.startsWith('proj_seatbelt_'));
            for (const clip of seatbeltClips) useStore.getState().registerBuiltin(clip.assetId);
            useStore.getState().patchSeq((seq) => {
              seq.tracks.audio = [...seq.tracks.audio.filter((clip) => !clip.id.startsWith('lieu_voice_')), ...voices];
              const bgm = seq.tracks.audio.find((clip) => clip.id === 'bgm_ambient');
              const presetBgm = preset.tracks.audio.find((clip) => clip.id === 'bgm_ambient');
              if (bgm && presetBgm) bgm.gainTrack = presetBgm.gainTrack;
              const night = seq.tracks.audio.find((clip) => clip.id === 'bgm_night');
              const presetNight = preset.tracks.audio.find((clip) => clip.id === 'bgm_night');
              if (night && presetNight) { night.toSec = presetNight.toSec; night.fadeOutSec = presetNight.fadeOutSec; }
              if (needsSeatbeltProjection) {
                seq.tracks.projector.clips = [...seq.tracks.projector.clips.filter((clip) => !clip.id.startsWith('proj_seatbelt_')), ...seatbeltClips]
                  .sort((a, b) => a.fromSec - b.fromSec);
                const latestKeys = preset.tracks.projector.properties.opacity.keys.filter((key) => key.id.startsWith('proj_op_seatbelt_'));
                seq.tracks.projector.properties.opacity.keys = [
                  ...seq.tracks.projector.properties.opacity.keys.filter((key) => !key.id.startsWith('proj_op_seatbelt_')),
                  ...latestKeys,
                ].sort((a, b) => a.tSec - b.tSec);
              }
              if (needsEarlierWeather) {
                for (const axis of ['bodyYaw', 'yawY', 'tiltZ'] as const) {
                  const latest = new Map(preset.tracks.motion[axis]?.keys.map((key) => [key.id, key.tSec]));
                  for (const key of seq.tracks.motion[axis]?.keys ?? []) if (key.tSec >= 27.8 && key.tSec <= 34.2) key.tSec = latest.get(key.id) ?? key.tSec;
                }
                for (const side of ['left', 'right'] as const) {
                  const latest = new Map(preset.tracks.eyes[side].keys.map((key) => [key.id, key.tSec]));
                  for (const key of seq.tracks.eyes[side].keys) if (key.tSec >= 29 && key.tSec <= 34.8) key.tSec = latest.get(key.id) ?? key.tSec;
                }
                const weather = seq.tracks.projector.clips.find((clip) => clip.id === 'proj_weather');
                const presetWeather = preset.tracks.projector.clips.find((clip) => clip.id === 'proj_weather');
                if (weather && presetWeather) { weather.fromSec = presetWeather.fromSec; weather.toSec = presetWeather.toSec; }
                const opacityTimes = new Map(preset.tracks.projector.properties.opacity.keys.map((key) => [key.id, key.tSec]));
                for (const key of seq.tracks.projector.properties.opacity.keys) if (key.id.startsWith('proj_op_weather_')) key.tSec = opacityTimes.get(key.id) ?? key.tSec;
                for (const id of ['fx_greeting_hold', 'fx_cruise_base_in', 'fx_weather_sky', 'fx_cruise_base_mid']) {
                  const effect = seq.tracks.ring24.effects.find((item) => item.id === id);
                  const latest = preset.tracks.ring24.effects.find((item) => item.id === id);
                  if (effect && latest) { effect.fromSec = latest.fromSec; effect.toSec = latest.toSec; }
                }
              }
              seq.notes = `${seq.notes ?? ''}${needsFinalVoice ? ' [VOICE_EUNHA_V2]' : ''}${needsEarlierWeather ? ' [WEATHER_EARLY_V1]' : ''}${needsFinalArrivalVoice ? ' [VOICE_ARRIVAL_FINAL_V1]' : ''}${needsVoiceRetiming ? ' [VOICE_TIMING_V3]' : ''}${needsWeatherVoiceRetiming ? ' [WEATHER_VOICE_LATE_V1]' : ''}${needsSeatbeltProjection ? ' [SEATBELT_PROJECTION_V1]' : ''}`.trim();
            });
            toast('기존 작업에 최신 음성·날씨 타이밍과 마무리 안내를 반영했습니다.', 'ok', 6000);
          } else if (hasStaleArrivalVoice) {
            useStore.getState().patchSeq((seq) => {
              seq.tracks.audio = seq.tracks.audio.filter((clip) => clip.id !== 'lieu_voice_arrival');
              seq.notes = (seq.notes ?? '').replace(' [VOICE_ARRIVAL_V1] 도착과 하차 안내 대사를 작별 인사·문 쪽 안내 장면에 재생합니다.', '');
            });
            toast('하차 안내 음성을 08 전시 시나리오로 옮겼습니다.', 'ok', 6000);
          } else {
            toast(`Restored previous work (${timeLabel(saved.savedAt)}). To start over, press 'New'.`, 'ok', 6000);
          }
          const restoredShow = useStore.getState().seq;
          const danceClip = (clip: { id: string; assetId: string }) =>
            /^proj_night_[012]$/.test(clip.id) && /^media\/aegyo_(stars_[13]|hearts)\.svg$/.test(clip.assetId);
          if (restoredShow.id === '08_exhibition_final' && !restoredShow.notes?.includes('[NIGHT_STARLIGHT_V1]')) {
            useStore.getState().registerBuiltin('media/night_starlight.mp4');
            useStore.getState().patchSeq((seq) => {
              seq.tracks.projector.clips = seq.tracks.projector.clips.filter((clip) => !danceClip(clip) && clip.id !== 'proj_night_starlight');
              seq.tracks.projector.clips.push({ id: 'proj_night_starlight', fromSec: 63, toSec: 82.24, assetId: 'media/night_starlight.mp4', visible: true, loopMedia: true });
              seq.notes = ((seq.notes ?? '') + ' [NIGHT_STARLIGHT_V1]').trim();
            });
          }
          restored = true;
        } catch { /* fall through to preset */ }
      }
      if (!restored) {
        try { await loadPresetData('08_exhibition_final'); }
        catch (error) { toast(`기본 시나리오를 불러오지 못했습니다: ${String(error)}`, 'warn', 10000); }
      }
      startAutosave();
    })();
  }, []);

  // Release the motors when the page is actually going away. Merely hidden pages
  // keep playing (the transport ticks from a worker), and a page that stalls is
  // caught by the motors' bus watchdog and the controller's release in this page.
  // The U2D2 controller lives in this page, so torque goes off first, unconditionally.
  useEffect(() => {
    const safe = () => {
      emergencyTorqueOff();
      if (!hardwareOutputsEnabled()) return;
      setHardwareOutputsEnabled(false);
      void holdAllMotors();
      void disconnectHw('창 닫힘 — 출력 잠김');
    };
    window.addEventListener('pagehide', safe);
    return () => window.removeEventListener('pagehide', safe);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useUi.getState().dialog || useUi.getState().help) return;
      const tag = (e.target as HTMLElement)?.tagName; const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      const s = useStore.getState();
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveJson(); }
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? s.redo() : s.undo(); }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); s.redo(); }
      else if (!typing && (e.key === '?' || (e.key === '/' && e.shiftKey))) { e.preventDefault(); openHelp(); }
      else if (!typing && e.code === 'Space') { e.preventDefault(); unlockAudio(); s.playing || s.preparing ? s.pause() : playWithFinalMonitor(); }
      else if (!typing && e.key === 'ArrowLeft') s.setTime(s.tSec - 1 / 30);
      else if (!typing && e.key === 'ArrowRight') s.setTime(s.tSec + 1 / 30);
      else if (e.key === 'Escape') { setPresent(false); useUi.setState({ parts: false }); }
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** Drag a splitter: `apply` gets the pointer delta from where the drag started. The page is locked to the resize cursor meanwhile. */
  const drag = (e: React.MouseEvent, cls: 'rs-col' | 'rs-row', apply: (dx: number, dy: number) => void) => {
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY;
    document.body.classList.add('resizing', cls);
    const mv = (ev: MouseEvent) => apply(ev.clientX - x0, ev.clientY - y0);
    const up = () => { document.body.classList.remove('resizing', cls); window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
  };
  const startResize = (e: React.MouseEvent) => {
    const h0 = tlH;
    drag(e, 'rs-row', (_dx, dy) => setTlH(Math.max(120, Math.min(window.innerHeight - 200, h0 - dy))));
  };
  const startVResize = (e: React.MouseEvent) => {
    const w0 = vpW ?? Math.round(window.innerWidth * 0.4);
    drag(e, 'rs-col', (dx) => setVpW(Math.max(280, Math.min(window.innerWidth - 520, w0 + dx))));
  };

  return (
    <>
      <div className={'app' + (present ? ' present' : '')} style={{ ['--tl-h' as string]: tlH + 'px', ...(vpW ? { ['--vp-w' as string]: vpW + 'px' } : {}) }}>
        <TopBar onPresent={() => setPresent(true)} />
        <Viewport />
        <div className="vsplit" onMouseDown={startVResize} title="Drag to resize the 3D view" />
        <div className="work">
          <Inspector />
          <div className="resizer" onMouseDown={startResize} onDoubleClick={() => setTlH((h) => (h > 200 ? 130 : 320))} title="Drag to resize the timeline · double-click to collapse / restore" />
          <Timeline />
        </div>
        {showParts && !present && <div className="treepop"><SceneTree /></div>}
        <div className="presentbar"><PresentBar onExit={() => setPresent(false)} /></div>
      </div>
      <Dialogs />
      <ExportDialog />
      <FinalMonitor />
    </>
  );
}

function PresentBar({ onExit }: { onExit: () => void }) {
  const playing = useStore((s) => s.playing), preparing = useStore((s) => s.preparing), t = useStore((s) => s.tSec), dur = useStore((s) => s.seq.durationSec);
  const s = useStore.getState();
  return (
    <>
      <button className={'playbtn' + (playing || preparing ? ' on' : '')} onClick={() => { unlockAudio(); playing || preparing ? s.pause() : playWithFinalMonitor(); }}>{preparing ? '… 자리 잡는 중' : playing ? '❚❚ Pause' : '▶ Play'}</button>
      <button onClick={() => useStore.getState().stop()}>■ Stop</button>
      <span>{t.toFixed(2)} / {dur}s</span><span style={{ flex: 1 }} />
      <HardwareModeBadge /><button onClick={onExit}>Back to editing (Esc)</button>
    </>
  );
}
