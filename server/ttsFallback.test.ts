import assert from 'node:assert/strict';
import { handleTtsWithFallback, type TtsBackends } from './ttsFallback';

const audioResponse = () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'audio/wav' } });
async function requestPayload(request: Request): Promise<Record<string, unknown>> { return await request.json() as Record<string, unknown>; }
const english = { text: 'Hello, this is a short test.', adultContentConsent: true };
const arabic = { text: 'مرحبًا، هل تسمعني؟', adultContentConsent: true };

async function run(): Promise<void> {
  let arabicCalls = 0; let englishCalls = 0; let capturedArabic: Record<string, unknown> | undefined;
  const backends: TtsBackends = {
    silma: async (request) => { arabicCalls += 1; capturedArabic = await requestPayload(request); return audioResponse(); },
    kokoro: async () => { englishCalls += 1; return audioResponse(); },
  };
  const arResult = await handleTtsWithFallback(arabic, 'test', undefined, backends);
  assert.equal(arResult.status, 200); assert.equal(arResult.headers.get('X-Aether-TTS-Provider'), 'silma');
  assert.equal(arabicCalls, 1); assert.equal(englishCalls, 0); assert.equal(capturedArabic?.text, arabic.text);

  const enResult = await handleTtsWithFallback(english, 'test', undefined, backends);
  assert.equal(enResult.status, 200); assert.equal(enResult.headers.get('X-Aether-TTS-Provider'), 'kokoro');
  assert.equal(arabicCalls, 1); assert.equal(englishCalls, 1);

  let unsupportedCalls = 0;
  const unsupported = await handleTtsWithFallback({ text: '12345 !!!', adultContentConsent: true }, 'test', undefined, { silma: async () => { unsupportedCalls += 1; return audioResponse(); }, kokoro: async () => { unsupportedCalls += 1; return audioResponse(); } });
  assert.equal(unsupported.status, 422); assert.equal(unsupportedCalls, 0);

  let silmaCalls = 0; let kokoroFallbackCalls = 0;
  const failedArabic = await handleTtsWithFallback(arabic, 'test', undefined, { silma: async () => { silmaCalls += 1; throw new Error('silma down'); }, kokoro: async () => { kokoroFallbackCalls += 1; return audioResponse(); } });
  assert.equal(failedArabic.status, 503); assert.equal(silmaCalls, 1); assert.equal(kokoroFallbackCalls, 0);

  const failedEnglish = await handleTtsWithFallback(english, 'test', undefined, { silma: async () => { throw new Error('must not call'); }, kokoro: async () => { throw new Error('kokoro down'); } });
  assert.equal(failedEnglish.status, 503);
  console.log('[PASS] SILMA/Kokoro language-routing tests passed.');
}
run().catch((error: unknown) => { console.error('[FAIL] TTS routing tests failed:', error); process.exit(1); });
