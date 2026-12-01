/** "12:30", "1:02:03" or plain seconds -> seconds (null when invalid). */
export function parseMarkerTime(raw: string): number | null {
  const text = raw.trim();
  if (/^\d{1,5}$/.test(text)) return Number(text);
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) return null;
  const [, h, min, sec] = m;
  if (Number(sec) > 59 || (h !== undefined && Number(min) > 59)) return null;
  return Number(h ?? 0) * 3600 + Number(min) * 60 + Number(sec);
}
