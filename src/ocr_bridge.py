"""OCR bridge: called from the Node side; handles "find the subtitle band + recognition only".

Why a separate Python script: the OCR ecosystem (rapidocr / PaddleOCR) lives on the Python side,
while this plugin is Node. One subprocess exchanging JSON beats rebuilding a Chinese OCR stack in Node.

Two modes:
  detect  whole-image detection over 2–3 frames to find the "subtitle band" (the y range of wide, centered text lines with decent confidence)
  read    with the band known, recognition only (no detection) — measured: 3108 ms/frame → 261 ms/frame

Output is always JSON; failures also return {"ok": false, "error": ...} instead of throwing a traceback at Node.

## Two packages, two APIs (the easiest foot-gun here)

  rapidocr              3.x   Python >=3.8    engine(img, use_det=False) → RapidOCROutput / TextRecOutput
  rapidocr_onnxruntime  1.x   Python <3.13    engine(img) → (list, elapse)

1.x **cannot be installed at all** on Python 3.13 (requires_python is pinned to <3.13), so new machines can only use 3.x,
and 3.x's constructor takes only `config_path` / `params`; `RapidOCR(use_det=False)` raises a TypeError outright.
The two return shapes differ too; `_rows()` below flattens them into one form.
"""

import json
import os
import sys
import tempfile

# Same as watch_smtc.py: Windows defaults to cp936 and garbles Chinese output
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:                       # noqa: BLE001
    pass


def _fail(msg):
    print(json.dumps({"ok": False, "error": str(msg)}, ensure_ascii=False))
    sys.exit(0)


def _load():
    """Return (RapidOCR, package name). New package first — it's the only one still supporting Python 3.13."""
    try:
        from rapidocr import RapidOCR
        return RapidOCR, "rapidocr"
    except Exception:                   # noqa: BLE001
        pass
    try:
        from rapidocr_onnxruntime import RapidOCR
        return RapidOCR, "rapidocr-onnxruntime"
    except Exception as e:              # noqa: BLE001
        _fail(f"no OCR engine installed (need `pip install rapidocr onnxruntime`): {e}")


def _box(b):
    """Normalize to [[x,y]*4]; numpy arrays are lowered to list first. None when unavailable."""
    if b is None:
        return None
    if hasattr(b, "tolist"):
        b = b.tolist()
    try:
        return [[float(p[0]), float(p[1])] for p in b]
    except Exception:                   # noqa: BLE001
        return None


def _rows(res):
    """Flatten the per-version return shapes into [(box|None, text, conf), ...].

    3.8+: RapidOCROutput / TextRecOutput with fields .txts / .scores / .boxes
    1.x : engine() returns (result, elapse), where result is [[box, text, conf], ...]
    """
    if isinstance(res, tuple):          # 1.x's (result, elapse)
        res = res[0] if len(res) == 2 else res

    txts = getattr(res, "txts", None)
    if txts is None:
        out = []
        for item in res or []:
            if isinstance(item, (list, tuple)) and len(item) >= 3:
                out.append((_box(item[0]), str(item[1]), float(item[2])))
        return out

    scores = getattr(res, "scores", None)
    boxes = getattr(res, "boxes", None)
    out = []
    for i, t in enumerate(txts):
        conf = float(scores[i]) if scores is not None and i < len(scores) else 0.0
        box = _box(boxes[i]) if boxes is not None and i < len(boxes) else None
        out.append((box, str(t), conf))
    return out


def _make(RapidOCR, engine_name, read_only=False):
    """read_only merely skips one detection pass; 3.x takes per-call args, 1.x only constructor args."""
    if read_only and engine_name == "rapidocr-onnxruntime":
        try:
            return RapidOCR(use_det=False, use_cls=False, use_rec=True)
        except Exception:               # noqa: BLE001
            return RapidOCR()
    return RapidOCR()


def _run(ocr, engine_name, path, read_only=False):
    if read_only and engine_name == "rapidocr":
        return ocr(path, use_det=False, use_cls=False)
    return ocr(path)


def detect(paths):
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name)
    from PIL import Image

    # Subtitle candidates come in two tiers: **the lower half of the frame** first; fall back to the whole frame only when it holds none.
    #
    # Measured basis for the thresholds (1280×720, two kinds of frames from one film):
    #
    #   bilingual-subtitle frame  Chinese w=26.4% h=7.6% cy=91% conf=1.00
    #                             English w=30.4% h=6.2% cy=97% conf=0.99
    #   big on-screen text frame  w=18–28% h=31–83% cy=40–84% conf=0.6–1.0
    #
    # Hence two conclusions:
    #   · **The width threshold cannot be 35%** (that was sized for "platform promo banners"); real subtitles measure only 26–30%,
    #     so the old rule cut both lines on such a frame and the band fell straight back to fallback — the [0,1] the #39 reporter saw came from here too.
    #   · **What actually separates subtitles from on-screen elements is height**: a subtitle is one flat strip (6–8%),
    #     while big on-screen/poster text runs 31–83%. A 15% cap is far more reliable than one on width.
    lower, every = [], []
    width = height = None
    for p in paths:
        im = Image.open(p)
        width, height = im.size
        for box, txt, conf in _rows(_run(ocr, engine_name, p)):
            if not box:
                continue
            xs = [pt[0] for pt in box]
            ys = [pt[1] for pt in box]
            w = max(xs) - min(xs)
            h = max(ys) - min(ys)
            # What a subtitle looks like: wide enough, flat, confidence not too low
            if w / width < 0.18 or conf < 0.55:
                continue
            if h / height > 0.15:
                continue
            b = {"y0": min(ys), "y1": max(ys), "w": w, "text": txt, "conf": round(conf, 3)}
            every.append(b)
            if (b["y0"] + b["y1"]) / 2 / height >= 0.5:
                lower.append(b)

    boxes = lower or every

    if boxes:
        y0 = min(b["y0"] for b in boxes)
        y1 = max(b["y1"] for b in boxes)
        pad = (y1 - y0) * 0.6 + 8
        band = [max(0.0, (y0 - pad) / height), min(1.0, (y1 + pad) / height)]
    else:
        # Finding none is not a failure: fall back to the lower-middle band and let the caller decide whether to trust it
        band = [0.42, 0.68]

    print(json.dumps({
        "ok": True,
        "engine": engine_name,
        "size": [width, height],
        "band": [round(band[0], 4), round(band[1], 4)],
        "boxes": boxes[:12],
        "dropped": max(0, len(every) - len(lower)) if lower else 0,
        "detected": bool(boxes),
    }, ensure_ascii=False))


def read(paths):
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name, read_only=True)

    out = []
    for p in paths:
        try:
            rows = _rows(_run(ocr, engine_name, p, read_only=True))
            texts = [t for _, t, _ in rows if t]
            confs = [c for _, t, c in rows if t]
            out.append({
                "text": " ".join(texts).strip(),
                "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
            })
        except Exception as e:          # noqa: BLE001
            out.append({"text": "", "conf": 0.0, "error": str(e)[:120]})
    print(json.dumps({"ok": True, "engine": engine_name, "items": out}, ensure_ascii=False))


def frames(paths):
    """**Full-frame OCR (det+cls+rec)**: per image, return all text in that frame joined into one string.

    vs `read`: `read` runs with `use_det=False`, treating the whole image as a single line,
    which only works on an **already-cropped subtitle band** — fed a full frame it returns an empty string forever (learned the hard way:
    30 game/lecture screenshots came back all empty, and at first we thought the video had no text).

    vs `detect`: `detect` returns only the boxes that "look like subtitles", and they are **mixed across images**,
    impossible to attribute to one frame. Here each image gets its own entry, for offline stats on "which second has readable content".
    """
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name)
    out = []
    for p in paths:
        try:
            rows = _rows(_run(ocr, engine_name, p))
            texts = [t for _, t, _ in rows if t]
            confs = [c for _, t, c in rows if t]
            out.append({
                "text": " ".join(texts).strip(),
                "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
                "n": len(texts),
            })
        except Exception as e:          # noqa: BLE001
            out.append({"text": "", "conf": 0.0, "n": 0, "error": str(e)[:120]})
    print(json.dumps({"ok": True, "engine": engine_name, "items": out}, ensure_ascii=False))


def subs(probe_n, paths):
    """One process does detect + read.

    Why merge: every Python start reloads the three onnx models (≈1.5 s),
    and this chain was already two calls (3 probe frames fix the band, then N lines get recognized).
    Merging saves one load; the whole OCR path drops from ~5.0 s to ~3.4 s.

    All inputs are **full frames**: the first `probe_n` only fix the subtitle band, the rest are cropped to it
    **right here** (the Node side needn't spawn N more ffmpeg crops, nor pass the band back).
    """
    RapidOCR, engine_name = _load()
    probes = paths[:probe_n]
    targets = paths[probe_n:]
    ocr = _make(RapidOCR, engine_name)
    from PIL import Image

    lower, every = [], []
    width = height = None
    for p in probes:
        im = Image.open(p)
        width, height = im.size
        for box, txt, conf in _rows(_run(ocr, engine_name, p)):
            if not box:
                continue
            xs = [pt[0] for pt in box]
            ys = [pt[1] for pt in box]
            w = max(xs) - min(xs)
            h = max(ys) - min(ys)
            if w / width < 0.18 or conf < 0.55:
                continue
            if h / height > 0.15:
                continue
            b = {"y0": min(ys), "y1": max(ys), "w": w, "text": txt, "conf": round(conf, 3)}
            every.append(b)
            if (b["y0"] + b["y1"]) / 2 / height >= 0.5:
                lower.append(b)
    boxes = lower or every
    if boxes:
        y0 = min(b["y0"] for b in boxes)
        y1 = max(b["y1"] for b in boxes)
        pad = (y1 - y0) * 0.6 + 8
        band = [max(0.0, (y0 - pad) / height), min(1.0, (y1 + pad) / height)]
    else:
        band = [0.42, 0.68]
    detected = bool(boxes)

    items = []
    if targets and detected:
        ocr_read = _make(RapidOCR, engine_name, read_only=True)
        for idx, p in enumerate(targets):
            try:
                im = Image.open(p).convert("RGB")
                w, h = im.size
                strip = im.crop((0, int(h * band[0]), w, int(h * band[1])))
                # Width 1280: rapidocr's recognition model is most stable at this scale; upscale narrower sources,
                # downscale wider ones — same strip, just a different scale.
                if strip.width != 1280:
                    ratio = 1280 / strip.width
                    strip = strip.resize((1280, max(8, int(strip.height * ratio))),
                                        Image.LANCZOS)
                # **Land it in a temp file before recognizing**; don't pass an ndarray: rapidocr reads ndarrays as BGR
                # (the cv2 convention) while PIL hands over RGB — swapping channels eats the glyph edges, measured: it read "句" as "旬",
                # and that wrong character then entered the dialogue as an "OCR correction".
                tmp = os.path.join(tempfile.gettempdir(), f"dsh-ocr-{os.getpid()}-{idx}.jpg")
                strip.save(tmp, quality=95)
                rows = _rows(_run(ocr_read, engine_name, tmp, read_only=True))
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                texts = [t for _, t, _ in rows if t]
                confs = [c for _, t, c in rows if t]
                items.append({
                    "text": " ".join(texts).strip(),
                    "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
                })
            except Exception as e:      # noqa: BLE001
                items.append({"text": "", "conf": 0.0, "error": str(e)[:120]})
    elif targets:
        items = [{"text": "", "conf": 0.0, "skipped": "no-band"} for _ in targets]

    print(json.dumps({
        "ok": True, "engine": engine_name, "size": [width, height],
        "band": [round(band[0], 4), round(band[1], 4)],
        "detected": detected, "boxes": boxes[:12], "items": items,
    }, ensure_ascii=False))


if __name__ == "__main__":
    if len(sys.argv) < 3:
        _fail("usage: ocr_bridge.py detect|read|subs <image> [<image> ...]")
    mode, imgs = sys.argv[1], sys.argv[2:]
    if mode == "detect":
        detect(imgs)
    elif mode == "read":
        read(imgs)
    elif mode == "frames":
        frames(imgs)
    elif mode == "subs":
        # subs <probeCount> <img...>
        if not imgs or not imgs[0].isdigit():
            _fail("usage: ocr_bridge.py subs <probeCount> <image> [<image> ...]")
        subs(int(imgs[0]), imgs[1:])
    else:
        _fail(f"unknown mode: {mode}")
