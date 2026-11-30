import { describe, expect, it } from 'vitest';

import {
  readAsrProviderConfig,
  readInstagramMediaPolicy,
  readOcrProviderConfig,
} from '../src/ai/providers/config.js';

describe('Part 4 provider configuration', () => {
  it('defaults to video_first and accepts only the two documented policies', () => {
    expect(readInstagramMediaPolicy({})).toBe('video_first');
    expect(readInstagramMediaPolicy({ MAGPIE_IG_MEDIA_POLICY: 'never' })).toBe('never');
    expect(readInstagramMediaPolicy({ MAGPIE_IG_MEDIA_POLICY: 'video_first' })).toBe('video_first');
    expect(() => readInstagramMediaPolicy({ MAGPIE_IG_MEDIA_POLICY: 'sometimes' })).toThrow(
      'MAGPIE_IG_MEDIA_POLICY must be video_first or never',
    );
  });

  it('defaults the OCR provider/model and rejects unsupported values', () => {
    expect(readOcrProviderConfig({})).toEqual({
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      apiKey: null,
    });
    expect(() => readOcrProviderConfig({ OCR_PROVIDER: 'gemini' })).toThrow(
      'OCR_PROVIDER must be opencode-go',
    );
    expect(() => readOcrProviderConfig({ OCR_MODEL: 'other-model' })).toThrow(
      'OCR_MODEL must be deepseek-v4.1-flash',
    );
  });

  it('keeps provider keys optional and backend-only', () => {
    expect(readOcrProviderConfig({ OPENCODE_GO_API_KEY: 'test-key' }).apiKey).toBe('test-key');
    expect(readAsrProviderConfig({})).toEqual({ apiKey: null });
    expect(readAsrProviderConfig({ DEEPGRAM_API_KEY: 'test-key' })).toEqual({
      apiKey: 'test-key',
    });
  });
});
