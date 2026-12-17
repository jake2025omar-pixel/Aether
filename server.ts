import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { AETHER_COMPANION_SYSTEM_PROMPT } from './server/companionSystemPrompt';
import { handleTtsWithFallback } from './server/ttsFallback';
import { warmKokoroTts } from './server/kokoroTts';
import { warmSilmaTts } from './server/silmaTts';

dotenv.config();

// Keep the production route on currently documented Gemini text models.
// Do not silently retry deprecated or invented model IDs: they turn a valid
// API key into a misleading "no model" failure.
const PRIMARY_GEMINI_MODEL = 'gemini-3.8-flash';
const CANDIDATE_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];
const GEMINI_REQUEST_TIMEOUT_MS = 45_000;

// Track models that have hit temporary upstream quota or demand limits (e.g. 503 / 429)
const modelCooldowns = new Map<string, number>();

function isModelCoolingDown(model: string): boolean {
  const until = modelCooldowns.get(model);
  if (!until) return false;
  if (Date.now() > until) {
    modelCooldowns.delete(model);
    return false;
  }
  return true;
}

function areAllModelsCoolingDown(): boolean {
  return CANDIDATE_MODELS.every((m) => isModelCoolingDown(m));
}

function isQuotaError(errStr: string): boolean {
  const lower = errStr.toLowerCase();
  return (
    lower.includes('quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('exceeded your current quota')
  );
}

function markModelRateLimited(model: string, isQuotaExhausted = false) {
  // If quota is exhausted, back off for 12 hours; for temporary demand spikes, 20 seconds
  const duration = isQuotaExhausted ? 12 * 60 * 60 * 1000 : 20 * 1000;
  modelCooldowns.set(model, Date.now() + duration);
}

function isTemporaryOverload(errStr: string): boolean {
  const lower = errStr.toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('503') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota exceeded') ||
    lower.includes('high demand') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('spikes in demand')
  );
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const trustedProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS || '', 10);
if (Number.isInteger(trustedProxyHops) && trustedProxyHops > 0 && trustedProxyHops <= 5) {
  app.set('trust proxy', trustedProxyHops);
}

// Security: Disable express fingerprinting
app.disable('x-powered-by');

// Security headers. The website calls its API same-origin; do not expose the AI proxy to arbitrary origins.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Security: Keep a bounded request body while allowing the documented 20,000-character message limit.
app.use(express.json({ limit: '128kb' }));

// In-memory sliding rate limiter for AI Chat requests (300 requests / minute / IP)
const rateLimitMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 300;

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const timestamps = rateLimitMap.get(ip) || [];
  const validTimestamps = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (validTimestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitMap.set(ip, validTimestamps);
    return true;
  }
  validTimestamps.push(now);
  rateLimitMap.set(ip, validTimestamps);
  return false;
}

// Clean up stale rate limiter entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, timestamps] of rateLimitMap.entries()) {
    const valid = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (valid.length === 0) {
      rateLimitMap.delete(ip);
    } else {
      rateLimitMap.set(ip, valid);
    }
  }
}, 5 * 60 * 1000);

// Initialize GoogleGenAI client from a server-only environment secret.
const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
const ai = apiKey
  ? new GoogleGenAI({ apiKey })
  : null;

// Health check endpoint
app.get('/api/health', (_req, res) => {
  const configured = Boolean(apiKey);
  res.json({
    status: configured ? 'ok' : 'degraded',
    model: PRIMARY_GEMINI_MODEL,
    provider: 'gemini',
    geminiConfigured: configured,
    ...(configured ? {} : { code: 'AI_NOT_CONFIGURED' }),
  });
});

// Server-side TTS: Arabic -> SILMA, English -> Kokoro. No browser or Gemini TTS fallback.
app.post('/api/tts', async (req, res) => {
  const speechResponse = await handleTtsWithFallback(
    req.body,
    req.ip || req.socket.remoteAddress || 'unknown',
    undefined,
  );
  speechResponse.headers.forEach((value, key) => res.setHeader(key, value));
  const audioOrError = await speechResponse.arrayBuffer();
  res.status(speechResponse.status).send(Buffer.from(audioOrError));
});

// Firebase Authentication Reverse Proxy for same-origin auth handling
app.use('/__/auth', async (req, res) => {
  const authDomain = process.env.VITE_FIREBASE_AUTH_DOMAIN || 'aether-efab5.firebaseapp.com';
  const targetUrl = `https://${authDomain}/__/auth${req.url}`;
  try {
    const upstreamRes = await fetch(targetUrl, {
      method: req.method,
      headers: {
        'Accept': req.headers.accept || '*/*',
        'User-Agent': req.headers['user-agent'] || 'AetherAI-Auth-Proxy',
      },
    });

    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower !== 'transfer-encoding' && lower !== 'content-encoding') {
        res.setHeader(key, value);
      }
    });

    res.status(upstreamRes.status);
    const bodyBuffer = await upstreamRes.arrayBuffer();
    res.send(Buffer.from(bodyBuffer));
  } catch (proxyErr) {
    console.warn('[AetherAI Auth Proxy] Failed to proxy auth request:', proxyErr);
    res.status(502).send('Auth proxy failed');
  }
});

// Streaming Chat API endpoint
app.post('/api/chat', async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

  if (isRateLimited(clientIp)) {
    return res.status(429).json({
      error: 'AI service is temporarily rate limited. Please try again shortly.',
      code: 'AI_RATE_LIMITED',
      retryable: true,
    });
  }

  if (req.body?.adultContentConsent !== true) {
    return res.status(403).json({ error: 'Adult access consent is required.' });
  }

  const { message, history = [], stream = false } = req.body;

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Message is required and must be a string.' });
  }

  const trimmedMessage = message.trim();
  if (!trimmedMessage) {
    return res.status(400).json({ error: 'Message cannot be empty.' });
  }

  if (trimmedMessage.length > 20000) {
    return res.status(400).json({ error: 'Message exceeds maximum allowed length of 20,000 characters.' });
  }

  // Sanitize history payload
  const safeHistory = Array.isArray(history)
    ? history.slice(-12).filter((item) => item && typeof item.text === 'string').map((item) => ({
        role: item.role === 'model' || item.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(item.text).slice(0, 1200) }],
      }))
    : [];

  const providerAbortController = new AbortController();
  let isClientDisconnected = false;
  req.once('aborted', () => {
    isClientDisconnected = true;
    providerAbortController.abort();
  });

  const defaultSystemInstruction = AETHER_COMPANION_SYSTEM_PROMPT;

  // Format contents for @google/genai
  const contents = [
    ...safeHistory,
    {
      role: 'user',
      parts: [{ text: trimmedMessage }],
    },
  ];

  if (!apiKey || !ai) {
    return res.status(503).json({
      error: 'Gemini AI is not configured. No generated response is available.',
      code: 'AI_NOT_CONFIGURED',
      retryable: false,
    });
  }

  const clientAi = ai;

  const ignoreCooldown = areAllModelsCoolingDown();

  if (stream) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let streamSucceeded = false;
    for (const model of CANDIDATE_MODELS) {
      if (isClientDisconnected) break;
      if (!ignoreCooldown && isModelCoolingDown(model)) continue;
      const streamAttemptController = new AbortController();
      const streamAttemptTimeout = setTimeout(() => streamAttemptController.abort(), GEMINI_REQUEST_TIMEOUT_MS);
      const onProviderAbort = () => streamAttemptController.abort();
      providerAbortController.signal.addEventListener('abort', onProviderAbort, { once: true });
      try {
        const responseStream = await clientAi.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction: defaultSystemInstruction,
            temperature: 0.7,
            maxOutputTokens: 2048,
            abortSignal: streamAttemptController.signal,
          },
        });

        for await (const chunk of responseStream) {
          if (isClientDisconnected) break;
          const text = chunk.text;
          if (text) {
            res.write(`data: ${JSON.stringify({ text })}\n\n`);
          }
        }

        if (isClientDisconnected) break;
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
        streamSucceeded = true;
        break;
      } catch (err: unknown) {
        const errStr = String(err instanceof Error ? err.message : err);
        console.warn(`[AetherAI Server] Stream attempt for ${model} failed: ${errStr}`);
        if (isTemporaryOverload(errStr)) {
          markModelRateLimited(model, isQuotaError(errStr));
        }
      } finally {
        clearTimeout(streamAttemptTimeout);
        providerAbortController.signal.removeEventListener('abort', onProviderAbort);
      }
    }

    if (!streamSucceeded && !isClientDisconnected) {
      res.write(`data: ${JSON.stringify({ error: 'Gemini did not return a generated response.', code: 'AI_UNAVAILABLE' })}\n\n`);
      res.write(`data: ${JSON.stringify({ done: true, ok: false })}\n\n`);
      res.end();
    }
  } else {
    let lastError: string | null = null;
    for (const model of CANDIDATE_MODELS) {
      if (isClientDisconnected || providerAbortController.signal.aborted) break;
      if (!ignoreCooldown && isModelCoolingDown(model)) continue;

      const attemptController = new AbortController();
      // The browser gives the request 55 seconds; allow one real provider attempt enough time
      // to complete instead of aborting every valid Gemini request after a fixed 12-second window.
      const attemptTimeout = setTimeout(() => attemptController.abort(), GEMINI_REQUEST_TIMEOUT_MS);
      const onAbort = () => attemptController.abort();
      providerAbortController.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const response = await clientAi.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: defaultSystemInstruction,
            temperature: 0.7,
            maxOutputTokens: 2048,
            abortSignal: attemptController.signal,
          },
        });

        const candidateParts = response.candidates?.[0]?.content?.parts;
        const textFromParts = candidateParts?.map((p: any) => p.text || '').join('') || '';
        const generatedText = (response.text || textFromParts || '').trim();

        if (generatedText) {
          clearTimeout(attemptTimeout);
          providerAbortController.signal.removeEventListener('abort', onAbort);
          if (res.headersSent || res.writableEnded) return;
          return res.json({
            text: generatedText,
            model,
          });
        }
      } catch (err: unknown) {
        const errStr = String(err instanceof Error ? err.message : err);
        lastError = errStr;
        if (
          isClientDisconnected ||
          providerAbortController.signal.aborted ||
          attemptController.signal.aborted ||
          errStr.toLowerCase().includes('abort')
        ) {
          console.log(`[AetherAI Server] Request canceled or timed out during ${model}`);
          break;
        }
        console.warn(`[AetherAI Server] GenerateContent attempt for ${model} failed: ${errStr}`);
        if (isTemporaryOverload(errStr)) {
          markModelRateLimited(model, isQuotaError(errStr));
        }
      } finally {
        clearTimeout(attemptTimeout);
        providerAbortController.signal.removeEventListener('abort', onAbort);
      }
    }

    if (isClientDisconnected || res.headersSent || res.writableEnded) {
      return;
    }

    console.warn(`[AetherAI Server] All candidate models exhausted; no generated response is available. Last error: ${lastError}`);
    return res.status(503).json({
      error: 'Gemini is temporarily unavailable. No generated response is available.',
      code: 'AI_UNAVAILABLE',
      retryable: true,
      lastError: lastError ? String(lastError).slice(0, 200) : undefined,
    });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  // Always serve public assets (VRM, FBX, images) directly
  app.use(express.static(path.resolve(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.vrm')) {
        res.setHeader('Content-Type', 'model/gltf-binary');
      }
    },
  }));

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
    void warmKokoroTts()
      .then(() => console.log('[AetherAI TTS] Kokoro model warmed and ready.'))
      .catch((error) => console.warn('[AetherAI TTS] Kokoro warmup deferred:', error));
    // SILMA is intentionally lazy on CPU hosts: its official runtime can use
    // multiple GiB during initialization and must not compete with Gemini and
    // the rest of Aether while the server is becoming ready. Set
    // SILMA_WARMUP=true only on a host with enough headroom.
    if (process.env.SILMA_WARMUP === 'true') {
      void warmSilmaTts()
        .then(() => console.log('[AetherAI TTS] SILMA Arabic worker warmed and ready.'))
        .catch((error) => console.warn('[AetherAI TTS] SILMA warmup deferred:', error));
    } else {
      console.log('[AetherAI TTS] SILMA will initialize lazily on the first Arabic request.');
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
});
