import { expect, it } from 'vitest';

import { strings } from '../i18n/strings';
import {
  confidenceLevel,
  detectPlatform,
  formatDate,
  formatTimestamp,
  isLowConfidence,
} from './format';

it('confidence thresholds', () => {
  expect([98, 80, 79, 50, 49, 30].map(confidenceLevel)).toEqual(['high', 'high', 'mid', 'mid', 'low', 'low']);
  expect(strings.en.confidence(46)).toBe('Confidence 46%, please check');
  expect(strings.en.confidence(80)).toBe('Confidence 80%');
  expect(strings.zh.confidence(46)).toBe('信心 46%，請核對');
});

it('timestamps', () => {
  expect(formatTimestamp(0)).toBe('0:00');
  expect(formatTimestamp(9.9)).toBe('0:09');
  expect(formatTimestamp(65)).toBe('1:05');
  expect(formatTimestamp(3599)).toBe('59:59');
  // Negative input clamps to zero rather than showing a minus sign.
  expect(formatTimestamp(-5)).toBe('0:00');
});

it('low confidence uses the raw value before rounding', () => {
  expect(isLowConfidence(0.499)).toBe(true);
  expect(isLowConfidence(0.495)).toBe(true);
  expect(isLowConfidence(0.5)).toBe(false);
  expect(isLowConfidence(0.501)).toBe(false);
});

it('formats dates for the active language', () => {
  // Local noon survives the ISO round-trip in every test timezone.
  const iso = new Date(2026, 10, 10, 12, 0, 0).toISOString();

  expect(formatDate(iso, 'en')).toBe('10 Nov 2026');
  expect(formatDate(iso, 'zh')).toBe('2026年11月10日');
  expect(formatDate('not-a-date', 'en')).toBe('not-a-date');
});

it('platform detection', () => {
  expect(detectPlatform('https://www.instagram.com/reel/abc')).toBe('instagram');
  expect(detectPlatform('https://youtu.be/xyz')).toBe('youtube');
  expect(detectPlatform('https://www.threads.net/@a/post/1')).toBe('threads');
  expect(detectPlatform('https://example.com')).toBeNull();
  // Untrusted hosts that merely contain a platform name must not match.
  expect(detectPlatform('https://evil-instagram.com/reel/a')).toBeNull();
  expect(detectPlatform('https://example.com/?u=youtube.com')).toBeNull();
  expect(detectPlatform('https://instagram.com.evil.io/x')).toBeNull();
  expect(detectPlatform('javascript:instagram.com')).toBeNull();
});
