import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ensureStaticDash, rewriteDashManifest, rewriteHlsManifest } from '@/lib/hls-stream';

// Fixtures are REAL Shaka Packager 3.9.3 outputs produced with the same flags as workers/transcoder/transcode.mjs.
const fx = (name: string) => readFileSync(`tests/fixtures/${name}`, 'utf8');
const KID = '425f3b6c-bb48-4daf-a038-1fc57f882b76';
const IV = '0123456789abcdef0123456789abcdef';
const LESSON = '488dd20d-7cdc-4f23-83b5-0b815a3a5d73';
const SESSION = 'a'.repeat(32);

describe('DASH manifests produced by the worker', () => {
  for (const scheme of ['cenc', 'cbcs'] as const) {
    it(`${scheme}: accepted, protected, and every asset URL is routed through the authorised endpoint`, () => {
      const out = rewriteDashManifest(LESSON, SESSION, fx(`${scheme}.mpd`), [KID]);
      expect(out).toContain(`default_KID="${KID}"`);
      expect(out).toMatch(/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i);            // Widevine
      expect(out).toMatch(/9a04f079-9840-4286-ab92-e65be0885f95/i);            // PlayReady
      expect(out).toContain(`value="${scheme}"`);
      const urls = [...out.matchAll(/(?:media|initialization)="([^"]+)"/g)].map((m) => m[1]);
      expect(urls.length).toBeGreaterThan(0);
      for (const u of urls) expect(u).toMatch(new RegExp(`^/api/lessons/${LESSON}/hls/`));
      expect(out).not.toMatch(/https?:\/\/(?!www\.w3\.org|schemas|github\.com|urn)[^"\s]*\.(m4s|mp4)/);
    });
    it(`${scheme}: refuses a manifest whose Key ID is not the one issued for this lesson`, () => {
      expect(() => rewriteDashManifest(LESSON, SESSION, fx(`${scheme}.mpd`), ['11111111-2222-4333-8444-555555555555'])).toThrow();
    });
  }
  it('refuses a clear (unencrypted) manifest', () => {
    const clear = fx('cenc.mpd').replace(/<ContentProtection[\s\S]*?(<\/ContentProtection>|\/>)/g, '');
    expect(() => rewriteDashManifest(LESSON, SESSION, clear, [KID])).toThrow();
  });
});

describe('on-demand (static) manifests', () => {
  for (const scheme of ['cenc', 'cbcs'] as const) {
    it(`${scheme}: a worker manifest is static with a fixed duration and no live refresh`, () => {
      const out = rewriteDashManifest(LESSON, SESSION, fx(`${scheme}-static.mpd`), [KID]);
      expect(out).toMatch(/<MPD[^>]*type="static"/);
      expect(out).toMatch(/mediaPresentationDuration="PT[\d.]+S"/);
      expect(out).not.toMatch(/minimumUpdatePeriod|availabilityStartTime|timeShiftBufferDepth/);
    });
    it(`${scheme}: a LEGACY live manifest (videos processed before 2.2.2) is converted to static on the fly`, () => {
      const legacy = fx(`${scheme}.mpd`);
      expect(legacy).toMatch(/type="dynamic"/);                                  // the real packager output that caused "0:00" durations and endless manifest reloads
      const out = rewriteDashManifest(LESSON, SESSION, legacy, [KID]);
      expect(out).toMatch(/<MPD[^>]*type="static"/);
      expect(out).not.toMatch(/minimumUpdatePeriod|availabilityStartTime|timeShiftBufferDepth|type="dynamic"/);
      const seconds = Number(/mediaPresentationDuration="PT([\d.]+)S"/.exec(out)?.[1]);
      expect(seconds).toBeGreaterThan(5);                                          // derived from the segment timeline
      expect(out).toContain(`default_KID="${KID}"`);                               // protection untouched
    });
  }
  it('leaves an already static manifest unchanged and refuses a dynamic one without a timeline', () => {
    const staticMpd = fx('cenc-static.mpd');
    expect(ensureStaticDash(staticMpd)).toBe(staticMpd);
    expect(() => ensureStaticDash('<MPD type="dynamic" availabilityStartTime="x"></MPD>')).toThrow();
  });
});

describe('HLS playlists', () => {
  it('cbcs (FairPlay): the key URI matches the issued key id and IV and segment URLs are rewritten', () => {
    const out = rewriteHlsManifest(LESSON, '360p/index.m3u8', SESSION, fx('cbcs-360p.m3u8'), [KID], IV);
    expect(out).toContain(`skd://${KID}:${IV}`);
    expect(out).toMatch(new RegExp(`/api/lessons/${LESSON}/hls/360p/segment_1\\.m4s`));
  });
  it('master playlist from the packager (with its comment header) is accepted', () => {
    const out = rewriteHlsManifest(LESSON, 'master.m3u8', SESSION, fx('cbcs-master.m3u8'), [KID], IV);
    expect(out).toContain(`/api/lessons/${LESSON}/hls/360p/index.m3u8`);
    expect(out).not.toMatch(/github\.com/);
  });
  it('cenc playlists are rejected: HLS is only served for FairPlay (cbcs) packaging', () => {
    expect(() => rewriteHlsManifest(LESSON, '360p/index.m3u8', SESSION, fx('cenc-360p.m3u8'), [KID], IV)).toThrow();
  });
  it('cbcs: a tampered key URI is rejected', () => {
    const tampered = fx('cbcs-360p.m3u8').replace(KID, '99999999-9999-4999-8999-999999999999');
    expect(() => rewriteHlsManifest(LESSON, '360p/index.m3u8', SESSION, tampered, [KID], IV)).toThrow();
  });
});
