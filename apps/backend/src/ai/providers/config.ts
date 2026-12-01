export type InstagramMediaPolicy = 'video_first' | 'never';

const OCR_MODEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._:/@+-]*[A-Za-z0-9])?$/;

export interface OcrProviderConfig {
  provider: 'opencode-go';
  model: string;
  apiKey: string | null;
}

export interface AsrProviderConfig {
  apiKey: string | null;
}

export function readInstagramMediaPolicy(
  env: NodeJS.ProcessEnv = process.env,
): InstagramMediaPolicy {
  const raw = env.MAGPIE_IG_MEDIA_POLICY?.trim();
  if (raw === undefined || raw === '') return 'video_first';
  if (raw === 'video_first' || raw === 'never') return raw;
  throw new Error('MAGPIE_IG_MEDIA_POLICY must be video_first or never');
}

export function readOcrProviderConfig(env: NodeJS.ProcessEnv = process.env): OcrProviderConfig {
  const provider = env.OCR_PROVIDER?.trim() || 'opencode-go';
  if (provider !== 'opencode-go') {
    throw new Error('OCR_PROVIDER must be opencode-go');
  }

  const model = env.OCR_MODEL?.trim();
  if (!model) {
    throw new Error('OCR_MODEL is required');
  }
  if (!OCR_MODEL_PATTERN.test(model)) {
    throw new Error('OCR_MODEL must be a valid model id');
  }

  return { provider, model, apiKey: env.OPENCODE_GO_API_KEY?.trim() || null };
}

export function readAsrProviderConfig(env: NodeJS.ProcessEnv = process.env): AsrProviderConfig {
  return { apiKey: env.DEEPGRAM_API_KEY?.trim() || null };
}
