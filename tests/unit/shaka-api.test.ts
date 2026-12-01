import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Regression: Shaka's isBrowserSupported() is STATIC. Calling it on an instance threw
// "player.isBrowserSupported is not a function" and broke playback in every browser.
describe('Shaka Player API usage', () => {
  const source = readFileSync('src/components/video-player.tsx', 'utf8');
  const dts = readFileSync('node_modules/shaka-player/dist/shaka-player.compiled.d.ts', 'utf8');
  it('the installed Shaka declares isBrowserSupported as static', () => {
    expect(dts).toMatch(/static isBrowserSupported\s*\(\s*\)/);
  });
  it('the player component never calls it on an instance and uses attach()', () => {
    expect(source).not.toMatch(/player\.isBrowserSupported/);
    expect(source).toMatch(/shaka\.Player\.isBrowserSupported\(\)/);
    expect(source).toMatch(/player\.attach\(video\)/);
  });
});
