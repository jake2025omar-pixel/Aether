import assert from 'node:assert/strict';
import { handleTtsWithFallback } from './ttsFallback';

const audioResponse = () => new Response(new Uint8Array([1, 2, 3]), {
  status: 200,
  headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
});

async function run(): Promise<void> {
  let calls = 0;
  let captured: Record<string, unknown> | undefined;
  const result = await handleTtsWithFallback(
    { text: 'مرحباً، هل تسمعني؟', adultContentConsent: true, voice: 'af_heart' },
    '203.0.113.10',
    'unused-key',
    {
      kokoro: async (request) => {
        calls += 1;
        captured = await request.json() as Record<string, unknown>;
        return audioResponse();
      },
    },
  );

  assert.equal(result.status, 200);
  assert.equal(result.headers.get('X-Aether-TTS-Provider'), 'kokoro');
  assert.equal(captured?.voice, 'af_kore');
  assert.equal(captured?.text, 'مرحباً، هل تسمعني؟');
  assert.equal(calls, 1);

  let deniedCalls = 0;
  const denied = await handleTtsWithFallback(
    { text: 'hello', adultContentConsent: false },
    'unknown',
    undefined,
    { kokoro: async () => { deniedCalls += 1; return audioResponse(); } },
  );
  assert.equal(denied.status, 403);
  assert.equal(deniedCalls, 0);

  const unavailable = await handleTtsWithFallback(
    { text: 'Hello.', adultContentConsent: true },
    'unknown',
    undefined,
    { kokoro: async () => { throw new Error('private internal detail'); } },
  );
  assert.equal(unavailable.status, 502);
  assert.equal(await unavailable.text().then((body) => body.includes('private internal detail')), false);

  console.log('[PASS] Kokoro-only TTS tests passed: Arabic and English use one provider, with no Gemini or browser fallback.');
}

run().catch((error: unknown) => {
  console.error('[FAIL] Kokoro-only TTS tests failed:', error);
  process.exit(1);
});
