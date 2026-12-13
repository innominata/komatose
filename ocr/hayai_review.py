#!/usr/bin/env python3
"""Loopback-only Hayai OCR v2 inference for the review worker."""
import argparse
import re
import base64
import io
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from pathlib import Path


def _to_device(value, device, dtype):
    if hasattr(value, "is_floating_point"):
        return value.to(device, dtype) if value.is_floating_point() else value.to(device)
    if hasattr(value, "to"):
        # BatchFeature casts only its floating-point tensors.
        return value.to(device, dtype)
    if isinstance(value, dict):
        return {key: _to_device(item, device, dtype) for key, item in value.items()}
    return value


def model_id(value):
    if value in ("hayai-ocr-v2", "hayai-ocr-v2.5-nova") or re.fullmatch(r"reader-[a-z0-9][a-z0-9-]{0,62}", value):
        return value
    raise argparse.ArgumentTypeError(f"unknown Hayai model id {value!r}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    # Served as the model's identity on /health. Font readers (reader-*) are Nova checkpoints
    # fine-tuned on one series' lettering, so the architecture is its own flag.
    parser.add_argument("--model-id", default="hayai-ocr-v2", type=model_id)
    parser.add_argument("--arch", choices=["v2", "nova"], default=None)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--device", default="cpu")
    args = parser.parse_args()
    nova = (args.arch or ("nova" if args.model_id.endswith("nova") else "v2")) == "nova"
    model_dir = Path(args.model_dir)
    os.environ["HF_HOME"] = str(model_dir.parent / "hf-cache")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    if args.device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
        os.environ["HIP_VISIBLE_DEVICES"] = ""
    else:
        from rocm_idle import arm_rocm_blocking_sync
        arm_rocm_blocking_sync()
    import torch
    from PIL import Image
    from transformers import AutoModel, AutoProcessor, PreTrainedTokenizerFast

    device = args.device
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    # fp16 halves VRAM and matched fp32 output on every Black Jack crop; CPU fp16 is slow.
    dtype = torch.float32 if device == "cpu" else torch.float16
    if nova:
        model, loading = AutoModel.from_pretrained(model_dir, trust_remote_code=True,
                                                   local_files_only=True, output_loading_info=True, dtype=dtype)
        missing = [key for key in loading.get("missing_keys", []) if key.startswith("vision_encoder.")]
        if missing:
            raise RuntimeError("Nova vision weights did not load; check Transformers/checkpoint compatibility: " + ", ".join(missing[:5]))
        model = model.to(device).eval()
    else:
        model = AutoModel.from_pretrained(model_dir, trust_remote_code=True,
                                          local_files_only=True, dtype=dtype).to(device).eval()
    tokenizer = PreTrainedTokenizerFast.from_pretrained(model_dir, local_files_only=True)
    processor = AutoProcessor.from_pretrained("google/siglip2-base-patch16-naflex",
                                              local_files_only=True)
    # A trained font reader is served the way it was scored (komatose-reader.json "decode").
    decode, script_mask = None, None
    marker = model_dir / "komatose-reader.json"
    if nova and marker.is_file():
        decode = json.loads(marker.read_text(encoding="utf-8")).get("decode")
    if decode:
        import hayai_decode
        if decode.get("mask"):
            script_mask = hayai_decode.ScriptMask(tokenizer, latin=decode.get("latin", True)).to(device)
        fonts = [model_dir / "fonts" / name for name in decode.get("fonts", []) if (model_dir / "fonts" / name).is_file()]
        font_check = hayai_decode.FontCheck(model, processor, tokenizer, fonts, device) if fonts else None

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
                           {"model": args.model_id, "device": device})

        def do_POST(self):
            if not self.authorized():
                return
            try:
                size = int(self.headers.get("Content-Length", 0))
                if self.path != "/ocr" or not 0 < size <= 32 * 1024**2:
                    self.reply(400, {"error": "Invalid OCR request"})
                    return
                req = json.loads(self.rfile.read(size))
                image = Image.open(io.BytesIO(base64.b64decode(req["image"], validate=True)))
                if image.width * image.height > 20_000_000:
                    raise ValueError("Crop exceeds 20 megapixels")
                image = image.convert("RGB")
                with infer_lock:
                    if decode:
                        with torch.inference_mode():
                            source = hayai_decode.read_images(model, processor, tokenizer, [image], device, mask=script_mask,
                                                              lines=bool(decode.get("lines")), max_new_tokens=512,
                                                              check=font_check,
                                                              edge_retry=bool(decode.get("edgeRetry")))[0]
                            reply = {"source": source}
                            if decode.get("minConfidence") is not None:
                                # Below the reader's calibrated threshold the reading goes to review
                                # unless another reader agrees with it.
                                reply["confidence"] = hayai_decode.confidence(model, processor, tokenizer, image, source, device)
                                reply["sure"] = reply["confidence"] >= float(decode["minConfidence"])
                        self.reply(200, reply)
                        return
                    inputs = _to_device(processor(images=[image], max_num_patches=512, return_tensors="pt"), device, dtype)
                    with torch.inference_mode():
                        output = model.generate(**inputs, tokenizer=tokenizer,
                                                max_new_tokens=512, num_beams=1,
                                                **({"repetition_penalty": 1.0} if nova else {}))
                self.reply(200, {"source": output[0].strip()})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as exc:
                self.reply(500, {"error": str(exc)[:1000]})

    print(f"{args.model_id} ready on {device}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
