'use client';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Activity, Check, ClipboardCopy, Loader2, Maximize, Minimize, Pause, PictureInPicture2, Play, RotateCcw, RotateCw, Settings, Volume2, VolumeX } from 'lucide-react';

export type QualityOption = { id: number; label: string };
export type Marker = { id: string; kind: 'chapter' | 'moment'; title: string; start_seconds: number };
type ShakaStats = Record<string, number>;

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const RATE_KEY = 'archai.player.rate';

function fmt(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

/** Builds a plain-text support report (device, GPU, DRM capabilities and live playback quality). It contains no tokens, URLs or personal data. */
async function collectDiagnostics(video: HTMLVideoElement | null, stats: ShakaStats | null): Promise<string> {
  const lines: string[] = ['Archai player diagnostics', `Time: ${new Date().toISOString()}`, `UA: ${navigator.userAgent}`];
  lines.push(`Screen: ${screen.width}x${screen.height} @${window.devicePixelRatio}x, cores ${navigator.hardwareConcurrency ?? '?'}, memory ${(navigator as unknown as { deviceMemory?: number }).deviceMemory ?? '?'} GB`);
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    lines.push(`GPU: ${gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'n/a'}`);
  } catch { lines.push('GPU: n/a'); }
  const probe = async (robustness: string, scheme: string) => {
    try {
      await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
        initDataTypes: ['cenc'],
        videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.64001f"', robustness, encryptionScheme: scheme } as MediaKeySystemMediaCapability],
        audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness: 'SW_SECURE_CRYPTO', encryptionScheme: scheme } as MediaKeySystemMediaCapability],
      }]);
      return 'yes';
    } catch { return 'no'; }
  };
  for (const scheme of ['cbcs', 'cenc']) {
    const results = [];
    for (const robustness of ['', 'SW_SECURE_DECODE', 'HW_SECURE_ALL']) results.push(`${robustness || 'default'}=${await probe(robustness, scheme)}`);
    lines.push(`Widevine H.264 ${scheme}: ${results.join(', ')}`);
  }
  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'media-source',
      video: { contentType: 'video/mp4; codecs="avc1.64001f"', width: 1280, height: 720, bitrate: 3_500_000, framerate: 30 },
      keySystemConfiguration: { keySystem: 'com.widevine.alpha', initDataType: 'cenc', video: { robustness: '', encryptionScheme: 'cbcs' } } as MediaCapabilitiesKeySystemConfiguration,
    });
    lines.push(`Decode 720p H.264 + Widevine cbcs: supported=${info.supported} smooth=${info.smooth} powerEfficient=${info.powerEfficient}`);
  } catch (e) { lines.push(`Decode capability: n/a (${String((e as Error)?.name ?? e)})`); }
  if (video) {
    const q = video.getVideoPlaybackQuality?.();
    lines.push(`Video: ${video.videoWidth}x${video.videoHeight}, time ${video.currentTime.toFixed(1)}s, rate ${video.playbackRate}x, readyState ${video.readyState}`);
    lines.push(`Frames: total ${q?.totalVideoFrames ?? '?'}, dropped ${q?.droppedVideoFrames ?? '?'}, corrupted ${q?.corruptedVideoFrames ?? '?'}`);
  }
  if (stats) lines.push(`Shaka: stream ${Math.round((stats.streamBandwidth ?? 0) / 1000)} kbps, estimated ${Math.round((stats.estimatedBandwidth ?? 0) / 1000)} kbps, stalls ${stats.stallsDetected ?? 0}, buffering ${Math.round(stats.bufferingTime ?? 0)} s`);
  return lines.join('\n');
}

/**
 * Custom player controls: play/pause, seek, 10s skip, volume, speed (0.5-2x, remembered), quality (Auto + fixed renditions),
 * fullscreen (on the protected container so the watermark stays), buffering indicator and a diagnostics overlay.
 * Seeking is disabled when the lesson forbids it; the player component additionally enforces that server-side setting.
 */
export function PlayerControls({ videoRef, boxRef, videoKey, seekAllowed, locale, qualities, quality, onQuality, activeHeight, getStats, pipAllowed = false, markers = [] }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  boxRef: RefObject<HTMLDivElement | null>;
  videoKey: string;
  seekAllowed: boolean;
  locale: string;
  qualities: QualityOption[];
  quality: number;
  onQuality: (id: number) => void;
  activeHeight: number | null;
  getStats: () => ShakaStats | null;
  pipAllowed?: boolean;
  markers?: Marker[];
}) {
  const ar = locale === 'ar';
  const L = {
    play: ar ? 'تشغيل' : 'Play', pause: ar ? 'إيقاف مؤقت' : 'Pause', back: ar ? 'رجوع 10 ثوانٍ' : 'Back 10 seconds', fwd: ar ? 'تقديم 10 ثوانٍ' : 'Forward 10 seconds',
    mute: ar ? 'كتم الصوت' : 'Mute', unmute: ar ? 'تشغيل الصوت' : 'Unmute', volume: ar ? 'مستوى الصوت' : 'Volume', seek: ar ? 'شريط التقدّم' : 'Seek',
    settings: ar ? 'الإعدادات' : 'Settings', speed: ar ? 'سرعة التشغيل' : 'Playback speed', quality: ar ? 'الجودة' : 'Quality', auto: ar ? 'تلقائي' : 'Auto',
    normal: ar ? 'عادي' : 'Normal', fullscreen: ar ? 'ملء الشاشة' : 'Fullscreen', exit: ar ? 'إغلاق ملء الشاشة' : 'Exit fullscreen', stats: ar ? 'إحصاءات التشغيل' : 'Playback stats',
    buffering: ar ? 'جارٍ التحميل…' : 'Buffering…', pip: ar ? 'نافذة عائمة' : 'Floating window',
  };
  const [state, setState] = useState({ playing: false, time: 0, duration: 0, buffered: 0, waiting: false, started: false });
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [menu, setMenu] = useState(false);
  const [visible, setVisible] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [statsText, setStatsText] = useState<string[]>([]);
  const [decodeHint, setDecodeHint] = useState(false);
  const [copied, setCopied] = useState<'idle' | 'busy' | 'done'>('idle');
  const menuRef = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  menuRef.current = menu;

  const reveal = useCallback(() => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      const v = videoRef.current;
      if (v && !v.paused && !menuRef.current) setVisible(false);
    }, 3000);
  }, [videoRef]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const bufferedAhead = () => {
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.25 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i);
      return v.currentTime;
    };
    const sync = () => setState((prev) => ({ ...prev, playing: !v.paused && !v.ended, time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0, buffered: bufferedAhead() }));
    const onWaiting = () => setState((prev) => ({ ...prev, waiting: true }));
    const onReady = () => setState((prev) => ({ ...prev, waiting: false }));
    const onPlay = () => { setState((prev) => ({ ...prev, started: true, playing: true })); reveal(); };
    const onPause = () => { setState((prev) => ({ ...prev, playing: false })); setVisible(true); };
    const onVolume = () => { setVolume(v.volume); setMuted(v.muted || v.volume === 0); };
    // Shaka sets playbackRate to 0 while it buffers: that is not the viewer's speed, so never show or store it.
    const onRate = () => { if (v.playbackRate > 0) setRate(v.playbackRate); };
    const applySavedRate = () => {
      try { const saved = Number(window.localStorage.getItem(RATE_KEY)); if (SPEEDS.includes(saved)) v.playbackRate = saved; } catch { /* storage unavailable */ }
      sync(); onVolume(); onRate();
    };
    const events: [string, EventListener][] = [['timeupdate', sync], ['durationchange', sync], ['progress', sync], ['seeked', sync], ['loadedmetadata', applySavedRate],
      ['waiting', onWaiting], ['stalled', onWaiting], ['playing', onReady], ['canplay', onReady], ['seeked', onReady], ['play', onPlay], ['pause', onPause], ['ended', onPause], ['volumechange', onVolume], ['ratechange', onRate]];
    for (const [name, fn] of events) v.addEventListener(name, fn);
    sync(); onVolume(); onRate();
    return () => { for (const [name, fn] of events) v.removeEventListener(name, fn); };
  }, [videoRef, videoKey, reveal]);

  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement === boxRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => { document.removeEventListener('fullscreenchange', onFs); if (hideTimer.current) clearTimeout(hideTimer.current); };
  }, [boxRef]);

  useEffect(() => {
    if (!showStats) return;
    const tick = () => {
      const v = videoRef.current;
      const s = getStats();
      if (!v) return;
      const q = v.getVideoPlaybackQuality?.();
      const ahead = Math.max(0, state.buffered - v.currentTime);
      const mbps = (n?: number) => (n ? `${(n / 1e6).toFixed(2)} Mbps` : '-');
      setStatsText([
        `${ar ? 'الدقة' : 'Resolution'}: ${v.videoWidth || '-'}×${v.videoHeight || '-'}`,
        `${ar ? 'معدل الفيديو' : 'Stream'}: ${mbps(s?.streamBandwidth)}`,
        `${ar ? 'سرعة الاتصال المقدّرة' : 'Est. bandwidth'}: ${mbps(s?.estimatedBandwidth)}`,
        `${ar ? 'مخزّن مسبقًا' : 'Buffer ahead'}: ${ahead.toFixed(1)} s`,
        `${ar ? 'إطارات مفقودة' : 'Dropped frames'}: ${q?.droppedVideoFrames ?? s?.droppedFrames ?? 0} / ${q?.totalVideoFrames ?? s?.decodedFrames ?? 0}`,
        `${ar ? 'إطارات تالفة' : 'Corrupted frames'}: ${q?.corruptedVideoFrames ?? 0}`,
        `${ar ? 'مرات التقطيع' : 'Stalls'}: ${s?.stallsDetected ?? 0}`,
      ]);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [showStats, getStats, videoRef, ar, state.buffered]);

  const copyDiagnostics = async () => {
    setCopied('busy');
    const report = await collectDiagnostics(videoRef.current, getStats());
    try { await navigator.clipboard.writeText(report); setCopied('done'); } catch { window.prompt('Copy:', report); setCopied('idle'); return; }
    setTimeout(() => setCopied('idle'), 2500);
  };
  // Tell the viewer when THEIR device cannot decode the stream (corrupted/dropped frames) instead of leaving a garbled picture unexplained.
  useEffect(() => {
    if (!state.playing || decodeHint) return;
    const id = setInterval(() => {
      const q = videoRef.current?.getVideoPlaybackQuality?.();
      if (!q || q.totalVideoFrames < 90) return;
      if (q.corruptedVideoFrames > 2 || q.droppedVideoFrames / q.totalVideoFrames > 0.25) setDecodeHint(true);
    }, 2000);
    return () => clearInterval(id);
  }, [state.playing, decodeHint, videoRef]);

  const togglePip = () => {
    const v = videoRef.current;
    if (!v) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined);
    else void v.requestPictureInPicture?.().catch(() => undefined);
  };
  const chapters = markers.filter((m) => m.kind === 'chapter').sort((a, b) => a.start_seconds - b.start_seconds);
  const currentChapter = [...chapters].reverse().find((c) => c.start_seconds <= state.time);
  const toggle = () => { const v = videoRef.current; if (!v) return; if (v.paused) void v.play().catch(() => undefined); else v.pause(); reveal(); };
  const jump = (d: number) => { const v = videoRef.current; if (!v || !seekAllowed) return; v.currentTime = Math.max(0, Math.min(v.duration || 1e9, v.currentTime + d)); reveal(); };
  const setSpeed = (r: number) => { const v = videoRef.current; if (!v) return; v.playbackRate = r; try { window.localStorage.setItem(RATE_KEY, String(r)); } catch { /* ignore */ } };
  const toggleFullscreen = () => {
    const box = boxRef.current;
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (document.fullscreenElement) { void document.exitFullscreen().catch(() => undefined); return; }
    if (box?.requestFullscreen) void box.requestFullscreen().catch(() => undefined);
    else v?.webkitEnterFullscreen?.(); // iPhone Safari only fullscreens the <video> element itself
  };

  const pct = (n: number) => (state.duration > 0 ? Math.min(100, Math.max(0, (n / state.duration) * 100)) : 0);
  const autoLabel = activeHeight ? `${L.auto} (${activeHeight}p)` : L.auto;
  const currentQualityLabel = quality === -1 ? (activeHeight ? `${activeHeight}p` : L.auto) : (qualities.find((q) => q.id === quality)?.label.split(' · ')[1] ?? L.auto);
  const iconBtn = 'inline-flex h-10 w-10 items-center justify-center rounded-md text-white transition-colors hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-arc disabled:opacity-40 sm:h-9 sm:w-9';

  return (
    <div className="absolute inset-0" onPointerMove={reveal} onPointerDown={reveal} onFocus={reveal}>
      <button type="button" aria-label={state.playing ? L.pause : L.play} className="absolute inset-0 h-full w-full cursor-pointer bg-transparent" onClick={toggle} onDoubleClick={toggleFullscreen} tabIndex={-1} />
      {state.waiting && <div className="pointer-events-none absolute inset-0 grid place-items-center"><span className="flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 text-sm text-white"><Loader2 className="h-4 w-4 animate-spin" />{L.buffering}</span></div>}
      {!state.started && !state.waiting && <div className="pointer-events-none absolute inset-0 grid place-items-center"><span className="grid h-16 w-16 place-items-center rounded-full bg-arc text-carbon shadow-[var(--glow)]"><Play className="h-7 w-7 translate-x-0.5" fill="currentColor" /></span></div>}
      {decodeHint && (
        <div role="alert" dir={ar ? 'rtl' : 'ltr'} className="absolute inset-x-2 top-9 z-20 rounded-lg border border-warn/50 bg-black/85 p-2.5 text-xs leading-5 text-white">
          <p className="font-semibold text-warn">{ar ? 'جهازك يواجه صعوبة في عرض الفيديو' : 'Your device is struggling to display this video'}</p>
          <p className="mt-0.5 text-white/85">{ar ? 'جرّب: إيقاف "استخدام تسريع الرسومات" من إعدادات Chrome (النظام)، ثم إعادة تشغيل المتصفح، أو اختر جودة أقل، أو جرّب Edge.' : 'Try turning off "Use graphics acceleration when available" in Chrome settings (System) and restarting, pick a lower quality, or try Edge.'}</p>
          <button type="button" onClick={() => setDecodeHint(false)} className="mt-1 rounded bg-white/15 px-2 py-0.5 text-[11px] hover:bg-white/25">{ar ? 'إغلاق' : 'Dismiss'}</button>
        </div>
      )}
      {showStats && <div dir="ltr" className={`pointer-events-none absolute start-2 top-10 z-10 space-y-0.5 rounded-md bg-black/75 p-2 font-mono text-[11px] leading-4 text-white ${menu ? 'hidden sm:block' : ''}`}>{statsText.map((line) => <p key={line}>{line}</p>)}</div>}

      <div dir="ltr" className={`absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/85 via-black/50 to-transparent px-2 pb-1.5 pt-8 transition-opacity duration-200 sm:px-3 ${visible || !state.playing || menu ? 'opacity-100' : 'pointer-events-none opacity-0'}`}>
        <div className="group relative mx-1 h-5">
          <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/25 transition-all group-hover:h-1.5">
            <div className="absolute inset-y-0 start-0 rounded-full bg-white/35" style={{ width: `${pct(state.buffered)}%` }} />
            <div className="absolute inset-y-0 start-0 rounded-full bg-arc" style={{ width: `${pct(state.time)}%` }} />
          </div>
          {state.duration > 0 && markers.map((m) => (
            <span key={m.id} aria-hidden title={m.title} className={`pointer-events-none absolute top-1/2 h-2.5 w-0.5 -translate-y-1/2 rounded-sm ${m.kind === 'chapter' ? 'bg-white' : 'bg-warn'}`} style={{ left: `${pct(m.start_seconds)}%` }} />
          ))}
          <input type="range" min={0} max={state.duration || 0} step={0.1} value={Math.min(state.time, state.duration || 0)} disabled={!seekAllowed || !state.duration} aria-label={L.seek}
            onChange={(e) => { const v = videoRef.current; if (v && seekAllowed) v.currentTime = Number(e.target.value); }}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" />
        </div>
        <div className="flex items-center gap-0.5 text-white">
          <button type="button" className={iconBtn} onClick={toggle} aria-label={state.playing ? L.pause : L.play}>{state.playing ? <Pause className="h-5 w-5" fill="currentColor" /> : <Play className="h-5 w-5" fill="currentColor" />}</button>
          {seekAllowed && <button type="button" className={`${iconBtn} hidden sm:inline-flex`} onClick={() => jump(-10)} aria-label={L.back}><RotateCcw className="h-4 w-4" /></button>}
          {seekAllowed && <button type="button" className={`${iconBtn} hidden sm:inline-flex`} onClick={() => jump(10)} aria-label={L.fwd}><RotateCw className="h-4 w-4" /></button>}
          <button type="button" className={iconBtn} onClick={() => { const v = videoRef.current; if (v) v.muted = !v.muted; }} aria-label={muted ? L.unmute : L.mute}>{muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}</button>
          <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label={L.volume} onChange={(e) => { const v = videoRef.current; if (!v) return; v.volume = Number(e.target.value); v.muted = Number(e.target.value) === 0; }} className="hidden h-1 w-20 cursor-pointer accent-[#2ED2FF] md:block" />
          <span className="num ms-2 whitespace-nowrap text-xs tabular-nums text-white/90">{fmt(state.time)} / {fmt(state.duration)}</span>
          {currentChapter && <span dir="auto" className="ms-3 hidden max-w-[14rem] truncate text-xs text-white/70 md:inline">{currentChapter.title}</span>}
          <span className="flex-1" />
          <button type="button" className="mx-0.5 hidden h-9 items-center rounded-md px-2 text-xs font-semibold text-white hover:bg-white/15 sm:inline-flex" onClick={() => setMenu((m) => !m)} aria-label={L.speed}>{rate === 1 ? '1×' : `${rate}×`}</button>
          <button type="button" className="mx-0.5 hidden h-9 items-center rounded-md px-2 text-xs font-semibold text-white hover:bg-white/15 sm:inline-flex" onClick={() => setMenu((m) => !m)} aria-label={L.quality}>{currentQualityLabel}</button>
          <button type="button" className={iconBtn} onClick={() => setMenu((m) => !m)} aria-label={L.settings} aria-expanded={menu} aria-haspopup="menu"><Settings className="h-5 w-5" /></button>
          {pipAllowed && typeof document !== 'undefined' && document.pictureInPictureEnabled && <button type="button" className={`${iconBtn} hidden sm:inline-flex`} onClick={togglePip} aria-label={L.pip}><PictureInPicture2 className="h-5 w-5" /></button>}
          <button type="button" className={iconBtn} onClick={toggleFullscreen} aria-label={fullscreen ? L.exit : L.fullscreen}>{fullscreen ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}</button>
        </div>
      </div>

      {menu && (
        <div role="menu" dir={ar ? 'rtl' : 'ltr'} className="absolute bottom-16 end-2 z-20 max-h-[calc(100%-4.5rem)] w-[min(18rem,calc(100%-1rem))] overflow-y-auto rounded-lg border border-white/15 bg-black/90 p-2 text-sm text-white shadow-2xl backdrop-blur">
          <p className="px-2 pb-1 pt-1 text-xs font-semibold text-white/60">{L.speed}</p>
          <div className="grid grid-cols-4 gap-1">
            {SPEEDS.map((r) => <button key={r} type="button" role="menuitemradio" aria-checked={rate === r} onClick={() => setSpeed(r)} className={`rounded-md px-1 py-1.5 text-xs font-semibold ${rate === r ? 'bg-arc text-carbon' : 'bg-white/10 hover:bg-white/20'}`}>{r === 1 ? L.normal : `${r}×`}</button>)}
          </div>
          <p className="px-2 pb-1 pt-3 text-xs font-semibold text-white/60">{L.quality}</p>
          <ul>
            {qualities.length === 0 && <li className="px-2 py-1.5 text-xs text-white/60">{L.auto}</li>}
            {qualities.map((q) => (
              <li key={`${q.id}-${q.label}`}>
                <button type="button" role="menuitemradio" aria-checked={quality === q.id} onClick={() => { onQuality(q.id); setMenu(false); }} className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-start hover:bg-white/15">
                  <span dir="ltr">{q.id === -1 ? autoLabel : q.label}</span>{quality === q.id && <Check className="h-4 w-4 text-arc" />}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setShowStats((s) => !s)} className="mt-2 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs hover:bg-white/15"><Activity className="h-4 w-4" />{L.stats}{showStats && <Check className="ms-auto h-4 w-4 text-arc" />}</button>
          <button type="button" onClick={() => void copyDiagnostics()} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs hover:bg-white/15"><ClipboardCopy className="h-4 w-4" />{copied === 'done' ? (ar ? 'تم النسخ ✓' : 'Copied ✓') : copied === 'busy' ? (ar ? 'جارٍ الفحص…' : 'Checking…') : (ar ? 'نسخ تقرير التشخيص' : 'Copy diagnostics report')}</button>
        </div>
      )}
    </div>
  );
}
