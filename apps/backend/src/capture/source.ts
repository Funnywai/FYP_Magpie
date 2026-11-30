import type { SourcePlatform } from '@magpie/shared';

/** Parse without throwing; an unusable URL classifies as unsupported. */
function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Host with one trailing DNS dot removed. Classification always uses the
 * parsed hostname, never the raw string, so a path or lookalike cannot spoof it.
 */
function normalizedHostname(url: string): string | null {
  const parsed = parseUrl(url);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

/** True for the exact domain or any dot-delimited subdomain of it. */
function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function resolveSourcePlatform(url: string): SourcePlatform {
  const host = normalizedHostname(url);
  if (!host) return 'other';

  if (matchesDomain(host, 'instagram.com')) return 'instagram';
  if (matchesDomain(host, 'youtube.com') || matchesDomain(host, 'youtu.be')) return 'youtube';
  if (matchesDomain(host, 'threads.net') || matchesDomain(host, 'threads.com')) return 'threads';
  return 'other';
}

/** `/reel/{shortcode}`, `/reels/{shortcode}`, or `/p/{shortcode}`, optional single slash. */
const SUPPORTED_INSTAGRAM_PATH = /^\/(?:reel|reels|p)\/[^/]+\/?$/;

export function hasSupportedInstagramPath(url: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed) return false;
  return SUPPORTED_INSTAGRAM_PATH.test(parsed.pathname);
}
