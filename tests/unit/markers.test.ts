import { describe, expect, it } from 'vitest';
import { parseMarkerTime } from '@/lib/markers';

describe('parseMarkerTime', () => {
  it('parses mm:ss, h:mm:ss and plain seconds', () => {
    expect(parseMarkerTime('12:30')).toBe(750);
    expect(parseMarkerTime('0:05')).toBe(5);
    expect(parseMarkerTime('1:02:03')).toBe(3723);
    expect(parseMarkerTime('95')).toBe(95);
  });
  it('rejects malformed or out-of-range input', () => {
    for (const bad of ['', 'abc', '12:60', '1:75:00', '12:5', '-3', '1e3', '99:99:99:99']) expect(parseMarkerTime(bad)).toBeNull();
  });
});
