#!/usr/bin/env python3
"""Local Korean PP-OCRv5 crop recognition; CPU PaddlePaddle needs no AMD GPU support."""
import argparse
import base64
import io
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from pathlib import Path


def build_recognizer(model_dir, threads=8):
    os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"
    os.environ.setdefault("PADDLE_PDX_CACHE_HOME", str(Path(model_dir).parent / "paddlex-cache"))
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HIP_VISIBLE_DEVICES"] = ""
    from paddleocr import PaddleOCR
    return PaddleOCR(
        text_detection_model_name="PP-OCRv5_server_det",
        text_detection_model_dir=str(Path(model_dir) / "detector"),
        text_recognition_model_name="korean_PP-OCRv5_mobile_rec",
        text_recognition_model_dir=str(Path(model_dir) / "recognizer"),
        use_doc_orientation_classify=False, use_doc_unwarping=False,
        use_textline_orientation=False, device="cpu", cpu_threads=threads,
    )


def reading_order(pieces):
    """Rows of (text, (x1, y1, x2, y2)) pieces joined top to bottom, left to right.

    Paddle sorts its boxes by top edge with a small tolerance, so a handwritten
    font whose syllables wobble above and below the baseline comes back with the
    words of one line shuffled between lines. A piece joins the row it overlaps
    vertically by at least half the smaller height; rows are read by their band
    centre, and pieces in a row by their left edge. Pieces in a row are joined
    with a space only when the gap between them looks like a word space.
    """
    rows = []
    for text, box in sorted(pieces, key=lambda piece: (piece[1][1] + piece[1][3]) / 2):
        x1, y1, x2, y2 = box
        height = max(1.0, y2 - y1)
        best, best_ratio = None, 0.0
        for row in rows:
            top = sum(b[1] for _, b in row) / len(row)
            bottom = sum(b[3] for _, b in row) / len(row)
            overlap = min(y2, bottom) - max(y1, top)
            ratio = overlap / max(1.0, min(height, bottom - top))
            if ratio >= 0.5 and ratio > best_ratio:
                best, best_ratio = row, ratio
        if best is None:
            rows.append([(text, box)])
        else:
            best.append((text, box))
    rows.sort(key=lambda row: sum(b[1] + b[3] for _, b in row) / (2 * len(row)))
    lines = []
    for row in rows:
        row.sort(key=lambda piece: piece[1][0])
        heights = sorted(max(1.0, b[3] - b[1]) for _, b in row)
        space = 0.25 * heights[len(heights) // 2]
        line = row[0][0]
        for (_, previous), (text, box) in zip(row, row[1:]):
            line += (" " if box[0] - previous[2] > space else "") + text
        lines.append(line)
    return "\n".join(lines)


def recognize(model, image):
    import numpy as np
    from worker import _upscaled
    texts, scores = [], []
    # Match the existing OCR worker's bounded upscale for small webtoon crops.
    # Paddle's ndarray reader expects BGR, unlike Pillow's RGB representation.
    pixels = np.ascontiguousarray(np.asarray(image.convert("RGB"))[:, :, ::-1])
    for result in model.predict(_upscaled(pixels, "auto")):
        # Paddle's OCRResult is mapping-like. Its arrays must not be coerced to bool.
        result_texts = list(result.get("rec_texts", []))
        result_scores = result.get("rec_scores", [])
        boxes = result.get("rec_boxes", None)
        boxes = [] if boxes is None else [tuple(float(v) for v in box[:4]) for box in boxes]
        lines, pieces = [], []
        for index, text in enumerate(result_texts):
            text = str(text).strip()
            if not text:
                continue
            lines.append(text)
            if index < len(result_scores):
                scores.append(float(result_scores[index]))
            if len(boxes) == len(result_texts):
                pieces.append((text, boxes[index]))
        if pieces and len(pieces) == len(lines):
            texts.append(reading_order(pieces))
        else:
            texts.extend(lines)
    return {"source": "\n".join(texts), "confidence": min(scores) if scores else None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--device", choices=["cpu"], default="cpu")
    args = parser.parse_args()
    from PIL import Image
    model = build_recognizer(args.model_dir, args.threads)

    infer_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, data):
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def authorized(self):
            if self.headers.get("Authorization") != f"Bearer {args.token}":
                self.reply(401, {"error": "Unauthorized"})
                return False
            return True

        def do_GET(self):
            if self.authorized():
                self.reply(200 if self.path == "/health" else 404,
                           {"model": "pp-ocrv5-korean", "device": "cpu"})

        def do_POST(self):
            if not self.authorized():
                return
            try:
                size = int(self.headers.get("Content-Length", 0))
                if self.path != "/ocr" or not 0 < size <= 32 * 1024**2:
                    self.reply(400, {"error": "Invalid OCR request"})
                    return
                request = json.loads(self.rfile.read(size))
                if request.get("language") not in (None, "korean"):
                    self.reply(400, {"error": "PP-OCRv5 Korean supports Korean chapters only"})
                    return
                image = Image.open(io.BytesIO(base64.b64decode(request["image"], validate=True)))
                if image.width * image.height > 20_000_000:
                    raise ValueError("Crop exceeds 20 megapixels")
                with infer_lock:
                    result = recognize(model, image)
                self.reply(200, result)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as exc:
                self.reply(500, {"error": str(exc)[:1000]})

    print("PP-OCRv5 Korean ready on CPU", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
