/**
 * At most THREE renditions (high / medium / low), all at or below the source and the admin cap. Seven near-identical steps made
 * adaptive switching jumpy, tripled encode time and storage, and gave the player nothing useful to choose from.
 * Returned ascending (low -> high).
 */
const LADDERS = { 1080: [360, 720, 1080], 720: [360, 480, 720], 540: [240, 360, 540], 480: [240, 360, 480], 360: [240, 360], 240: [144, 240], 144: [144] };
export function renditionHeights(sourceHeight, configuredMaxHeight) {
  if (!Number.isInteger(sourceHeight) || sourceHeight < 144 || sourceHeight > 8640) {
    throw new RangeError('SOURCE_HEIGHT_INVALID');
  }
  const maxHeight = [360, 480, 720, 1080].includes(configuredMaxHeight) ? configuredMaxHeight : 1080;
  const top = [1080, 720, 540, 480, 360, 240, 144].find((height) => height <= Math.min(sourceHeight, maxHeight));
  if (!top) throw new RangeError('NO_SUPPORTED_RENDITION');
  return [...LADDERS[top]];
}

/**
 * ffmpeg scale filter for one rendition. `-2` keeps the aspect ratio and guarantees an EVEN width.
 * Do not add force_original_aspect_ratio here: it produced odd widths (e.g. 853x480) that libx264 rejects.
 */
export function scaleFilter(height) {
  if (!Number.isInteger(height) || height < 144 || height > 8640) throw new RangeError('HEIGHT_INVALID');
  return `scale=-2:${height}`;
}

/** Segment/GOP length in seconds. 4s gives faster start-up and quicker quality adaptation than 6s. */
export const SEGMENT_SECONDS = 4;

/** Maximum video bitrate (kbps) per rendition height. Encoding is CRF-driven and capped at this value. */
export function videoRateKbps(height) {
  if (height >= 1080) return 6000;
  if (height >= 720) return 3500;
  if (height >= 540) return 2200;
  if (height >= 480) return 1800;
  if (height >= 360) return 1000;
  if (height >= 270) return 600;
  if (height >= 240) return 500;
  return 250;
}

/**
 * Constant frame rate for every rendition. Phone/screen recordings are usually variable-frame-rate and 60 fps sources are
 * needlessly heavy for lessons: a VFR source makes playback judder, so normalise to a steady 24-30 fps.
 * Accepts ffprobe strings such as "30000/1001" or "25/1".
 */
export function targetFrameRate(rate) {
  const [num, den] = String(rate ?? '').split('/').map(Number);
  const fps = den ? num / den : num;
  if (!Number.isFinite(fps) || fps <= 0) return 30;
  return Math.min(30, Math.max(24, Math.round(fps)));
}
