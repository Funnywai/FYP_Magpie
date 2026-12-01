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

  it('reads the OCR provider/model from env and rejects missing or unsupported providers', () => {
    expect(readOcrProviderConfig({ OCR_MODEL: 'glm-5.3-flash' })).toEqual({
      provider: 'opencode-go',
      model: 'glm-5.3-flash',
      apiKey: null,
    });
    expect(readOcrProviderConfig({ OCR_MODEL: 'any-vision-model' }).model).toBe('any-vision-model');
    expect(() => readOcrProviderConfig({})).toThrow('OCR_MODEL is required');
    expect(() => readOcrProviderConfig({ OCR_MODEL: '' })).toThrow('OCR_MODEL is required');
    expect(() => readOcrProviderConfig({ OCR_MODEL: '   ' })).toThrow('OCR_MODEL is required');
    expect(() =>
      readOcrProviderConfig({ OCR_PROVIDER: 'gemini', OCR_MODEL: 'glm-5.3-flash' }),
    ).toThrow('OCR_PROVIDER must be opencode-go');
  });

  it('rejects malformed OCR model ids at startup and accepts documented model shapes', () => {
    expect(() => readOcrProviderConfig({ OCR_MODEL: 'not a model' })).toThrow(
      'OCR_MODEL must be a valid model id',
    );
    expect(() => readOcrProviderConfig({ OCR_MODEL: 'bad!' })).toThrow(
      'OCR_MODEL must be a valid model id',
    );
    expect(readOcrProviderConfig({ OCR_MODEL: 'deepseek-v4.1-flash:1017' }).model).toBe(
      'deepseek-v4.1-flash:1017',
    );
    expect(readOcrProviderConfig({ OCR_MODEL: 'vendor/model' }).model).toBe('vendor/model');
  });

  it('keeps provider keys optional and backend-only', () => {
    expect(
      readOcrProviderConfig({ OCR_MODEL: 'test-model', OPENCODE_GO_API_KEY: 'test-key' }).apiKey,
    ).toBe('test-key');
    expect(readAsrProviderConfig({})).toEqual({ apiKey: null });
    expect(readAsrProviderConfig({ DEEPGRAM_API_KEY: 'test-key' })).toEqual({
      apiKey: 'test-key',
    });
  });
});
