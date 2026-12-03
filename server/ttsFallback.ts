import { handleKokoroOnlyTts } from './tts';
import type { KokoroTtsBackend } from './tts';

/**
 * Backward-compatible name for callers and tests. The implementation is no
 * longer a fallback chain: every accepted request is sent to local Kokoro.
 */
export async function handleTtsWithFallback(
  payload: unknown,
  clientIp: string,
  _unusedGeminiApiKey?: string,
  backends?: { kokoro?: KokoroTtsBackend },
): Promise<Response> {
  return handleKokoroOnlyTts(payload, clientIp, backends?.kokoro);
}
