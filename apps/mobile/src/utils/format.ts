import type { ItemStatus, SourcePlatform } from '@magpie/shared';

import type { IconName } from '../components/Icon';
import type { Lang } from '../i18n/strings';

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export const platformLabel: Record<SourcePlatform, string> = {
  instagram: 'IG',
  youtube: 'YT',
  threads: 'TH',
  other: 'WEB',
};

/** Every status pairs one of these SVG icons with its translated text, never colour alone. */
export const statusIcon: Record<ItemStatus, IconName> = {
  queued: 'clock',
  processing: 'loader',
  done: 'check',
  needs_media: 'film',
  failed: 'close',
};

export type ConfidenceLevel = 'high' | 'mid' | 'low';

/** >=80 high, 50-79 mid, <50 low (matches the brief). */
export function confidenceLevel(percent: number): ConfidenceLevel {
  if (percent >= 80) return 'high';
  return percent >= 50 ? 'mid' : 'low';
}

/** Seconds as `m:ss`; floored and clamped at 0 (65 -> '1:05', 3599 -> '59:59'). */
export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${minutes}:${secs.toString().padStart(2, '0')}`;
}

/** The raw 0-1 confidence decides review status; the displayed percentage is rounded after. */
export function isLowConfidence(confidence: number): boolean {
  return confidence < 0.5;
}

export function formatDate(iso: string, lang: Lang): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);

  if (lang === 'zh') {
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getDate()} ${MONTHS[date.getMonth()] ?? ''} ${date.getFullYear()}`;
}

// Exact registrable domains; subdomains (www., m.) are allowed, lookalikes are not.
const platformHosts: readonly [SourcePlatform, readonly string[]][] = [
  ['instagram', ['instagram.com', 'instagr.am']],
  ['youtube', ['youtube.com', 'youtu.be']],
  ['threads', ['threads.net', 'threads.com']],
];

/** Matches on the parsed hostname, so `evil.com/?u=instagram.com` is rejected. */
export function detectPlatform(url: string): SourcePlatform | null {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    host = u.hostname.toLowerCase();
  } catch {
    return null;
  }
  return platformHosts.find(([, domains]) => domains.some((d) => host === d || host.endsWith(`.${d}`)))?.[0] ?? null;
}
