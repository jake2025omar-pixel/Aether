from __future__ import annotations

import base64
import os
import threading
import tempfile
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from silma_tts.api import SilmaTTS

ROOT = Path(__file__).resolve().parent
REF_AUDIO = Path(os.environ.get("SILMA_REF_AUDIO", ROOT / "assets" / "silma-ref-voice-commercial.wav"))
DEVICE = os.environ.get("SILMA_DEVICE", "cpu")
NFE_STEP = int(os.environ.get("SILMA_NFE_STEP", "8"))
SEED = int(os.environ.get("SILMA_SEED", "424242"))
MAX_TEXT_LENGTH = int(os.environ.get("SILMA_MAX_INPUT_CHARS", "4000"))

if not REF_AUDIO.is_file():
    raise RuntimeError(f"SILMA reference audio is missing: {REF_AUDIO}")

try:
    import torch
    torch.set_num_threads(int(os.environ.get("SILMA_TORCH_THREADS", "1")))
    torch.set_num_interop_threads(1)
except Exception:
    pass

model = SilmaTTS(
    device=DEVICE,
    enable_normalizer=True,
    force_tashkeel=True,
    use_ema=False,
)
model_lock = threading.Lock()
app = FastAPI(title="Aether SILMA Arabic TTS", version="1.0.0")


class SynthesisRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_LENGTH)
    seed: int = SEED
    speed: float = 1.0


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ready", "provider": "silma", "device": DEVICE}


@app.post("/v1/tts")
def synthesize(request: SynthesisRequest) -> Response:
    text = request.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Speech text is required.")
    try:
        with model_lock:
            with tempfile.NamedTemporaryFile(prefix="aether-silma-", suffix=".wav", delete=False) as output_file:
                output_path = Path(output_file.name)
            try:
                model.infer(
                    ref_file=str(REF_AUDIO),
                    ref_text="",
                    gen_text=text,
                    file_wave=str(output_path),
                    seed=request.seed,
                    speed=request.speed,
                    nfe_step=NFE_STEP,
                    force_tashkeel=True,
                    normalize_numbers=True,
                )
                audio = output_path.read_bytes()
            finally:
                output_path.unlink(missing_ok=True)
        return Response(
            content=audio,
            media_type="audio/wav",
            headers={
                "Cache-Control": "no-store",
                "X-Aether-TTS-Provider": "silma",
                "X-SILMA-Device": DEVICE,
            },
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"SILMA inference failed: {exc}") from exc
