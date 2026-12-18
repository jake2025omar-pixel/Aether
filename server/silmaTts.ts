import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectWav } from '../src/lib/audio/wav';

const MAX_TEXT_LENGTH = 4_000;
// The first request includes official model initialization and weight loading
// on CPU. 420s is an evidence-based upper bound for this host, not a provider
// fallback; subsequent requests reuse the same worker.
const REQUEST_TIMEOUT_MS = Number(process.env.SILMA_REQUEST_TIMEOUT_MS || 420_000);
const MAX_QUEUE = Number(process.env.SILMA_MAX_QUEUE || 8);
const ROOT = process.cwd();
const DEFAULT_PYTHON = '/home/ubuntu/miniforge3/envs/silma311/bin/python';
const configuredPython = process.env.SILMA_PYTHON?.trim();
const python = configuredPython || (fs.existsSync(DEFAULT_PYTHON) ? DEFAULT_PYTHON : 'python3');
const workerPath = path.resolve(ROOT, 'server/silma_worker.py');
const refAudio = path.resolve(ROOT, 'server/assets/silma-ref-voice-commercial.wav');
const runtimeCacheRoot = process.env.AETHER_RUNTIME_CACHE_DIR || '/tmp/aether-cache';
const remoteServiceUrl = process.env.SILMA_SERVICE_URL?.trim().replace(/\/$/, '');

type Pending = { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
let worker: ChildProcessWithoutNullStreams | null = null;
let buffer = '';
let ready = false;
let starting: Promise<void> | null = null;
const pending = new Map<string, Pending>();
const queue: Array<{ id: string; text: string; resolve: (b: Uint8Array) => void; reject: (e: Error) => void }> = [];
let active = false;

function controlled(message: string): Error { return new Error(message); }

function rejectAll(error: Error): void {
  for (const [id, item] of pending) { clearTimeout(item.timer); item.reject(error); pending.delete(id); }
  while (queue.length) queue.shift()!.reject(error);
}

function stopWorker(error: Error): void {
  ready = false;
  const old = worker;
  worker = null;
  if (old && !old.killed) old.kill('SIGTERM');
  rejectAll(error);
}

function handleLine(line: string): void {
  let message: any;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === 'ready') { ready = true; void drain(); return; }
  if (message.type === 'fatal') { stopWorker(controlled(message.error || 'SILMA worker failed to initialize.')); return; }
  const item = pending.get(String(message.id));
  if (!item) return;
  pending.delete(String(message.id));
  clearTimeout(item.timer);
  if (message.type === 'error') item.reject(controlled(message.error || 'SILMA inference failed.'));
  else {
    try {
      const bytes = new Uint8Array(Buffer.from(String(message.audio), 'base64'));
      if (!inspectWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)) throw controlled('SILMA returned an invalid WAV.');
      item.resolve(bytes);
    } catch (error) { item.reject(error instanceof Error ? error : controlled('SILMA returned invalid audio.')); }
  }
  active = false;
  void drain();
}

async function ensureWorker(): Promise<void> {
  if (ready && worker) return;
  if (starting) return starting;
  starting = new Promise<void>((resolve, reject) => {
    if (!fs.existsSync(workerPath) || !fs.existsSync(refAudio)) { starting = null; reject(controlled('SILMA runtime assets are missing.')); return; }
    const child = spawn(python, [workerPath], {
      cwd: ROOT,
      env: {
        ...process.env,
        SILMA_REF_AUDIO: refAudio,
        SILMA_DEVICE: process.env.SILMA_DEVICE || 'cpu',
        SILMA_TORCH_THREADS: process.env.SILMA_TORCH_THREADS || '1',
        SILMA_NFE_STEP: process.env.SILMA_NFE_STEP || '8',
        HF_HOME: process.env.HF_HOME || path.join(runtimeCacheRoot, 'huggingface'),
        HF_HUB_CACHE: process.env.HF_HUB_CACHE || path.join(runtimeCacheRoot, 'huggingface', 'hub'),
        TRANSFORMERS_CACHE: process.env.TRANSFORMERS_CACHE || path.join(runtimeCacheRoot, 'huggingface', 'transformers'),
        OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '1',
        MKL_NUM_THREADS: process.env.MKL_NUM_THREADS || '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    worker = child;
    const fail = (error: Error) => { if (starting) { starting = null; reject(error); } stopWorker(error); };
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); handleLine(line); index = buffer.indexOf('\n'); }
    });
    child.stderr.on('data', (chunk: Buffer) => console.warn(`[Aether SILMA] ${chunk.toString().trim()}`));
    child.once('error', (error) => fail(error));
    child.once('exit', (code, signal) => { if (ready || pending.size || queue.length) fail(controlled(`SILMA worker exited (${code ?? signal ?? 'unknown'}).`)); });
    const deadline = setTimeout(() => fail(controlled('SILMA worker initialization timed out.')), 240_000);
    const onReady = () => { clearTimeout(deadline); if (starting) { starting = null; resolve(); } };
    const originalReady = handleLine;
    // readiness is observed by polling the state without changing the JSON protocol
    const poll = setInterval(() => { if (ready) { clearInterval(poll); onReady(); } }, 25);
    void originalReady;
  });
  return starting;
}

async function drain(): Promise<void> {
  if (active || queue.length === 0) return;
  try { await ensureWorker(); } catch (error) { const item = queue.shift(); item?.reject(error instanceof Error ? error : controlled('SILMA unavailable.')); return void drain(); }
  const item = queue.shift();
  if (!item || !worker || !ready) return;
  active = true;
  const timer = setTimeout(() => { pending.delete(item.id); active = false; item.reject(controlled('SILMA inference timed out.')); stopWorker(controlled('SILMA worker timed out.')); void drain(); }, REQUEST_TIMEOUT_MS);
  pending.set(item.id, { resolve: item.resolve, reject: item.reject, timer });
  worker.stdin.write(JSON.stringify({ id: item.id, text: item.text, seed: Number(process.env.SILMA_SEED || 424242) }) + '\n');
}

export async function warmSilmaTts(): Promise<void> {
  if (remoteServiceUrl) {
    const response = await fetch(`${remoteServiceUrl}/health`);
    if (!response.ok) throw controlled(`Remote SILMA health check returned ${response.status}.`);
    return;
  }
  await ensureWorker();
}

async function synthesizeRemoteSilma(text: string): Promise<Uint8Array> {
  if (!remoteServiceUrl) throw controlled('SILMA_SERVICE_URL is not configured.');
  const response = await fetch(`${remoteServiceUrl}/v1/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/wav' },
    body: JSON.stringify({ text, seed: Number(process.env.SILMA_SEED || 424242), speed: 1.0 }),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw controlled(`Remote SILMA service returned ${response.status}: ${detail}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!inspectWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)) {
    throw controlled('Remote SILMA service returned an invalid WAV.');
  }
  return bytes;
}

export async function synthesizeSilma(text: string): Promise<Uint8Array> {
  const clean = text.trim();
  if (!clean) throw controlled('Speech text is required.');
  if (clean.length > MAX_TEXT_LENGTH) throw controlled('Speech text exceeds SILMA per-request limit.');
  if (remoteServiceUrl) return synthesizeRemoteSilma(clean);
  if (queue.length >= MAX_QUEUE) throw controlled('SILMA speech service is busy.');
  const id = randomUUID();
  const queuedAt = Date.now();
  console.info(`[Aether SILMA] queued id=${id} chars=${clean.length} queue=${queue.length + 1}`);
  const result = new Promise<Uint8Array>((resolve, reject) => queue.push({ id, text: clean, resolve: (bytes) => {
    console.info(`[Aether SILMA] response id=${id} total_ms=${Date.now() - queuedAt}`);
    resolve(bytes);
  }, reject }));
  void drain();
  return result;
}

export async function handleSilmaTtsRequest(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed.' }), { status: 405 });
  let payload: any;
  try { payload = await request.json(); } catch { return new Response(JSON.stringify({ error: 'Request body must be valid JSON.' }), { status: 400 }); }
  if (payload?.adultContentConsent !== true) return new Response(JSON.stringify({ error: 'Adult access consent is required.' }), { status: 403 });
  try {
    const bytes = await synthesizeSilma(typeof payload.text === 'string' ? payload.text : '');
    return new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Aether-TTS-Provider': 'silma' } });
  } catch (error) {
    console.error('[Aether SILMA] synthesis failed:', error instanceof Error ? error.message : error);
    return new Response(JSON.stringify({ error: 'Arabic speech synthesis is temporarily unavailable.', code: 'SILMA_UNAVAILABLE', retryable: true }), { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
}
