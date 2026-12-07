#!/usr/bin/env python3
"""reference-server-sherpa.py — a minimal, working local ASR server (sherpa-onnx 2.x).

This is the **reference implementation** of the "roll your own" path in `docs/CONFIG.zh.md`
§7.1 — not a runtime dependency: the `files` list in `package.json` excludes `scripts/`, so
it never lands in node_modules; it exists to be copied out and used.

It fulfills the client contract of `docs/asr-contract.md`:

    GET  /health                     → 200
    GET  /v1/models                  → {"object":"list","data":[{"id":...}]}
    POST /v1/audio/transcriptions    → OpenAI-compatible, returns verbose_json
    POST /shutdown                   → 200 then exits (the plugin calls it after idleMs)

By design it depends on only two things: **Python stdlib + numpy + sherpa-onnx** (no web
framework). Swapping models (paraformer / sense-voice / whisper …) is a one-line change to
the factory call inside `Engine`.

---------------------------------------------------------------------------
Install (clean environment; Linux / macOS / Windows alike):

    python3 -m venv .venv
    .venv/bin/pip install sherpa-onnx numpy        # Windows: .venv\\Scripts\\pip

Fetch models (HuggingFace, ~500 MB):

    base=https://huggingface.co/csukuangfj
    curl -LO $base/sherpa-onnx-paraformer-zh-2024-03-09/resolve/main/model.int8.onnx
    curl -LO $base/sherpa-onnx-paraformer-zh-2024-03-09/resolve/main/tokens.txt
    curl -LO https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx
    mkdir -p punct
    curl -L  $base/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12/resolve/main/model.onnx -o punct/model.onnx

Run (model paths are configurable — auto-discovered by known file names in the directory,
or specified explicitly one by one):

    .venv/bin/python reference-server-sherpa.py --models ~/asr/models-sherpa
    .venv/bin/python reference-server-sherpa.py --models . --port 8000 --check   # only verifies the models load

Verify:

    curl -s localhost:8000/health
    curl -s -X POST localhost:8000/shutdown

Configure `~/.dsh/asr.json` (local addresses need no key):

    { "baseUrl": "http://127.0.0.1:8000/v1", "model": "paraformer-zh-2024-03-09", "language": "zh",
      "manage": { "start": ["/path/to/.venv/bin/python", "/path/to/reference-server-sherpa.py"],
                  "idleMs": 5000, "waitMs": 60000 } }

---------------------------------------------------------------------------
Two "degraded but never broken" boundaries (the review position):

1. **Punctuation failure → still 200 + text without punctuation.** ct-transformer is an
   optional cosmetic stage; its failure must not turn the whole transcript pipeline into
   `asr-failed`, let alone return a 500.
2. **VAD failure → fall back to one whole-clip recognition pass.** Without VAD only the
   timecodes get coarser (one segment covering the whole request); it is not a missing
   transcript.

Also: even unimplemented, `/shutdown` would never hang the client (the plugin falls back
to killing the process when it can't reach it) — but it is implemented here, and the server
also exits cleanly on SIGINT / SIGTERM.
"""

from __future__ import annotations

import argparse
import email
import email.policy
import io
import json
import os
import signal
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000          # the plugin always sends 16 kHz mono, 16-bit
MAX_UPLOAD_MB = 200          # 45s @16k mono ≈ 1.4 MB; ample headroom so a stray large upload can't hog memory

log_lock = threading.Lock()

# Logs always go to stderr, with UTF-8 set explicitly: the Windows console defaults to cp936,
# and on non-Chinese locales printing a path with accents raises UnicodeEncodeError, taking
# the whole service down.
try:
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, ValueError):
    pass


def log(msg: str) -> None:
    with log_lock:
        print(f"[asr] {msg}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------- model discovery
def discover(models_dir: Path) -> dict[str, Path | None]:
    """Find the four model files in a models directory by their known file names.

    Two layouts are supported (both have actually appeared in the docs):
      models/  model.int8.onnx | model.onnx, tokens.txt, silero_vad.onnx, punct/model.onnx
      models/  paraformer-zh/model.int8.onnx, paraformer-zh/tokens.txt, punct/model.onnx …
    i.e. check the root directory first, then one level of subdirectories; whichever
    directory holds both onnx + tokens.txt wins.
    """
    def first(*cands: Path) -> Path | None:
        for c in cands:
            if c.is_file():
                return c
        return None

    dirs = [models_dir]
    try:
        dirs += [p for p in sorted(models_dir.iterdir()) if p.is_dir()]
    except OSError:
        pass

    para = tokens = None
    for d in dirs:
        p = first(d / "model.int8.onnx", d / "model.onnx")
        t = first(d / "tokens.txt")
        if p and t:
            para, tokens = p, t
            break

    vad = first(models_dir / "silero_vad.onnx", models_dir / "vad" / "silero_vad.onnx")
    punct = first(models_dir / "punct" / "model.onnx", models_dir / "punct.onnx",
                  models_dir / "ct-transformer" / "model.onnx")
    return {"paraformer": para, "tokens": tokens, "vad": vad, "punct": punct}


# --------------------------------------------------------------------- engine
class Engine:
    """Three models + one lock.

    sherpa-onnx's pybind objects are not thread-safe, while the HTTP server is threaded —
    serializing the whole "decode" stage behind one lock saves far more memory than
    building a recognizer per request.
    """

    def __init__(self, paths: dict[str, Path | None], model_name: str, threads: int | None = None):
        try:
            import sherpa_onnx
        except ImportError as exc:  # most likely cause: forgot to install it in the venv
            raise SystemExit(
                f"import sherpa_onnx failed: {exc}\n"
                "  fix: pip install sherpa-onnx numpy   (into the interpreter you point asr.json at)"
            ) from exc

        self.so = sherpa_onnx
        self.model_name = model_name
        self.lock = threading.Lock()
        self._punct_broken = False
        self._vad_broken = False

        para, tokens = paths.get("paraformer"), paths.get("tokens")
        if not para or not tokens:
            raise SystemExit(
                "paraformer model / tokens.txt not found.\n"
                f"  looked in: {para.parent if para else '(no dir)'}\n"
                "  pass --models <dir> or --paraformer/--tokens explicitly"
            )

        num_threads = threads or max(1, (os.cpu_count() or 4) // 2)
        log(f"paraformer: {para}  (threads={num_threads})")
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_paraformer(
            paraformer=str(para),
            tokens=str(tokens),
            num_threads=num_threads,
            sample_rate=SAMPLE_RATE,
            feature_dim=80,
            decoding_method="greedy_search",
            debug=False,
            provider="cpu",
        )

        # Punctuation: optional. If it won't load, note it and skip post-processing per
        # segment later (no raise).
        self.punct = None
        punct = paths.get("punct")
        if punct:
            try:
                log(f"punctuation: {punct}")
                self.punct = sherpa_onnx.OfflinePunctuation(
                    sherpa_onnx.OfflinePunctuationConfig(
                        model=sherpa_onnx.OfflinePunctuationModelConfig(
                            ct_transformer=str(punct), num_threads=1, provider="cpu"
                        )
                    )
                )
            except Exception as exc:                       # noqa: BLE001 — cosmetic stage, never fatal
                log(f"punctuation model failed to load, continuing without it: {exc}")
                self._punct_broken = True
        else:
            log("no punctuation model -- transcripts come back unpunctuated (still HTTP 200)")

        # VAD: optional. If broken, recognize the whole clip (coarser timecodes, but not a
        # missing transcript).
        self.vad = None
        self.vad_window = 512
        vad = paths.get("vad")
        if vad:
            try:
                log(f"vad: {vad}")
                cfg = sherpa_onnx.VadModelConfig(
                    silero_vad=sherpa_onnx.SileroVadModelConfig(
                        model=str(vad),
                        threshold=0.5,
                        min_silence_duration=0.35,
                        min_speech_duration=0.15,
                        max_speech_duration=20,
                    ),
                    sample_rate=SAMPLE_RATE,
                    num_threads=1,
                    provider="cpu",
                    debug=False,
                )
                self.vad_window = cfg.silero_vad.window_size
                self.vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=120)
            except Exception as exc:                       # noqa: BLE001
                log(f"vad model failed to load, falling back to whole-file: {exc}")
                self._vad_broken = True
                self.vad = None

        log("engine ready")

    # -- speech spans --------------------------------------------------------
    def speech_spans(self, samples: np.ndarray) -> list[tuple[int, int]]:
        if self.vad is None:
            return [(0, len(samples))]
        try:
            spans: list[tuple[int, int]] = []
            window = self.vad_window
            for i in range(0, len(samples), window):
                chunk = samples[i:i + window]
                if len(chunk) < window:
                    chunk = np.pad(chunk, (0, window - len(chunk)))
                self.vad.accept_waveform(chunk)
            self.vad.flush()
            while not self.vad.empty():
                seg = self.vad.front
                spans.append((int(seg.start), int(seg.start) + len(seg.samples)))
                self.vad.pop()
            return spans
        except Exception as exc:                            # noqa: BLE001
            # degrade once: after this the process stops using VAD entirely, so each request
            # doesn't blow up again
            log(f"vad failed at runtime, disabling it for this process: {exc}")
            self._vad_broken = True
            self.vad = None
            return [(0, len(samples))]

    # -- recognition -----------------------------------------------------------
    def _add_punct(self, text: str) -> str:
        if self.punct is None or self._punct_broken:
            return text
        try:
            # sherpa-onnx 2.x calls it add_punctuation; 1.x called it add_punct.
            # Nearly every example findable online is the 1.x one, and copying it raises
            # AttributeError — accept both.
            fn = getattr(self.punct, "add_punctuation", None) or getattr(self.punct, "add_punct", None)
            if fn is None:
                raise AttributeError("OfflinePunctuation has neither add_punctuation nor add_punct")
            return (fn(text) or "").strip() or text
        except Exception as exc:                            # noqa: BLE001
            log(f"punctuation failed (continuing without it): {exc}")
            self._punct_broken = True                       # report once, don't spam the log
            return text

    def _decode(self, samples: np.ndarray, start: int, end: int) -> dict | None:
        part = samples[start:end]
        if len(part) < SAMPLE_RATE * 0.12:                  # under 120ms is basically noise
            return None
        stream = self.recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, part)
        self.recognizer.decode_stream(stream)
        text = (stream.result.text or "").strip()
        if not text:
            return None
        return {
            # times are relative to **this uploaded audio**, not the full video — the client
            # adds its own window offset.
            "start": round(start / SAMPLE_RATE, 2),
            "end": round(end / SAMPLE_RATE, 2),
            "text": self._add_punct(text),
        }

    def transcribe(self, samples: np.ndarray) -> list[dict]:
        with self.lock:
            spans = self.speech_spans(samples)
            segments = []
            for start, end in spans:
                seg = self._decode(samples, start, min(end, len(samples)))
                if seg:
                    segments.append(seg)
            # fallback: VAD says all-silent, but the clip does contain sound (whispers or
            # breath in pure music)
            if not segments and len(samples) > SAMPLE_RATE * 0.3:
                seg = self._decode(samples, 0, len(samples))
                if seg:
                    segments.append(seg)
            return segments


# --------------------------------------------------------------------- upload parsing
def parse_multipart(content_type: str, body: bytes) -> tuple[dict[str, str], dict[str, tuple[str, bytes]]]:
    """Parse multipart/form-data with the stdlib — pulling in Flask/FastAPI for one endpoint isn't worth it."""
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode()
    msg = email.message_from_bytes(header + body, policy=email.policy.default)
    fields: dict[str, str] = {}
    files: dict[str, tuple[str, bytes]] = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        data = part.get_payload(decode=True) or b""
        filename = part.get_filename()
        if filename is not None:
            files[name] = (filename, data)
        else:
            fields[name] = data.decode("utf-8", "replace")
    return fields, files


def wav_to_float(raw: bytes) -> np.ndarray:
    """16-bit PCM WAV → float32 mono 16 kHz. The plugin always sends this format; other cases are tolerated where possible."""
    with wave.open(io.BytesIO(raw), "rb") as wf:
        channels, width, rate = wf.getnchannels(), wf.getsampwidth(), wf.getframerate()
        frames = wf.readframes(wf.getnframes())
    if width != 2:
        raise ValueError(f"expected 16-bit PCM, got {width * 8}-bit")
    data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE:
        # the client is supposed to resample to 16 kHz first; if we do end up here,
        # linear-resample — slightly blurry beats an error
        n = max(1, int(round(len(data) * SAMPLE_RATE / rate)))
        idx = np.linspace(0, len(data) - 1, n)
        data = np.interp(idx, np.arange(len(data)), data).astype(np.float32)
    return data


# --------------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    engine: Engine | None = None
    httpd: ThreadingHTTPServer | None = None
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):                      # would print to stdout by default; route through stderr
        log(fmt % args)

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):                                       # noqa: N802 — BaseHTTPRequestHandler's convention
        if self.path.startswith("/health"):
            self._json(200, {"status": "ok", "model": self.engine.model_name})
        elif self.path.startswith("/v1/models"):
            self._json(200, {"object": "list", "data": [
                {"id": self.engine.model_name, "object": "model", "owned_by": "local"},
            ]})
        else:
            self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def do_POST(self):                                      # noqa: N802
        if self.path.startswith("/shutdown"):
            self._json(200, {"status": "shutting down"})
            # shut down from another thread: calling shutdown() here would deadlock with the current request thread
            threading.Thread(target=self.httpd.shutdown, daemon=True).start()
            return

        if not self.path.startswith("/v1/audio/transcriptions"):
            self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_UPLOAD_MB * 1024 * 1024:
                self._json(413, {"error": {"message": f"upload over {MAX_UPLOAD_MB} MB", "type": "invalid_request_error"}})
                return
            body = self.rfile.read(length)
            fields, files = parse_multipart(self.headers.get("Content-Type", ""), body)
            if "file" not in files:
                self._json(400, {"error": {"message": "missing 'file' field", "type": "invalid_request_error"}})
                return
            samples = wav_to_float(files["file"][1])
            segments = self.engine.transcribe(samples)
        except (ValueError, wave.Error, EOFError) as exc:   # the client didn't send a 16-bit WAV
            self._json(400, {"error": {"message": str(exc), "type": "invalid_request_error"}})
            return
        except Exception as exc:                            # noqa: BLE001 — a failure must be a real failure
            log(f"transcription failed: {exc!r}")
            self._json(500, {"error": {"message": str(exc), "type": "server_error"}})
            return

        if fields.get("response_format") == "text":
            text = "".join(s["text"] for s in segments).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(text)))
            self.end_headers()
            self.wfile.write(text)
            return

        self._json(200, {
            "text": "".join(s["text"] for s in segments),
            "model": self.engine.model_name,
            "language": fields.get("language") or "zh",
            "duration": round(sum(s["end"] - s["start"] for s in segments), 2),
            "segments": segments,
        })


# --------------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser(description="Reference local ASR server for dsh-video-storyboard")
    ap.add_argument("--models", default=os.environ.get("SHERPA_MODELS"),
                    help="directory holding the models (auto-discovers known filenames)")
    ap.add_argument("--paraformer", help="override: paraformer onnx path")
    ap.add_argument("--tokens", help="override: tokens.txt path")
    ap.add_argument("--punct", help="override: punctuation onnx path ('' to disable)")
    ap.add_argument("--vad", help="override: silero_vad.onnx path ('' to disable)")
    ap.add_argument("--host", default=os.environ.get("ASR_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("ASR_PORT", "8000")))
    ap.add_argument("--threads", type=int, default=None, help="onnxruntime threads (default: cpu/2)")
    ap.add_argument("--model-name", default="paraformer-zh-2024-03-09",
                    help="name echoed back in the response / shown by /v1/models")
    ap.add_argument("--check", action="store_true", help="load the models, print a summary, exit")
    args = ap.parse_args()

    if not args.models and not args.paraformer:
        ap.error("need --models <dir>, or explicit --paraformer/--tokens")

    found: dict[str, Path | None] = {"paraformer": None, "tokens": None, "vad": None, "punct": None}
    if args.models:
        found = discover(Path(args.models).expanduser())
    for key, override in (("paraformer", args.paraformer), ("tokens", args.tokens),
                          ("punct", args.punct), ("vad", args.vad)):
        if override is None:
            continue
        found[key] = Path(override).expanduser() if override else None

    engine = Engine(found, args.model_name, args.threads)

    if args.check:
        log("--check: models loaded successfully")
        for key, val in found.items():
            log(f"  {key:10s} {val if val else '(disabled / not found)'}")
        return 0

    handler = type("BoundHandler", (Handler,), {"engine": engine})
    httpd = ThreadingHTTPServer((args.host, args.port), handler)
    handler.httpd = httpd

    def _stop(signum, _frame):                              # Ctrl+C / docker stop / taskkill
        log(f"signal {signum}, shutting down")
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _stop)
        except (ValueError, AttributeError):                # not installable on some platforms/thread contexts; harmless
            pass

    log(f"listening on http://{args.host}:{args.port}  (POST /shutdown to exit)")
    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()
        log("bye")
    return 0


if __name__ == "__main__":
    sys.exit(main())
