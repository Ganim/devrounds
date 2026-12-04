"""DevRounds local Whisper: faster-whisper behind a loopback HTTP endpoint (P5-T61, speech provider local-whisper).

Run by scripts/whisper/serve.ts as the `whisper` service job type, from the venv under ~/.devrounds/whisper (never the
repo, never global). A port of cx-env's sidecar (src/voice/whisper_server.py) with three changes: a fixed port, so the
control plane's provider setting names it; the WAV arrives as the request body, since the control plane may run on
another machine than this server; and an idle server unloads the model instead of exiting, because a service run that
ends is started again by the control plane. Unloading returns the weights' RAM/VRAM; the process itself stays small.

`POST /transcribe?prompt=<words>&language=<xx>` with a 16 kHz mono 16-bit WAV body answers `{"text", "language",
"languageProbability", "device", "audioSeconds", "loadMs", "transcribeMs"}`. `GET /health` answers `{"loaded"}`.
A request from a browser (it sends Origin) is refused: only the control plane calls this. The audio never leaves the
machine and is never written to disk.
"""
import io
import json
import os
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

# The weights are a local folder; offline mode also guarantees nothing is fetched or sent.
os.environ["HF_HUB_OFFLINE"] = "1"

HOME = os.path.join(os.path.expanduser("~"), ".devrounds", "whisper")
PORT = int(os.environ.get("DEVROUNDS_WHISPER_PORT", "4988"))
IDLE_SECONDS = float(os.environ.get("DEVROUNDS_WHISPER_IDLE_SEC", "180"))
MODEL = os.environ.get("DEVROUNDS_WHISPER_MODEL", os.path.join(HOME, "models", "faster-whisper-large-v3"))
# Five minutes of the engine's WAV (control-plane/src/engines/speech/service.ts MAX_WAV_BYTES) plus slack.
MAX_BODY = 10 * 1024 * 1024
# pt wins unless the detector is clearly sure about another language: the speaker mixes English technical terms into
# Portuguese, which on its own pulls the detector towards "en" (cx-env's rule).
PREFERRED = "pt"
SURE = 0.85
PT_FLOOR = 0.3

lock = threading.Lock()
state = {"model": None, "device": None, "last": time.monotonic(), "busy": False}


def log(message: str) -> None:
    print(f"whisper: {message}", file=sys.stderr, flush=True)


def add_cuda_dlls() -> None:
    """ctranslate2 loads cublas/cudnn by name; the pip `nvidia-*-cu12` wheels keep them under site-packages/nvidia/*/bin."""
    for base in sys.path:
        root = os.path.join(base, "nvidia")
        if not os.path.isdir(root):
            continue
        for name in os.listdir(root):
            bin_dir = os.path.join(root, name, "bin")
            if os.path.isdir(bin_dir):
                os.add_dll_directory(bin_dir)
                os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")


def load_model():
    import numpy as np
    from faster_whisper import WhisperModel

    add_cuda_dlls()
    forced = os.environ.get("DEVROUNDS_WHISPER_DEVICE", "")
    attempts = [(forced, "float16" if forced == "cuda" else "int8")] if forced else [("cuda", "float16"), ("cpu", "int8")]
    last = None
    for device, compute in attempts:
        try:
            began = time.monotonic()
            model = WhisperModel(MODEL, device=device, compute_type=compute)
            read = time.monotonic()
            # Loading can succeed while the first kernel launch fails (unsupported GPU architecture): prove it.
            list(model.transcribe(np.zeros(16000, dtype="float32"), language="pt")[0])
            log(f"loaded on {device}/{compute}: weights {read - began:.1f} s, first pass {time.monotonic() - read:.1f} s")
            return model, f"{device}/{compute}"
        except Exception as err:  # any failure means "try the next device"
            last = err
            log(f"{device}/{compute} failed: {err}")
    raise RuntimeError(f"no usable device: {last}")


def pcm_of(body: bytes):
    """The WAV body as float32 samples; the engine always sends 16 kHz mono 16-bit PCM."""
    import numpy as np

    with wave.open(io.BytesIO(body), "rb") as wav:
        if wav.getframerate() != 16000 or wav.getnchannels() != 1 or wav.getsampwidth() != 2:
            raise ValueError("expected 16 kHz mono 16-bit PCM WAV")
        frames = wav.readframes(wav.getnframes())
    return np.frombuffer(frames, dtype="<i2").astype("float32") / 32768.0


def pick_language(model, audio) -> tuple[str, float]:
    language, probability, all_probs = model.detect_language(audio)
    if probability >= SURE:
        return language, probability
    pt = dict(all_probs).get(PREFERRED, 0.0)
    return (PREFERRED, pt) if pt >= PT_FLOOR or language not in ("en", PREFERRED) else (language, probability)


def transcribe(body: bytes, prompt: str, language: str) -> dict:
    started = time.monotonic()
    if state["model"] is None:
        state["model"], state["device"] = load_model()
    loaded = time.monotonic()
    audio = pcm_of(body)
    probability = 1.0
    if not language:
        language, probability = pick_language(state["model"], audio)
    segments, _info = state["model"].transcribe(
        audio,
        language=language,
        initial_prompt=prompt or None,
        beam_size=5,
        vad_filter=True,
        condition_on_previous_text=False,
    )
    text = " ".join(s.text.strip() for s in segments).strip()
    done = time.monotonic()
    return {
        "text": text,
        "language": language,
        "languageProbability": round(probability, 3),
        "device": state["device"],
        "audioSeconds": round(len(audio) / 16000, 2),
        "loadMs": round((loaded - started) * 1000),
        "transcribeMs": round((done - loaded) * 1000),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def _send(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.headers.get("origin"):
            return self._send(403, {"error": "browsers may not call the Whisper server"})
        if urlparse(self.path).path == "/health":
            return self._send(200, {"loaded": state["model"] is not None})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.headers.get("origin"):
            return self._send(403, {"error": "browsers may not call the Whisper server"})
        url = urlparse(self.path)
        if url.path != "/transcribe":
            return self._send(404, {"error": "not found"})
        length = int(self.headers.get("content-length", "0"))
        if length <= 44 or length > MAX_BODY:
            return self._send(400, {"error": f"the body must be a WAV of at most {MAX_BODY} bytes"})
        query = parse_qs(url.query)
        prompt = query.get("prompt", [""])[0][:500]
        language = query.get("language", [""])[0][:2]
        body = self.rfile.read(length)
        try:
            with lock:  # one GPU, one job at a time
                state["busy"] = True
                try:
                    result = transcribe(body, prompt, language)
                finally:
                    state["busy"] = False
                    state["last"] = time.monotonic()
            self._send(200, result)
        except ValueError as err:
            self._send(400, {"error": str(err)[:300]})
        except Exception as err:  # the provider shows this text as the call's failure
            log(f"transcribe failed: {err}")
            self._send(500, {"error": str(err)[:300]})


def idle_watch() -> None:
    while True:
        time.sleep(5)
        with lock:
            if state["model"] is not None and time.monotonic() - state["last"] > IDLE_SECONDS:
                state["model"] = None
                state["device"] = None
                import gc

                gc.collect()
                log("idle, model unloaded")


def main() -> None:
    if not os.path.isdir(MODEL):
        sys.exit(f"whisper: no model folder at {MODEL} (README, Voice input: local Whisper)")
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=idle_watch, daemon=True).start()
    log(f"listening on 127.0.0.1:{PORT}, model {MODEL}, unloads after {IDLE_SECONDS:.0f} s idle")
    server.serve_forever()


if __name__ == "__main__":
    main()
