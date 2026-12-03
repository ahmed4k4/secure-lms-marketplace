'use client';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { PlayerControls } from '@/components/player-controls';
import { useT } from '@/lib/i18n/provider';
import { Alert } from '@/components/ui/primitives';

type DrmConfig = { licenseToken: string; widevineLicenseUrl: string; playreadyLicenseUrl: string; fairplayLicenseUrl: string; fairplayCertificateUrl: string };
type Grant = { url: string; dashUrl: string; mediaEdgeBaseUrl?: string; mediaToken?: string; ttlSeconds: number; watermark: string; captureDeterrenceEnabled?: boolean; seekAllowed?: boolean; pipAllowed?: boolean; drmScheme?: 'cenc' | 'cbcs'; streamType: 'drm'; drm: DrmConfig };
type Quality = { id: number; label: string };
type ShakaTrack = { id: number; height?: number; bandwidth?: number; active?: boolean; type?: string };
type ShakaPlayerInstance = {
  configure: (config: Record<string, unknown>) => void;
  getNetworkingEngine: () => { registerRequestFilter: (fn: (type: number, request: { headers: Record<string, string>; uris?: string[] }) => void) => void } | null;
  load: (uri: string) => Promise<void>;
  destroy: () => Promise<void>;
  attach: (video: HTMLVideoElement) => Promise<void>;
  getVariantTracks: () => ShakaTrack[];
  selectVariantTrack: (track: ShakaTrack, clearBuffer?: boolean) => void;
  addEventListener: (name: string, fn: EventListener) => void;
  getStats: () => Record<string, number>;
};
type ShakaNamespace = {
  polyfill: { installAll: () => void };
  // isBrowserSupported is STATIC in Shaka (it is not available on player instances); attach() replaces the deprecated constructor argument.
  Player: { new (): ShakaPlayerInstance; isBrowserSupported: () => boolean };
  net: { NetworkingEngine: { RequestType: { LICENSE: number; SEGMENT: number } } };
};
declare global { interface Window { shaka?: ShakaNamespace } }
let shakaLoadPromise: Promise<ShakaNamespace> | null = null;
function loadShaka(): Promise<ShakaNamespace> {
  if (typeof window !== 'undefined' && window.shaka) return Promise.resolve(window.shaka);
  if (shakaLoadPromise) return shakaLoadPromise;
  shakaLoadPromise = import('shaka-player').then((module) => {
    const candidate = (module as unknown as { default?: ShakaNamespace }).default ?? module as unknown as ShakaNamespace;
    const shaka = candidate?.Player ? candidate : window.shaka;
    if (!shaka?.Player) throw new Error('Self-hosted Shaka Player module is unavailable');
    window.shaka = shaka;
    return shaka;
  }).catch((error) => {
    shakaLoadPromise = null;
    throw error;
  });
  return shakaLoadPromise;
}
const ERR_KEYS: Record<string, string> = {
  TOO_MANY_STREAMS: 'player.too_many', NO_ACCESS: 'player.no_access', VIDEO_NOT_READY: 'player.not_ready',
  VIDEO_PROCESSING: 'player.processing', VIDEO_PROCESSING_FAILED: 'player.failed', PLAYBACK_SESSION_INVALID: 'player.session_expired',
  SUSPICIOUS_SHARING: 'player.blocked', RATE_LIMITED: 'err.rate_limited', LESSON_NOT_OPEN: 'player.not_open', LESSON_CLOSED: 'player.closed',
  DRM_NOT_READY: 'player.drm_config_missing', DRM_NOT_CONFIGURED: 'player.drm_config_missing',
};

/** Multi-DRM player: Widevine/PlayReady on DASH and FairPlay on HLS. No clear fallback is permitted. */
/**
 * One playback session per browser TAB, reused across lessons. A new random id per lesson (and per React dev double-mount)
 * made every navigation look like an extra device and tripped the concurrent-stream limit.
 */
let memorySessionId = '';
function tabSessionId(): string {
  const fresh = () => crypto.randomUUID().replace(/-/g, '');
  try {
    const existing = window.sessionStorage.getItem('archai.playback.session');
    if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
    const created = fresh();
    window.sessionStorage.setItem('archai.playback.session', created);
    return created;
  } catch {
    return (memorySessionId ||= fresh());
  }
}

/** Reduces a Shaka error to a safe, support-friendly label such as "Shaka 6008 (license, HTTP 403)". */
function describePlayerError(raw: unknown): { code: number | null; label: string } {
  const e = raw as { code?: number; category?: number; data?: unknown[] } | null | undefined;
  const code = typeof e?.code === 'number' ? e.code : null;
  if (code === null) {
    const plain = raw as { name?: string; message?: string } | null | undefined;
    const text = plain && typeof plain.message === 'string' ? `${plain.name ?? 'Error'}: ${plain.message}`.replace(/https?:\/\/\S+/g, '<url>').slice(0, 140) : '';
    if (text && typeof console !== 'undefined') console.warn('[player]', text);
    return { code: null, label: text };
  }
  const categories: Record<number, string> = { 1: 'network', 2: 'parsing', 3: 'media', 4: 'manifest', 5: 'streaming', 6: 'license', 7: 'player', 8: 'cast' };
  const status = e?.category === 1 || e?.category === 6 ? e?.data?.find((d) => typeof d === 'number' && d >= 100 && d < 600) : undefined;
  const label = `Shaka ${code} (${categories[e?.category ?? 0] ?? 'error'}${typeof status === 'number' ? `, HTTP ${status}` : ''})`;
  if (typeof console !== 'undefined') console.warn('[player]', label);
  return { code, label };
}

export type PlayerMarker = { id: string; kind: 'chapter' | 'moment'; title: string; start_seconds: number };
export type PlayerHandle = { seek: (seconds: number) => void; getTime: () => number };

export const VideoPlayer = forwardRef<PlayerHandle, { lessonId: string; startAt: number; onEnded?: () => void; markers?: PlayerMarker[] }>(function VideoPlayer({ lessonId, startAt, onEnded, markers = [] }, handle) {
  const { t, locale } = useT();
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const sessionId = useRef('');
  const playerRef = useRef<ShakaPlayerInstance | null>(null);
  const drmTokenRef = useRef('');
  const mediaTokenRef = useRef('');
  const resume = useRef({ pos: startAt, playing: false });
  const lastRefresh = useRef(0);
  const lastAllowedTime = useRef(startAt);
  const seekGuard = useRef(false);
  const eventCooldown = useRef(new Map<string, number>());
  const [grant, setGrant] = useState<Grant | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorInfo, setErrorInfo] = useState<string | null>(null);
  const [wmPos, setWmPos] = useState({ top: 12, left: 12 });
  const [captureMask, setCaptureMask] = useState(false);
  const [qualities, setQualities] = useState<Quality[]>([]);
  const [quality, setQuality] = useState(-1);
  const [activeHeight, setActiveHeight] = useState<number | null>(null);
  drmTokenRef.current = grant?.drm?.licenseToken ?? '';
  mediaTokenRef.current = grant?.mediaToken ?? '';

  useImperativeHandle(handle, () => ({
    seek: (seconds) => { const v = videoRef.current; if (v) { v.currentTime = seconds; void v.play().catch(() => undefined); } },
    getTime: () => Math.floor(videoRef.current?.currentTime ?? 0),
  }));

  const reportEvent = useCallback((eventType: string, details?: Record<string, string | number | boolean>) => {
    if (!sessionId.current) return;
    const now = Date.now();
    if (now - (eventCooldown.current.get(eventType) ?? 0) < 5000) return;
    eventCooldown.current.set(eventType, now);
    void fetch(`/api/lessons/${lessonId}/security-event`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId.current, eventType, details }), keepalive: true,
    }).catch(() => undefined);
  }, [lessonId]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onPip = () => reportEvent('picture_in_picture_attempt');
    video.addEventListener('enterpictureinpicture', onPip);
    return () => video.removeEventListener('enterpictureinpicture', onPip);
  }, [reportEvent]);

  useEffect(() => {
    const release = () => {
      if (!sessionId.current) return;
      try { navigator.sendBeacon('/api/playback/release', new Blob([JSON.stringify({ sessionId: sessionId.current })], { type: 'application/json' })); } catch { /* best effort */ }
    };
    window.addEventListener('pagehide', release);
    return () => window.removeEventListener('pagehide', release);
  }, []);

  const requestGrant = useCallback(async () => {
    const res = await fetch(`/api/lessons/${lessonId}/playback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sessionId.current }), cache: 'no-store' });
    const body = await res.json();
    if (!res.ok) { setError(ERR_KEYS[body?.error?.code] ?? 'err.generic'); return null; }
    setError(null);
    return body as Grant;
  }, [lessonId]);

  const saveProgress = useCallback(async (completed?: boolean) => {
    const video = videoRef.current;
    if (!video) return;
    const res = await fetch(`/api/lessons/${lessonId}/progress`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionId.current, positionSeconds: Math.floor(video.currentTime), ...(completed ? { completed: true } : {}) }),
    });
    if (res.status === 403) { video.pause(); setGrant(null); setError('player.no_access'); }
  }, [lessonId]);

  useEffect(() => {
    sessionId.current = tabSessionId();
    let alive = true;
    requestGrant().then((value) => { if (alive && value) setGrant(value); });
    return () => { alive = false; };
  }, [requestGrant]);

  useEffect(() => {
    if (!grant || !videoRef.current) return;
    const video = videoRef.current;
    let cancelled = false;
    let player: ShakaPlayerInstance | null = null;
    setQualities([]);
    setQuality(-1);
    let stage = 'init';
    const attach = async () => {
      try {
        stage = 'load-library';
        const shaka = await loadShaka();
        if (cancelled) return;
        shaka.polyfill.installAll();
        if (!shaka.Player || !shaka.Player.isBrowserSupported()) { setError('player.drm_unsupported'); return; }
        stage = 'configure';
        player = new shaka.Player();
        await player.attach(video);
        if (cancelled) { await player.destroy().catch(() => undefined); player = null; return; }
        playerRef.current = player;
        const isSafari = /^((?!chrome|chromium|android).)*safari/i.test(navigator.userAgent);
        if (isSafari && grant.drmScheme === 'cenc') { await player.destroy().catch(() => undefined); player = null; setError('player.safari_unsupported'); return; }
        const licenseServers: Record<string, string> = {
          'com.widevine.alpha': grant.drm.widevineLicenseUrl,
          'com.microsoft.playready': grant.drm.playreadyLicenseUrl,
          'com.apple.fps': grant.drm.fairplayLicenseUrl,
        };
        player.configure({
          drm: {
            servers: licenseServers,
            advanced: { 'com.apple.fps': { serverCertificateUri: grant.drm.fairplayCertificateUrl } },
          },
          streaming: {
            useNativeHlsForFairPlay: false,
            // Smooth playback: keep ~30s ahead and resume after a short stall instead of freezing.
            bufferingGoal: 30, rebufferingGoal: 3, bufferBehind: 20,
            retryParameters: { maxAttempts: 4, baseDelay: 500, backoffFactor: 2, fuzzFactor: 0.5, timeout: 30000 },
          },
          // Start from a high-quality rendition. Shaka's default 1 Mbps first estimate (and the latency of the first protected segment
          // requests) otherwise made every video start at 144-270p and look blurry on short lessons.
          abr: { enabled: true, defaultBandwidthEstimate: 8_000_000, switchInterval: 6, bandwidthUpgradeTarget: 0.85, bandwidthDowngradeTarget: 0.95, useNetworkInformation: false },
        });
        const networking = player.getNetworkingEngine();
        if (!networking) throw new Error('DRM networking engine not available');
        networking.registerRequestFilter((type, request) => {
          if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) {
            const token = drmTokenRef.current;
            if (!token) throw new Error('DRM license token expired');
            request.headers['X-AxDRM-Message'] = token;
          } else if (type === shaka.net.NetworkingEngine.RequestType.SEGMENT && grant.mediaEdgeBaseUrl) {
            const edgeBase = grant.mediaEdgeBaseUrl.replace(/\/$/, '');
            if ((request.uris ?? []).some((uri) => uri.startsWith(`${edgeBase}/v1/`))) {
              const token = mediaTokenRef.current;
              if (!token) throw new Error('Protected media token expired');
              request.headers.Authorization = `Bearer ${token}`;
            }
          }
        });
        player.addEventListener('error', ((event: Event) => {
          // Shaka puts the error object directly in event.detail. Show only the numeric code/HTTP status: never provider bodies, tokens or URLs.
          const info = describePlayerError((event as CustomEvent<unknown>).detail);
          if (!cancelled) { setErrorInfo(info.label); setError(info.code ? 'player.drm_error' : 'player.not_ready'); }
        }) as EventListener);
        const source = isSafari ? grant.url : grant.dashUrl;
        stage = 'load-manifest';
        await player.load(source);
        if (cancelled) return;
        const tracks = player.getVariantTracks().filter((track) => Number(track.height) > 0);
        const choices: Quality[] = [{ id: -1, label: t('player.auto_quality') }];
        const byHeight = new Map<number, (typeof tracks)[number]>();
        for (const track of [...tracks].sort((a, b) => Number(b.height) - Number(a.height))) if (!byHeight.has(Number(track.height))) byHeight.set(Number(track.height), track);
        const unique = [...byHeight.values()];
        // New videos have three renditions: show them as High / Medium / Low (with the resolution); older ones keep plain resolutions.
        const names = unique.length === 3 ? [t('player.q_high'), t('player.q_medium'), t('player.q_low')] : unique.length === 2 ? [t('player.q_high'), t('player.q_low')] : [];
        unique.forEach((track, index) => choices.push({ id: track.id, label: names[index] ? `${names[index]} · ${track.height}p` : `${track.height}p` }));
        setQualities(choices);
        const watched = player;
        const updateActive = () => { const current = watched?.getVariantTracks().find((track) => track.active); setActiveHeight(current?.height ?? null); };
        updateActive();
        watched?.addEventListener('adaptation', updateActive);
        watched?.addEventListener('variantchanged', updateActive);
        // Resume where the student stopped, unless that was (almost) the end of the video.
        const total = Number.isFinite(video.duration) ? video.duration : 0;
        if (resume.current.pos > 0 && (!total || resume.current.pos < total - 3)) video.currentTime = resume.current.pos;
      } catch (loadError) {
        if (!cancelled) { setErrorInfo(`[${stage}] ${describePlayerError(loadError).label}`.trim()); setError('player.drm_error'); }
      }
    };
    void attach();
    return () => {
      cancelled = true;
      const current = player;
      if (playerRef.current === current) playerRef.current = null;
      if (current) void current.destroy().catch(() => undefined);
      video.removeAttribute('src');
      video.load();
    };
  }, [grant?.url, grant?.dashUrl, grant?.streamType, grant?.drm?.widevineLicenseUrl, grant?.drm?.playreadyLicenseUrl, grant?.drm?.fairplayLicenseUrl, grant?.drm?.fairplayCertificateUrl, t]);

  useEffect(() => {
    if (!grant) return;
    const id = window.setTimeout(async () => {
      const video = videoRef.current;
      if (video) resume.current = { pos: video.currentTime, playing: !video.paused };
      const next = await requestGrant();
      if (next) setGrant(next);
    }, Math.max(15_000, grant.ttlSeconds * 650));
    return () => window.clearTimeout(id);
  }, [grant, requestGrant]);

  useEffect(() => {
    const id = window.setInterval(() => { const video = videoRef.current; if (video && !video.paused && !video.ended) void saveProgress(); }, 20_000);
    return () => window.clearInterval(id);
  }, [saveProgress]);

  useEffect(() => {
    if (!grant?.captureDeterrenceEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const captureKey = event.key === 'PrintScreen';
      const macCapture = event.metaKey && event.shiftKey && ['3', '4', '5'].includes(event.key);
      const printDialog = (event.ctrlKey || event.metaKey) && key === 'p';
      const captureShortcut = (event.metaKey || event.ctrlKey) && event.shiftKey && key === 's';
      if (captureKey || macCapture || captureShortcut) {
        event.preventDefault();
        reportEvent(captureKey ? 'print_screen_key' : 'capture_shortcut', { key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey });
        setCaptureMask(true);
        window.setTimeout(() => setCaptureMask(false), 1200);
      } else if (printDialog) { event.preventDefault(); reportEvent('print_dialog_shortcut', { key: event.key }); }
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') { const video = videoRef.current; if (video && !video.paused) video.pause(); reportEvent('tab_hidden'); } };
    const onFullscreen = () => { if (!document.fullscreenElement && grant) reportEvent('fullscreen_exit'); };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreen);
    return () => { document.removeEventListener('keydown', onKeyDown, true); document.removeEventListener('visibilitychange', onVisibility); document.removeEventListener('fullscreenchange', onFullscreen); };
  }, [grant, reportEvent]);

  const changeQuality = useCallback((next: number) => {
    setQuality(next);
    const player = playerRef.current;
    if (!player) return;
    if (next === -1) { player.configure({ abr: { enabled: true } }); return; }
    const track = player.getVariantTracks().find((item) => item.id === next);
    if (track) { player.configure({ abr: { enabled: false } }); player.selectVariantTrack(track, true); }
  }, []);
  const readStats = useCallback(() => playerRef.current?.getStats() ?? null, []);
  const onLoaded = () => {
    const video = videoRef.current;
    if (!video) return;
    if (resume.current.pos > 0 && (!Number.isFinite(video.duration) || resume.current.pos < video.duration - 3)) video.currentTime = resume.current.pos;
    if (resume.current.playing) void video.play().catch(() => undefined);
  };
  const onVideoError = async () => {
    if (Date.now() - lastRefresh.current < 30_000) return;
    lastRefresh.current = Date.now();
    const video = videoRef.current;
    if (video) resume.current = { pos: video.currentTime, playing: !video.paused };
    const next = await requestGrant();
    if (next) setGrant(next);
  };
  const onPlayerKeyDown = (event: React.KeyboardEvent) => {
    const video = videoRef.current;
    if (!video || (event.target as HTMLElement).tagName === 'INPUT' || event.metaKey || event.ctrlKey || event.altKey) return;
    const jump = (d: number) => { video.currentTime = Math.max(0, Math.min(video.duration || 1e9, video.currentTime + d)); };
    switch (event.key) {
      case ' ': case 'k': event.preventDefault(); if (video.paused) void video.play(); else video.pause(); break;
      case 'ArrowLeft': event.preventDefault(); jump(-5); break;
      case 'ArrowRight': event.preventDefault(); jump(5); break;
      case 'j': jump(-10); break;
      case 'l': jump(10); break;
      case 'm': video.muted = !video.muted; break;
      case 'f': void boxRef.current?.requestFullscreen?.(); break;
      case '>': video.playbackRate = Math.min(2, video.playbackRate + 0.25); break;
      case '<': video.playbackRate = Math.max(0.5, video.playbackRate - 0.25); break;
    }
  };

  if (error) return <div className="space-y-3"><Alert tone="error">{t(error as never)}{errorInfo && <span dir="ltr" className="mt-1 block text-xs opacity-80">{errorInfo}</span>}</Alert><button type="button" onClick={async () => { setError(null); setErrorInfo(null); const next = await requestGrant(); if (next) setGrant(next); }} className="rounded-md border border-border px-4 py-2 text-sm font-semibold hover:border-arc">{t('player.retry')}</button></div>;
  if (!grant) return <div role="status" className="aspect-video animate-pulse rounded-lg bg-steel" aria-busy="true" aria-label={t('player.loading')} />;

  return (
    <div className="space-y-2">
      <div ref={boxRef} tabIndex={0} onKeyDown={onPlayerKeyDown} aria-label={t('player.region')} className="chrome-edge relative overflow-hidden rounded-lg bg-black outline-none focus-visible:shadow-[var(--glow)] select-none" onContextMenu={(event) => { event.preventDefault(); reportEvent('copy_attempt', { source: 'contextmenu' }); }} onCopy={(event) => { event.preventDefault(); reportEvent('copy_attempt', { source: 'copy' }); }}>
        <video ref={videoRef} key={`${grant.url}|${grant.dashUrl}`} playsInline preload="auto" controlsList="nodownload nofullscreen noremoteplayback" disablePictureInPicture={grant.pipAllowed !== true} disableRemotePlayback className="aspect-video w-full" onLoadedMetadata={onLoaded} onError={onVideoError} onSeeking={() => { const video = videoRef.current; if (!grant.seekAllowed && video && !seekGuard.current && Math.abs(video.currentTime - lastAllowedTime.current) > 1.5) { seekGuard.current = true; video.currentTime = lastAllowedTime.current; queueMicrotask(() => { seekGuard.current = false; }); } }} onTimeUpdate={() => { const video = videoRef.current; if (video && !video.seeking) lastAllowedTime.current = video.currentTime; }} onPause={() => void saveProgress()} onEnded={() => { void saveProgress(true).then(() => { router.refresh(); onEnded?.(); }); }} />
        {grant.watermark && <span aria-hidden className="pointer-events-none absolute z-[5] select-none font-mono text-[11px] font-medium tracking-wider text-white/35 [text-shadow:0_1px_2px_rgba(0,0,0,.65)] transition-all duration-slow" style={{ top: `${wmPos.top}%`, insetInlineStart: `${wmPos.left}%` }}>{grant.watermark}</span>}
        {captureMask && <div aria-hidden className="pointer-events-none absolute inset-0 grid place-items-center bg-black/95 text-center text-sm font-bold text-white">{locale === 'ar' ? 'محتوى محمي — لا تشارك التسجيل' : 'Protected content — do not share recordings'}</div>}
        <PlayerControls videoRef={videoRef} boxRef={boxRef} videoKey={`${grant.url}|${grant.dashUrl}`} seekAllowed={grant.seekAllowed !== false} locale={locale} qualities={qualities} quality={quality} onQuality={changeQuality} activeHeight={activeHeight} getStats={readStats} pipAllowed={grant.pipAllowed === true} markers={markers} />
        <div className="pointer-events-none absolute start-2 top-2 z-10 flex items-center gap-1 rounded bg-black/45 px-2 py-1 text-[10px] text-white/75"><ShieldCheck className="h-3 w-3" />{locale === 'ar' ? 'Multi-DRM · تشغيل مشفّر' : 'Multi-DRM · encrypted playback'}</div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
        <p className="text-xs text-muted-foreground">{t('player.protection_notice')}</p>

      </div>
    </div>
  );
});
