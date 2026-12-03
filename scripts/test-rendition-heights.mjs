import assert from 'node:assert/strict';
import { renditionHeights, scaleFilter, videoRateKbps, targetFrameRate, SEGMENT_SECONDS } from '../workers/transcoder/renditions.mjs';
assert.deepEqual(renditionHeights(144, 1080), [144]);
assert.deepEqual(renditionHeights(150, 1080), [144]);
assert.deepEqual(renditionHeights(300, 1080), [144, 240]);
assert.deepEqual(renditionHeights(360, 1080), [240, 360]);
assert.deepEqual(renditionHeights(480, 1080), [240, 360, 480]);
assert.deepEqual(renditionHeights(540, 540), [240, 360, 540]);
assert.deepEqual(renditionHeights(720, 1080), [360, 480, 720]);
assert.deepEqual(renditionHeights(2160, 720), [360, 480, 720]);   // admin cap wins over the source size
assert.deepEqual(renditionHeights(1080, 1080), [360, 720, 1080]);
assert.deepEqual(renditionHeights(1920, 1080), [360, 720, 1080]); // portrait/odd sources never exceed three
for (const h of [144, 240, 360, 480, 540, 720, 1080, 1440, 2160]) assert.ok(renditionHeights(h, 1080).length <= 3);
assert.throws(() => renditionHeights(120, 1080), /SOURCE_HEIGHT_INVALID/);
// Regression: force_original_aspect_ratio made 16:9 sources produce odd widths (853x480) that libx264 rejects.
assert.equal(scaleFilter(480), 'scale=-2:480');
assert.ok(!scaleFilter(720).includes('force_original_aspect_ratio'));
assert.throws(() => scaleFilter(100), /HEIGHT_INVALID/);
assert.equal(targetFrameRate('30000/1001'), 30);
assert.equal(targetFrameRate('25/1'), 25);
assert.equal(targetFrameRate('60/1'), 30);
assert.equal(targetFrameRate('15/1'), 24);
assert.equal(targetFrameRate('0/0'), 30);
assert.equal(targetFrameRate(undefined), 30);
assert.ok(videoRateKbps(720) > videoRateKbps(480) && videoRateKbps(1080) > videoRateKbps(720) && videoRateKbps(144) >= 200);
assert.equal(SEGMENT_SECONDS * 30, 120);
console.log('Transcoder rendition-height tests passed.');
