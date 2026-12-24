import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { toast } from './ui-store';
import { useExp } from './exportUi';
import { exportFileName, exportMultiViewMp4, exportScenarioMp3, type ExportMode } from '../runtime/videoExport';
import { layout, views, SIZES, type SizeKey } from '../runtime/exportViews';
import { elapsedAtScenarioTime } from '../runtime/playbackRate';

const MM = (t: number) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;

/** Little diagram of the video layout: tall close-up on the left, four views in a 2x2 beside it. */
function LayoutMap({ size }: { size: SizeKey }) {
  const L = layout(size), vs = views(size), s = 100 / L.w;
  return (
    <div className="expmap" style={{ aspectRatio: '16 / 9' }}>
      {vs.map((v) => (
        <div key={v.id} className={'expcell' + (v.id === 'closeup' ? ' tall' : '')} style={{ left: v.rect.x * s + '%', top: (v.rect.y / L.h) * 100 + '%', width: v.rect.w * s + '%', height: (v.rect.h / L.h) * 100 + '%' }}>
          <b>{v.label}</b><small>{v.sub}</small>
        </div>
      ))}
      <div className="expbar" style={{ left: L.barRect.x * s + '%', top: (L.barRect.y / L.h) * 100 + '%', width: L.barRect.w * s + '%', height: (L.barRect.h / L.h) * 100 + '%' }}>title · scene · time</div>
    </div>
  );
}

export function ExportDialog() {
  const open = useExp((s) => s.open);
  const seq = useStore((s) => s.seq);
  const [mode, setMode] = useState<ExportMode>('multi');
  const [size, setSize] = useState<SizeKey>('1080p');
  const [audio, setAudio] = useState(true);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState({ p: 0, phase: '' });
  const sig = useRef({ cancelled: false });
  const prev = useRef<HTMLCanvasElement>(null);
  const started = useRef(0);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) useExp.setState({ open: false }); };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, [open, busy]);
  if (!open) return null;
  const name = exportFileName(seq, size, mode);
  const start = async () => {
    sig.current = { cancelled: false }; setBusy(true); setProg({ p: 0, phase: 'Preparing' }); started.current = performance.now();
    try {
      const run = mode === 'mp3' ? exportScenarioMp3 : exportMultiViewMp4;
      const blob = await run({ mode, size, audio, preview: prev.current, signal: sig.current, onProgress: (p, phase) => setProg({ p, phase }) });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`Exported → ${name} (${(blob.size / 1048576).toFixed(1)} MB, check your Downloads folder)`, 'ok', 6000);
      useExp.setState({ open: false });
    } catch (x) {
      if (!sig.current.cancelled) toast(`Export failed: ${String((x as Error)?.message ?? x)}`, 'warn', 8000); else toast('Export cancelled', 'info');
    } finally { setBusy(false); }
  };
  const el = (performance.now() - started.current) / 1000, eta = prog.p > 0.03 ? el / prog.p - el : 0;
  return (
    <div className="overlay" onMouseDown={() => { if (!busy) useExp.setState({ open: false }); }}>
      <div className="modal exportdlg" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <h2>시나리오 내보내기</h2>
        <label>출력 형식 <select disabled={busy} value={mode} onChange={e => { const next = e.target.value as ExportMode; setMode(next); setAudio(next === 'multi'); }}>
          <option value="multi">멀티뷰 영상 · MP4</option>
          <option value="monitor">모니터 화면 · MP4</option>
          <option value="mp3">전체 음성 · MP3</option>
        </select></label>
        {mode === 'multi' ? <LayoutMap size={size} /> : <p className="dim">{mode === 'monitor' ? '승객 모니터에 표시되는 세로 화면을 저장합니다.' : '대사, 효과음, 배경음을 재생 타이밍에 맞춰 한 파일에 담습니다.'}</p>}
        {!busy ? (
          <>
            {mode !== 'mp3' && <div className="exprow">
              <label>Size<select value={size} onChange={(e) => setSize(e.target.value as SizeKey)}>{(Object.keys(SIZES) as SizeKey[]).map((k) => <option key={k} value={k}>{mode === 'monitor' ? SIZES[k].h : SIZES[k].w} × {mode === 'monitor' ? SIZES[k].w : SIZES[k].h} ({k})</option>)}</select></label>
              <label className="chk"><input type="checkbox" checked={audio} onChange={(e) => setAudio(e.target.checked)} />소리 포함</label>
            </div>}
            <div className="expfile"><span>File</span><code>{name}</code></div>
            <p className="dim small">{seq.title} · {MM(elapsedAtScenarioTime(seq, seq.durationSec))} · {mode === 'mp3' ? '스테레오 192 kbps' : '30 fps'}</p>
            <div className="modal-actions"><button onClick={() => useExp.setState({ open: false })}>Cancel</button><button className="on" autoFocus onClick={() => void start()}>{mode === 'mp3' ? 'MP3' : 'MP4'} 내보내기</button></div>
          </>
        ) : (
          <>
            {mode !== 'mp3' && <canvas ref={prev} className="expprev" style={mode === 'monitor' ? { aspectRatio: '9 / 16', width: 'auto', maxHeight: '40vh', margin: '0 auto' } : undefined} width={mode === 'monitor' ? 202 : 640} height={360} />}
            <div className="expbarwrap"><div style={{ width: Math.round(prog.p * 100) + '%' }} /></div>
            <div className="expstat"><span>{prog.phase}</span><span>{Math.round(prog.p * 100)}%{eta > 1 ? ` · about ${Math.ceil(eta)}s left` : ''}</span></div>
            <div className="modal-actions"><button onClick={() => { sig.current.cancelled = true; }}>Cancel</button></div>
          </>
        )}
      </div>
    </div>
  );
}
