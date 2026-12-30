#!/usr/bin/env python3
"""Serve WhisperLiveKit streaming and a local, full-recording faster-whisper pass."""

import argparse
import asyncio
import hmac
import inspect
import io
import logging
import os
import re
import sys
import wave
from contextlib import asynccontextmanager
from functools import wraps
from itertools import chain

import av
import numpy as np
import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse
from starlette.datastructures import UploadFile
from whisperlivekit.parse_args import parse_args
from whisperlivekit.timed_objects import join_texts

TRANSCRIPTIONS = "/v1/audio/transcriptions"
MAX_UPLOAD = 25 * 1024 * 1024
MAX_AUDIO_SAMPLES = 16000 * 600
MAX_PENDING_OFFLINE = 2
_SENSITIVE_QUERY = re.compile(r"([?&](?:context|token)=)[^&\s\"']+", re.IGNORECASE)


class _SensitiveLogFilter(logging.Filter):
    """Scrub recognition prompts and tokens from Uvicorn/WLK logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        if "context=" in message.lower() or "token=" in message.lower():
            record.msg = _SENSITIVE_QUERY.sub(r"\1***", message)
            record.args = ()
        if "Context text:" in message or "context_text" in message:
            return False
        return True


def install_log_filters():
    flt = _SensitiveLogFilter()
    for name in ("", "uvicorn", "uvicorn.error", "uvicorn.access", "whisperlivekit"):
        logger = logging.getLogger(name)
        logger.addFilter(flt)
        for handler in logger.handlers:
            handler.addFilter(flt)
    for noisy in (
        "whisperlivekit.simul_whisper.align_att_base",
        "whisperlivekit.simul_whisper.simul_whisper",
    ):
        logging.getLogger(noisy).setLevel(logging.WARNING)


def parse_options():
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--min-silence-ms", type=int, default=600)
    parser.add_argument("--offline-model", default="reuse", help="reuse or a cached model name/path")
    parser.add_argument("--offline-device", default="cuda")
    parser.add_argument("--offline-compute-type", default="float16")
    parser.add_argument("--offline-beam-size", type=int, default=5)
    parser.add_argument("--offline-only", action="store_true", help="skip the streaming engine")
    options, remaining = parser.parse_known_args()
    if "-h" in remaining or "--help" in remaining:
        parser.print_help()
    config = parse_args(remaining)
    if options.min_silence_ms < 0 or options.offline_beam_size < 1:
        parser.error("silence must be nonnegative and beam size must be positive")
    if options.offline_only and options.offline_model == "reuse":
        parser.error("--offline-only requires an explicit --offline-model name or path")
    if bool(config.ssl_certfile) != bool(config.ssl_keyfile):
        parser.error("--ssl-certfile and --ssl-keyfile must be specified together")
    # WLK otherwise fetches a sample on the first startup.
    if config.warmup_file is None:
        config.warmup_file = ""
    return options, config


def configure_live_vad(min_silence_ms):
    from whisperlivekit.silero_vad_iterator import FixedVADIterator

    original = FixedVADIterator.__init__
    signature = inspect.signature(original)

    @wraps(original)
    def init(*args, **kwargs):
        bound = signature.bind(*args, **kwargs)
        bound.arguments.setdefault("min_silence_duration_ms", min_silence_ms)
        original(*bound.args, **bound.kwargs)

    FixedVADIterator.__init__ = init


def streaming_app(config, min_silence_ms):
    from whisperlivekit import basic_server

    configure_live_vad(min_silence_ms)
    app = basic_server.create_app(config)
    # FastAPI can retain included routers instead of flattening their routes.
    # Replace the app's inclusion without modifying WLK's shared router.
    for route in list(app.routes):
        if getattr(route, "original_router", None) is basic_server.router:
            app.routes.remove(route)
            remaining = [r for r in basic_server.router.routes if r.path != TRANSCRIPTIONS]
            app.include_router(APIRouter(routes=remaining))
        elif getattr(route, "path", None) == TRANSCRIPTIONS:
            app.routes.remove(route)
    return app


def offline_app(model_name):
    app = FastAPI(openapi_url=None)

    @app.get("/health")
    async def health():
        return {"status": "ok", "backend": "faster-whisper", "ready": True}

    @app.get("/v1/models")
    async def models():
        return {"object": "list", "data": [{"id": model_name, "object": "model"}]}

    return app


def load_model(app, options):
    if options.offline_model == "reuse":
        asr = app.state.transcription_engine.asr
        model = getattr(asr, "fw_encoder", None)
        if model is None:
            raise RuntimeError(
                "Reuse requires --backend faster-whisper --backend-policy simulstreaming. "
                "Alternatively specify a dedicated --offline-model."
            )
        return model

    from faster_whisper import WhisperModel

    return WhisperModel(
        options.offline_model,
        device=options.offline_device,
        compute_type=options.offline_compute_type,
        local_files_only=True,
    )


def decode_audio(data):
    source = io.BytesIO(data)
    try:
        with wave.open(source, "rb") as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16000, 1, 2):
                if wav.getnframes() > MAX_AUDIO_SAMPLES:
                    raise ValueError("Audio exceeds maximum duration")
                pcm = wav.readframes(wav.getnframes())
                return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    except (wave.Error, EOFError):
        pass
    # PyAV 19 removed the metadata_errors option used by faster-whisper's decoder.
    # Keep decoding in memory and disallow external media references.
    source.seek(0)
    resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
    samples = []
    total_samples = 0
    with av.open(source, container_options={"protocol_whitelist": "pipe"}) as container:
        if not container.streams.audio:
            raise ValueError("Missing audio stream")
        for frame in chain(container.decode(audio=0), [None]):
            for chunk in resampler.resample(frame):
                arr = chunk.to_ndarray().ravel()
                total_samples += arr.size
                if total_samples > MAX_AUDIO_SAMPLES:
                    raise ValueError("Audio exceeds maximum duration")
                samples.append(arr)
    return np.concatenate(samples) if samples else np.empty(0, dtype=np.float32)


def transcribe(model, options, data, language, prompt, response_format):
    lang = language.strip().lower().split("-", 1)[0]
    audio = decode_audio(data)
    if not audio.size:
        raise ValueError("Empty audio stream")
    segments, info = model.transcribe(
        audio,
        beam_size=options.offline_beam_size,
        language=None if lang in ("", "auto") else lang,
        initial_prompt=prompt or None,
        condition_on_previous_text=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": options.min_silence_ms},
    )
    # Inference is lazy. Exhaust the iterator in the same worker under the lock.
    segments = list(segments)
    text = join_texts(segment.text.strip() for segment in segments)
    if response_format == "text":
        return PlainTextResponse(text)
    if response_format == "verbose_json":
        return {
            "task": "transcribe",
            "language": info.language,
            "duration": info.duration,
            "text": text,
            "segments": [
                {"id": s.id, "start": s.start, "end": s.end, "text": s.text.strip()}
                for s in segments
            ],
        }
    return {"text": text}


def create_app(options, config):
    app = (
        offline_app(options.offline_model)
        if options.offline_only
        else streaming_app(config, options.min_silence_ms)
    )
    original_lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(app):
        async with original_lifespan(app) as state:
            app.state.offline_model = load_model(app, options)
            app.state.offline_lock = asyncio.Lock()
            app.state.offline_pending = 0
            try:
                yield state
            finally:
                del app.state.offline_model

    app.router.lifespan_context = lifespan

    # Bound multipart overhead as well as the file itself, including chunked uploads.
    @app.post(TRANSCRIPTIONS, max_body_size=MAX_UPLOAD + 64 * 1024)
    async def transcriptions(request: Request):
        expected = config.api_token or os.environ.get("WLK_API_TOKEN")
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if expected and (
            scheme.lower() != "bearer"
            or not hmac.compare_digest(token.strip().encode(), expected.encode())
        ):
            raise HTTPException(401, "Invalid or missing API token")

        if app.state.offline_pending >= MAX_PENDING_OFFLINE:
            raise HTTPException(429, "Too many pending offline transcription requests")
        app.state.offline_pending += 1
        try:
            async with request.form(max_files=1, max_fields=16) as form:
                response_format = form.get("response_format", "json")
                language = form.get("language", "")
                prompt = form.get("prompt", "")
                if response_format not in ("json", "text", "verbose_json"):
                    raise HTTPException(400, "Unsupported response_format")
                if not isinstance(language, str) or not isinstance(prompt, str):
                    raise HTTPException(400, "Expected text fields")
                file = form.get("file")
                if not isinstance(file, UploadFile):
                    raise HTTPException(400, "Missing audio file")
                data = await file.read(MAX_UPLOAD + 1)
                if len(data) > MAX_UPLOAD:
                    raise HTTPException(413, "Audio exceeds 25 MiB")
                if not data:
                    raise HTTPException(400, "Empty audio file")

            async with app.state.offline_lock:
                if await request.is_disconnected():
                    raise HTTPException(499, "Client disconnected")
                worker = asyncio.create_task(
                    asyncio.to_thread(
                        transcribe,
                        app.state.offline_model,
                        options,
                        data,
                        language,
                        prompt,
                        response_format,
                    )
                )
                try:
                    return await asyncio.shield(worker)
                except asyncio.CancelledError:
                    # Cancelling the request cannot stop a GPU worker already in flight.
                    await worker
                    raise
                except (ValueError, av.error.FFmpegError) as exc:
                    raise HTTPException(400, "Invalid audio or language") from exc
        finally:
            app.state.offline_pending -= 1

    return app


def reject_downloads(event, args):
    # The WLK decoder uses urllib directly when a checkpoint is missing or corrupt.
    if event == "urllib.Request":
        raise RuntimeError("Network downloads disabled. Install the model locally before starting.")


def main():
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    sys.addaudithook(reject_downloads)
    options, config = parse_options()
    logging.basicConfig(level=config.log_level)
    install_log_filters()
    uvicorn.run(
        create_app(options, config),
        host=config.host,
        port=config.port,
        lifespan="on",
        ssl_certfile=config.ssl_certfile,
        ssl_keyfile=config.ssl_keyfile,
        forwarded_allow_ips=config.forwarded_allow_ips,
    )


if __name__ == "__main__":
    main()
