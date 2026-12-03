"""Page upscaling for low-quality sources: FBCNN then Real-ESRGAN x4plus anime 6B.

FBCNN removes the JPEG blocking and ringing around line art first; the anime
upscaler then draws the page at four times the size. On a canvas-captured
webtoon this left LaMa Manga almost nothing to smear into its fills. Scales 1
and 2 are the x4 answer reduced the way Chromium shows a large image small: a
mipmap chain of 2x2 box averages. Even at the page's own size it is far sharper
than the source, because the upscaler redraws the blur.

Weights come from scripts/install-upscale.py.
"""
import os
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
FBCNN = 'fbcnn_color.pth'
ANIME = 'RealESRGAN_x4plus_anime_6B.pth'
_models = {}


def models_dir():
    return Path(os.environ.get('SCAN_UPSCALE_MODELS') or ROOT / 'data/models/upscale')


def available():
    return all((models_dir() / name).is_file() for name in (FBCNN, ANIME))


def _model(name, device):
    key = (name, str(device))
    if key not in _models:
        path = models_dir() / name
        if not path.is_file():
            raise ValueError('The page upscaler is not installed. Run '
                             '.venv-workflow/bin/python scripts/install-upscale.py')
        from spandrel import ModelLoader
        _models[key] = ModelLoader().load_from_file(str(path)).to(device).eval()
    return _models[key]


def _tiled(model, img, scale, device, tile, pad=16):
    """Run in overlapping tiles so a long strip fits in memory; seams fall in the overlap."""
    import torch
    h, w = img.shape[:2]
    out = np.empty((h * scale, w * scale, 3), np.uint8)
    x = torch.from_numpy(np.ascontiguousarray(img[:, :, ::-1].transpose(2, 0, 1))).float().div_(255)[None]
    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1, x1 = min(h, y0 + tile), min(w, x0 + tile)
            a, b, c, d = max(0, y0 - pad), max(0, x0 - pad), min(h, y1 + pad), min(w, x1 + pad)
            with torch.inference_mode():
                r = model(x[:, :, a:c, b:d].to(device))[0].float().clamp_(0, 1).mul_(255).round_()
            r = r.byte().cpu().numpy().transpose(1, 2, 0)
            out[y0 * scale:y1 * scale, x0 * scale:x1 * scale] = r[
                (y0 - a) * scale:(y1 - a) * scale, (x0 - b) * scale:(x1 - b) * scale, ::-1]
    return out


def upscale(img, scale=4, device='cpu'):
    """BGR uint8 page -> BGR uint8 page at `scale` (1, 2 or 4) times the size."""
    if scale not in (1, 2, 4):
        raise ValueError('Upscale by 1, 2 or 4')
    clean = _tiled(_model(FBCNN, device), img, 1, device, 512)
    big = _tiled(_model(ANIME, device), clean, 4, device, 256)
    for _ in range({4: 0, 2: 1, 1: 2}[scale]):
        big = halve(big)
    return big


def halve(img):
    """One mipmap level: each pixel the rounded mean of a 2x2 block (Skia's box downsampler)."""
    return cv2.resize(img, (img.shape[1] // 2, img.shape[0] // 2), interpolation=cv2.INTER_AREA)
