import type { SourcePlatform } from '@magpie/shared';

/** Parse without throwing; an unusable URL classifies as unsupported. */
function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Host with one trailing DNS dot removed. Never derived from the raw string. */
function hostnameOf(parsed: URL): string {
  const host = parsed.hostname.toLowerCase();
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function normalizedHostname(url: string): string | null {
  const parsed = parseUrl(url);
  return parsed ? hostnameOf(parsed) : null;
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

export interface InstagramDestination {
  /** Case-preserved share shortcode; never percent-decoded. */
  shortcode: string;
  /** Canonical first request; constructed from scratch, never the input URL. */
  embedUrl: string;
  /** Canonical post-page fallback; `/reels/` is normalized to `/reel/`. */
  postUrl: string;
}

/** `/reel/{shortcode}`, `/reels/{shortcode}`, or `/p/{shortcode}`, optional single slash. */
const SUPPORTED_INSTAGRAM_PATH = /^\/(reel|reels|p)\/([^/]+)\/?$/;

/** Case-preserved base64url-ish shortcode; percent-encoded separators are rejected. */
const INSTAGRAM_SHORTCODE = /^[A-Za-z0-9_-]+$/;

/**
 * Normalize a user-shared Instagram post link to the one canonical captioned
 * embed URL. Only the shortcode survives: query strings, fragments, and any
 * other segment are discarded, and the request host is always
 * `www.instagram.com`.
 */
export function normalizeInstagramUrl(url: string): InstagramDestination | null {
  const parsed = parseUrl(url);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  // WHATWG URL removes a default port; anything left is non-default.
  if (parsed.port !== '') return null;

  if (!matchesDomain(hostnameOf(parsed), 'instagram.com')) return null;

  const match = SUPPORTED_INSTAGRAM_PATH.exec(parsed.pathname);
  const kind = match?.[1];
  const shortcode = match?.[2];
  if (!kind || !shortcode || !INSTAGRAM_SHORTCODE.test(shortcode)) return null;

  const postKind = kind === 'p' ? 'p' : 'reel';
  return {
    shortcode,
    embedUrl: `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
    postUrl: `https://www.instagram.com/${postKind}/${shortcode}/`,
  };
}

export function hasSupportedInstagramPath(url: string): boolean {
  return normalizeInstagramUrl(url) !== null;
}
