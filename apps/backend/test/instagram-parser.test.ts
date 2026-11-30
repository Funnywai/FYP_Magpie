import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { parseInstagramEmbed, parseInstagramPostPage } from '../src/capture/instagram-parser.js';

const fixtureDirectory = new URL('./fixtures/instagram/', import.meta.url);

function fixture(name: string): string {
  return readFileSync(new URL(name, fixtureDirectory), 'utf8');
}

function parseFixture(name: string) {
  return parseInstagramEmbed(fixture(name));
}

const allNull = {
  mediaType: null,
  caption: null,
  ownerUsername: null,
  videoUrl: null,
};

describe('caption sources', () => {
  it('parses a raw JSON caption with nested braces, escapes, backslashes, Unicode and newlines', () => {
    const parsed = parseFixture('raw-caption.html');

    expect(parsed.caption).toBe('A {nested} brace, "quoted", back\\slash, line\nbreak, 中文 café');
    expect(parsed.mediaType).toBe('GraphImage');
  });

  it('parses a once-escaped JSON representation without corrupting its text', () => {
    const parsed = parseFixture('escaped-caption.html');

    expect(parsed.caption).toBe('He said "hi" \\ and \n line 中文');
    expect(parsed.ownerUsername).toBe('escaped_user');
    expect(parsed.videoUrl).toBe('https://cdn.example.com/escaped.mp4');
    expect(parsed.mediaType).toBe('GraphVideo');
  });

  it('falls back to og:description when the primary caption is malformed', () => {
    const parsed = parseFixture('fallback-og.html');

    expect(parsed.caption).toBe("Fresh 'hot' & tasty");
    expect(parsed.ownerUsername).toBe('chef_anna');
    expect(parsed.videoUrl).toBe('https://cdn.example.com/video.mp4');
    expect(parsed.mediaType).toBe('GraphVideo');
  });

  it('decodes HTML entities exactly once in og:description', () => {
    expect(parseFixture('entities-once.html').caption).toBe("&quot;A &amp; B&quot; 'x' 'y'");
  });
});

describe('captioned embed fallback', () => {
  it('reads the Caption div without the username, keeps anchor text, converts breaks, decodes entities, and drops comments', () => {
    const parsed = parseFixture('captioned-image.html');

    expect(parsed.caption).toBe(
      'Synthetic first line with & an entity and \'quotes\'.\nSecond line with an #synthetic tag and @mention.\nThird line with "quoted" text.',
    );
    expect(parsed.mediaType).toBe('GraphImage');
  });

  it('reads a GraphVideo captioned embed when no JSON or og:description exists', () => {
    const parsed = parseFixture('captioned-video.html');

    expect(parsed.caption).toBe('Synthetic video caption\n\nSecond line with #video.');
    expect(parsed.mediaType).toBe('GraphVideo');
  });

  it('treats a whitespace-only Caption div as no caption', () => {
    expect(parseFixture('captioned-blank.html').caption).toBeNull();
  });

  it('matches Caption as a class token rather than the whole attribute', () => {
    const html =
      '<div data-media-type="GraphImage"><div class="Caption WithBorder"><a class="CaptionUsername">user</a><br /><br />Token caption</div></div>';

    expect(parseInstagramEmbed(html).caption).toBe('Token caption');
  });

  it('keeps JSON caption extraction ahead of the Caption div', () => {
    expect(parseFixture('captioned-json-priority.html').caption).toBe('JSON caption wins');
  });

  it('keeps og:description ahead of the Caption div', () => {
    expect(parseFixture('captioned-og-priority.html').caption).toBe('OG caption wins');
  });
});

describe('post-page fallback parsing', () => {
  it('strips the likes/comments/username/date prefix, enclosing quotes, and metadata', () => {
    const parsed = parseInstagramPostPage(fixture('post-image.html'), 'abc123', 'p');
    const caption = parsed.caption ?? '';

    expect(caption).toBe("Synthetic caption & more 'quoted'.");
    expect(caption).not.toContain('example_user');
    expect(caption).not.toContain('likes');
    expect(caption).not.toContain('comments');
    expect(caption).not.toContain('January 2, 2026');
    expect(parsed.mediaType).toBe('GraphImage');
  });

  it('decodes entities once and preserves internal double quotes', () => {
    expect(parseInstagramPostPage(fixture('post-quoted-caption.html'), 'abc123', 'p').caption).toBe(
      'Synthetic "inner" caption & entity',
    );
  });

  it('returns null for a blank caption', () => {
    expect(
      parseInstagramPostPage(fixture('post-blank-caption.html'), 'abc123', 'p').caption,
    ).toBeNull();
  });

  it('returns null when the description is missing or generic', () => {
    expect(
      parseInstagramPostPage(fixture('post-missing-description.html'), 'abc123', 'p').caption,
    ).toBeNull();
    expect(
      parseInstagramPostPage(fixture('post-generic-description.html'), 'abc123', 'p').caption,
    ).toBeNull();
  });

  it('keeps a truncated ellipsis without inventing text', () => {
    expect(
      parseInstagramPostPage(fixture('post-truncated-caption.html'), 'abc123', 'p').caption,
    ).toBe('Synthetic caption that is cut off…');
  });

  it('accepts only a single feed image for /p/', () => {
    expect(parseInstagramPostPage(fixture('post-image.html'), 'abc123', 'p').mediaType).toBe(
      'GraphImage',
    );
    const carousel = parseInstagramPostPage(fixture('post-carousel.html'), 'abc123', 'p');
    expect(carousel.mediaType).toBeNull();
    expect(carousel.carousel).toBe(true);
    expect(parseInstagramPostPage(fixture('post-reel.html'), 'abc123', 'p').mediaType).toBeNull();
  });

  it('accepts only a clips video for /reel/', () => {
    expect(parseInstagramPostPage(fixture('post-reel.html'), 'abc123', 'reel').mediaType).toBe(
      'GraphVideo',
    );
    expect(
      parseInstagramPostPage(fixture('post-video-no-clips.html'), 'abc123', 'reel').mediaType,
    ).toBeNull();
    expect(
      parseInstagramPostPage(fixture('post-image.html'), 'abc123', 'reel').mediaType,
    ).toBeNull();
  });

  it('requires the exact shortcode and the root node with taken_at', () => {
    expect(
      parseInstagramPostPage(fixture('post-reel.html'), 'other999', 'reel').mediaType,
    ).toBeNull();
    expect(
      parseInstagramPostPage(fixture('post-decoy-media.html'), 'abc123', 'reel').mediaType,
    ).toBe('GraphVideo');
  });

  it('reads escaped root media JSON', () => {
    const html =
      '<meta property="og:description" content="1 like, 0 comments - example_user on January 9, 2026: &quot;Synthetic escaped reel&quot;. " />' +
      '<script>{\\"code\\":\\"abc123\\",\\"taken_at\\":1,\\"media_type\\":2,\\"product_type\\":\\"clips\\"}</script>';

    const parsed = parseInstagramPostPage(html, 'abc123', 'reel');

    expect(parsed.caption).toBe('Synthetic escaped reel');
    expect(parsed.mediaType).toBe('GraphVideo');
  });
});

describe('og:description attribute parsing', () => {
  it('accepts content before property with double quotes', () => {
    expect(parseFixture('meta-attr-order.html').caption).toBe('Attribute order does not matter');
  });

  it('accepts single-quoted attribute values', () => {
    expect(parseFixture('meta-single-quoted.html').caption).toBe('Single quoted value');
  });

  it('accepts unquoted attribute values', () => {
    expect(parseFixture('meta-unquoted.html').caption).toBe('unquoted_value');
  });
});

describe('blank captions', () => {
  it('returns null for a whitespace-only JSON caption', () => {
    expect(parseFixture('blank-caption.html').caption).toBeNull();
  });

  it('falls back to og:description when the JSON caption is whitespace-only', () => {
    expect(parseFixture('blank-caption-with-og.html').caption).toBe('Fallback after blank caption');
  });
});

describe('video_url validation', () => {
  it.each(['video-http.html', 'video-credentials.html', 'video-relative.html'])(
    'rejects an unusable video_url in %s',
    (name) => {
      expect(parseFixture(name).videoUrl).toBeNull();
    },
  );
});

describe('data-media-type', () => {
  it('returns null when no tag carries a media type', () => {
    expect(parseFixture('media-missing.html').mediaType).toBeNull();
  });

  it('returns null when tags disagree', () => {
    expect(parseFixture('media-conflict.html').mediaType).toBeNull();
  });
});

describe('post-page media URL extraction', () => {
  it('prefers the root video_url with its signed query over sibling and version URLs', () => {
    const parsed = parseInstagramPostPage(fixture('post-reel-url.html'), 'abc123', 'reel');

    expect(parsed.mediaType).toBe('GraphVideo');
    expect(parsed.videoUrl).toBe(
      'https://scontent.cdninstagram.com/v/root.mp4?efg=signed%2Bvalue&oh=01',
    );
  });

  it('decodes one escaped JSON layer and reads progressive video_versions', () => {
    const parsed = parseInstagramPostPage(fixture('post-reel-escaped.html'), 'abc123', 'reel');

    expect(parsed.mediaType).toBe('GraphVideo');
    expect(parsed.videoUrl).toBe('https://scontent.cdninstagram.com/v/escaped.mp4?efg=abc&oh=02');
  });

  it('ignores a nested carousel child that repeats the shortcode', () => {
    const parsed = parseInstagramPostPage(fixture('post-nested-decoy.html'), 'abc123', 'reel');

    expect(parsed.mediaType).toBe('GraphVideo');
    expect(parsed.videoUrl).toBe('https://scontent.cdninstagram.com/v/root.mp4?efg=root');
  });

  it('rejects conflicting root media evidence', () => {
    const parsed = parseInstagramPostPage(fixture('post-conflict.html'), 'abc123', 'reel');

    expect(parsed.mediaType).toBeNull();
    expect(parsed.videoUrl).toBeNull();
  });

  it('keeps a recognized reel with no safe media candidate', () => {
    const parsed = parseInstagramPostPage(fixture('post-reel-invalid-url.html'), 'abc123', 'reel');

    expect(parsed.mediaType).toBe('GraphVideo');
    expect(parsed.videoUrl).toBeNull();
  });
});

describe('generic og:description shell copy', () => {
  it('drops the shell description and lets the real Caption div win', () => {
    expect(parseFixture('generic-og-caption.html').caption).toBe(
      'Real reel caption from the embed body.',
    );
  });

  it('does not treat generic shell copy as a caption', () => {
    const parsed = parseFixture('generic-og-only.html');

    expect(parsed.caption).toBeNull();
    expect(parsed.mediaType).toBe('GraphVideo');
  });
});

describe('malformed input', () => {
  it('returns all nulls for garbage without throwing', () => {
    const html = fixture('garbage.html');

    expect(() => parseInstagramEmbed(html)).not.toThrow();
    expect(parseInstagramEmbed(html)).toEqual(allNull);
  });

  it('returns all nulls for an empty document', () => {
    expect(parseInstagramEmbed('')).toEqual(allNull);
  });
});
