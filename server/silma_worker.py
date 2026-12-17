#!/usr/bin/env python3
"""Long-lived SILMA TTS worker for Aether.

Stdout is a JSON-lines protocol. Diagnostic output belongs on stderr so the
Node supervisor can safely parse responses and never expose model files to Vite.
"""
from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import time
import traceback
from pathlib import Path


def send(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def fail(message: str, code: str = "SILMA_WORKER_ERROR") -> None:
    send({"type": "fatal", "code": code, "error": message})
    raise SystemExit(1)


try:
    from silma_tts.api import SilmaTTS
except Exception as exc:  # pragma: no cover - exercised by deployment failures
    fail(f"Unable to import official SILMA implementation: {exc}", "SILMA_IMPORT_FAILED")

ref_audio = Path(os.environ.get("SILMA_REF_AUDIO", ""))
if not ref_audio.is_file():
    fail(f"SILMA reference audio does not exist: {ref_audio}", "SILMA_REFERENCE_MISSING")

try:
    try:
        import torch
        torch.set_num_threads(int(os.environ.get("SILMA_TORCH_THREADS", "1")))
        torch.set_num_interop_threads(1)
    except Exception as exc:
        print(f"[Aether SILMA] torch thread tuning skipped: {exc}", file=sys.stderr, flush=True)
    device = os.environ.get("SILMA_DEVICE", "cpu")
    print(f"[Aether SILMA] initializing device={device}", file=sys.stderr, flush=True)
    model = SilmaTTS(
        device=device,
        enable_normalizer=True,
        force_tashkeel=True,
        use_ema=False,
    )
except Exception as exc:  # pragma: no cover - depends on host/model runtime
    traceback.print_exc(file=sys.stderr)
    fail(f"SILMA initialization failed: {exc}", "SILMA_INIT_FAILED")

send({"type": "ready", "device": device, "reference": str(ref_audio)})

for raw_line in sys.stdin:
    raw_line = raw_line.strip()
    if not raw_line:
        continue
    request = None
    try:
        request = json.loads(raw_line)
        request_id = str(request.get("id", ""))
        text = str(request.get("text", "")).strip()
        if not request_id or not text:
            raise ValueError("SILMA request requires id and non-empty text")
        if len(text) > int(os.environ.get("SILMA_MAX_INPUT_CHARS", "4000")):
            raise ValueError("SILMA request exceeds the configured per-request character limit")

        output_path = None
        started = time.perf_counter()
        print(f"[Aether SILMA] inference_start id={request_id} chars={len(text)}", file=sys.stderr, flush=True)
        try:
            with tempfile.NamedTemporaryFile(prefix="aether-silma-", suffix=".wav", delete=False) as output:
                output_path = output.name

            wav, sample_rate, _ = model.infer(
                ref_file=str(ref_audio),
                ref_text=str(request.get("ref_text", "")).strip(),
                gen_text=text,
                file_wave=output_path,
                seed=int(request.get("seed", os.environ.get("SILMA_SEED", "424242"))),
                speed=float(request.get("speed", "1.0")),
                # Official default is 16. On this CPU-only host it did not
                # complete a three-segment reply within 420s; keep the
                # quality/performance trade-off explicit and configurable.
                nfe_step=int(request.get("nfe_step", os.environ.get("SILMA_NFE_STEP", "8"))),
                force_tashkeel=True,
                normalize_numbers=True,
            )
            audio = Path(output_path).read_bytes()
            send({
                "type": "result",
                "id": request_id,
                "audio": base64.b64encode(audio).decode("ascii"),
                "sample_rate": int(sample_rate),
                "duration": float(len(wav) / sample_rate),
                "generation_seconds": round(time.perf_counter() - started, 3),
            })
            print(f"[Aether SILMA] inference_done id={request_id} seconds={time.perf_counter() - started:.3f}", file=sys.stderr, flush=True)
        finally:
            if output_path:
                try:
                    Path(output_path).unlink(missing_ok=True)
                except Exception:
                    pass
    except Exception as exc:  # keep the worker alive after a bad request
        traceback.print_exc(file=sys.stderr)
        send({
            "type": "error",
            "id": str((request or {}).get("id", "")),
            "code": "SILMA_INFERENCE_FAILED",
            "error": str(exc),
        })
