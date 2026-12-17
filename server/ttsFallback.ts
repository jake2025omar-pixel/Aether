import { handleKokoroTtsRequest } from './kokoroTts';
import { handleSilmaTtsRequest } from './silmaTts';
import { classifyVoiceRoute, type VoiceRoute } from './voiceRouting';

export interface TtsBackends {
  silma: (request: Request) => Promise<Response>;
  kokoro: (request: Request) => Promise<Response>;
}

const defaultBackends: TtsBackends = {
  silma: handleSilmaTtsRequest,
  kokoro: handleKokoroTtsRequest,
};

function asPayload(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function makeBackendRequest(payload: Record<string, unknown>, clientIp: string): Request {
  return new Request('http://aether.local/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-IP': clientIp || 'unknown' }, body: JSON.stringify(payload) });
}

function addProviderHeader(response: Response, provider: VoiceRoute): Response {
  if (!response.ok || provider === 'unsupported') return response;
  const headers = new Headers(response.headers);
  headers.set('X-Aether-TTS-Provider', provider === 'arabic' ? 'silma' : 'kokoro');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

/** Routes Arabic to SILMA and English to Kokoro. There is intentionally no provider fallback. */
export async function handleTtsWithFallback(payloadValue: unknown, clientIp: string, _unusedApiKey: string | undefined, backends: TtsBackends = defaultBackends): Promise<Response> {
  const payload = asPayload(payloadValue);
  if (payload.adultContentConsent !== true) return jsonResponse({ error: 'Adult access consent is required.' }, 403);
  const route = classifyVoiceRoute(payload.text);
  if (route === 'unsupported') return jsonResponse({ error: 'Speech is unavailable for this language. The text response remains available.', code: 'TTS_LANGUAGE_UNSUPPORTED' }, 422);
  const backend = route === 'arabic' ? backends.silma : backends.kokoro;
  const requestPayload = route === 'english' ? { ...payload, voice: 'af_kore' } : payload;
  try {
    return addProviderHeader(await backend(makeBackendRequest(requestPayload, clientIp)), route);
  } catch {
    return jsonResponse({ error: route === 'arabic' ? 'Arabic speech synthesis is temporarily unavailable.' : 'English speech synthesis is temporarily unavailable.', code: route === 'arabic' ? 'SILMA_UNAVAILABLE' : 'KOKORO_UNAVAILABLE', retryable: true }, 503);
  }
}
