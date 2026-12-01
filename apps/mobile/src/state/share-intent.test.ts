import { describe, expect, it } from 'vitest';

import { sharedUrlFromIntent } from './share-intent';

describe('sharedUrlFromIntent', () => {
  it('prefers the URL extracted by the share extension', () => {
    expect(
      sharedUrlFromIntent({
        webUrl: 'https://www.instagram.com/reel/abc123',
        text: 'https://www.instagram.com/reel/other',
      }),
    ).toBe('https://www.instagram.com/reel/abc123');
  });

  it('falls back to URL text and trims it', () => {
    expect(
      sharedUrlFromIntent({ webUrl: null, text: '  https://youtu.be/abc123  ' }),
    ).toBe('https://youtu.be/abc123');
  });

  it.each([
    null,
    undefined,
    {},
    { webUrl: null, text: null },
    { webUrl: 'not a url', text: 'also not a url' },
    { webUrl: 'ftp://example.com/file', text: null },
  ])('rejects a non-URL share %s', (intent) => {
    expect(sharedUrlFromIntent(intent)).toBeNull();
  });
});
