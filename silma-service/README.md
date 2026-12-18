# Aether SILMA Arabic TTS service

This service runs the official SILMA TTS v1 model as a persistent Python process. It exposes `GET /health` and `POST /v1/tts`, returning PCM16 WAV audio with `X-Aether-TTS-Provider: silma`.

Required environment variables are `SILMA_REF_AUDIO`, `SILMA_DEVICE`, `SILMA_NFE_STEP`, and optional `SILMA_TORCH_THREADS`. The commercial reference voice must be supplied with the appropriate license.

Run locally with:

```bash
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```
