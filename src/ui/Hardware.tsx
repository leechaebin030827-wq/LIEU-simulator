import { useEffect, useState, useSyncExternalStore } from 'react';
import { armHardwarePlayback, clearHwMessageLog, connectLights, connectMotors, disconnectHw, formatHwReport, getHwStatus, hwMessageLog, hwSupported, offHardware, returnToZero, subscribeHw, type SafeAxis } from '../runtime/hardware';
import { Menu, MenuKeep } from './Menu';
import { useStore } from '../store';
import { unlockAudio } from '../runtime/audio';

const LABEL: Record<SafeAxis, string> = { yaw: 'Yaw', tilt: 'Tilt', body: 'Body', rail: 'Rail' };
// Half a motor turn either side of the 0 pose, rounded down: placed inside this, ZERO_RETURN HAND finds the exact turn.
const HAND_RANGE: Record<SafeAxis, string> = { yaw: '고개 정면 ±25°', tilt: '고개 수평', body: '몸통 정면 ±45°', rail: '레일 기본 위치 ±2.5cm' };

export function HardwareModeBadge() {
  const state = useSyncExternalStore(subscribeHw, getHwStatus);
  if (!state.motors) return <span className="badge hardware locked">OUTPUT LOCKED</span>;
  const active = state.activeAxis || state.playbackArmed;
  return <button className={'badge hardware ' + (active ? 'active' : 'locked')} onClick={() => void offHardware()} title="즉시 전체 토크 OFF">
    {state.playbackArmed ? 'TIMELINE READY · OFF' : state.activeAxis ? `${state.activeAxis.toUpperCase()} ACTIVE · OFF` : 'HW SAFE · LOCKED'}
  </button>;
}

/** Copies text to the clipboard (with a fallback for pages where the async API is unavailable) and says "복사됨" for a moment. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

export function CopyButton({ text, label = '복사', disabled, className = 'linkbtn', title }: { text: () => string; label?: string; disabled?: boolean; className?: string; title?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  useEffect(() => { if (state === 'idle') return; const t = setTimeout(() => setState('idle'), 1500); return () => clearTimeout(t); }, [state]);
  return <button className={className} disabled={disabled} title={title} onClick={() => void copyText(text()).then((ok) => setState(ok ? 'done' : 'fail'))}>
    {state === 'done' ? '복사됨 ✓' : state === 'fail' ? '복사 실패' : label}
  </button>;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString('ko-KR', { hour12: false });

/** Every message the hardware link has shown, newest first, selectable; the whole report copies with one button. */
function HwMessageLog() {
  // The status object is replaced on every emit (and so on every new message): subscribing to it re-renders this list.
  useSyncExternalStore(subscribeHw, getHwStatus);
  const log = hwMessageLog();
  const rows = [...log].reverse();
  return (
    <details className="hwfold">
      <summary>메시지 기록 ({log.length})</summary>
      <div style={{ display: 'flex', gap: 10, marginBottom: 6 }}>
        <CopyButton text={formatHwReport} label="전체 복사 (상태 + 메시지 + 문제 기록)" />
        <button className="linkbtn" disabled={!log.length} onClick={clearHwMessageLog}>지우기</button>
      </div>
      {!rows.length && <div className="dim small">아직 메시지가 없습니다.</div>}
      {rows.length > 0 && <div className="hwlog">
        {rows.map((e, i) => <div key={log.length - i}><span className="dim">{clock(e.at)}</span> {e.text}</div>)}
      </div>}
    </details>
  );
}

function AxisReadout({ axis }: { axis: SafeAxis }) {
  const state = useSyncExternalStore(subscribeHw, getHwStatus);
  return (
    <div className="mcard">
      <div className="mhead"><b>{LABEL[axis]}</b><span>raw {state.raw[axis] ?? '—'}</span></div>
      <small>4축 Sync Write</small>
    </div>
  );
}

export function HardwareMenu() {
  const state = useSyncExternalStore(subscribeHw, getHwStatus);
  const supported = hwSupported();
  const playing = useStore((store) => store.playing);
  const preparing = useStore((store) => store.preparing);
  const tSec = useStore((store) => store.tSec);
  return (
    <Menu label="하드웨어" title="U2D2 모터 · UNO R4 눈·링 안전 제어" align="right" width={468}>
      <MenuKeep>
        <div className="hwpanel">
          <section className="hwstep current">
            <div className="hwstephead"><span className="hwstepnum">8</span><div><b>U2D2 동기 제어</b><small className="hwmsg" title="드래그해서 선택할 수 있습니다">{state.message}</small></div>
              <CopyButton text={formatHwReport} title="현재 상태 · 메시지 기록 · 문제 기록을 한 번에 복사" />
            </div>
            {!supported && <p className="hwwarn">이 브라우저는 USB 시리얼 연결을 지원하지 않습니다. Chrome 또는 Edge에서 이 주소를 열어주세요.</p>}
            <div className="hwtransport">
              {state.motors ? <span>✓ U2D2 모터</span>
                : <button className="hwprimary" disabled={!supported || state.busy} onClick={() => void connectMotors()}>{supported ? 'U2D2 연결 (모터)' : 'Chrome/Edge 필요'}</button>}
              {state.lights ? <span>✓ UNO R4 눈·링</span>
                : <button className="hwprimary" disabled={!supported || state.busy} onClick={() => void connectLights()}>{supported ? 'UNO R4 연결 (눈·링)' : 'Chrome/Edge 필요'}</button>}
              {state.connected && <button className="linkbtn" onClick={() => void disconnectHw()}>모두 연결 해제</button>}
            </div>
          </section>
          {state.motors && <section className={'hwstep' + (state.needsZero.length ? ' current' : '')}>
            <div className="hwstephead"><span className="hwstepnum">{state.needsZero.length ? '!' : '0'}</span><div><b>0 자세</b>
              <small>{state.needsZero.length ? `0점 확인 필요: ${state.needsZero.map((a) => LABEL[a]).join(', ')} — 누르면 회전 수를 스스로 찾아 0 자세로 돌아옵니다.` : '누르면 0 자세로 천천히 돌아와 0점을 확인하고 토크를 풉니다.'}</small></div></div>
            <button className="hwprimary wide" disabled={!!state.activeAxis || state.zeroReturning || playing || preparing} onClick={() => returnToZero()}>{state.zeroReturning ? '0 자세로 돌아가는 중…' : '0 자세로 돌아가기'}</button>
            {state.zeroHand.length > 0 && <>
              <p className="hwwarn">{state.zeroHand.map((a) => LABEL[a]).join(', ')}: 전원이 꺼진 사이 움직여서 몇 바퀴째인지 스스로 알 수 없습니다. 토크가 꺼진 지금 이 축만 손으로 대략 맞춰 주세요 ({state.zeroHand.map((a) => HAND_RANGE[a]).join(', ')} 안). 나머지는 로봇이 정확히 맞춥니다.</p>
              <button className="hwprimary wide" disabled={!!state.activeAxis || state.zeroReturning || playing || preparing} onClick={() => returnToZero(true)}>손으로 대략 맞춤 · 0 자세로 돌아가기</button>
            </>}
          </section>}
          {state.motors && <section className="hwstep current">
            <div className="hwstephead"><span className="hwstepnum">▶</span><div><b>4축 타임라인</b><small>실측 전체 좌표를 4축 Sync Write로 동시에 전송합니다.</small></div></div>
            {state.playbackArmed
              ? <button className="estop wide" onClick={() => void offHardware()}>4축 타임라인 OFF</button>
              : <button className="hwprimary wide" disabled={!!state.activeAxis || state.needsZero.length > 0 || state.zeroReturning} onClick={() => void armHardwarePlayback()}>4축 타임라인 준비</button>}
            <div className="hwtransport">
              <button onClick={() => useStore.getState().stop()}>■ 0초로 이동</button>
              <button className="hwprimary" disabled={!state.playbackArmed || state.zeroReturning || playing || preparing} onClick={() => { unlockAudio(); useStore.getState().play(); }}>{preparing ? '자리 잡는 중…' : '▶ 재생'}</button>
              <button disabled={!playing && !preparing} onClick={() => useStore.getState().pause()}>❚❚ 일시정지</button>
              <span>{tSec.toFixed(1)}초</span>
            </div>
          </section>}
          <section className="hwstep motors">
            {(['yaw', 'tilt', 'body', 'rail'] as SafeAxis[]).map((axis) => <AxisReadout key={axis} axis={axis} />)}
            <p className="hwwarn">모든 동작 프레임은 U2D2에서 4축 Sync Write로 동시에 전송됩니다. 페이지가 2초 이상 멈추면 모터가 정지하고 전체 토크가 해제되며, 창을 닫으면 즉시 토크가 꺼집니다.</p>
            <HwMessageLog />
          </section>
        </div>
      </MenuKeep>
    </Menu>
  );
}
