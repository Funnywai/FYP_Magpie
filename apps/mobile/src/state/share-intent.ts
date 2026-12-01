import { captureRequestSchema } from '@magpie/shared';

export interface SharedIntentContent {
  webUrl?: string | null;
  text?: string | null;
}

/** The system share sheet must hand off exactly one validated URL. */
export function sharedUrlFromIntent(
  intent: SharedIntentContent | null | undefined,
): string | null {
  if (intent === null || intent === undefined) return null;

  for (const candidate of [intent.webUrl, intent.text]) {
    if (typeof candidate !== 'string') continue;
    const parsed = captureRequestSchema.safeParse({ url: candidate });
    if (parsed.success) return parsed.data.url;
  }
  return null;
}
