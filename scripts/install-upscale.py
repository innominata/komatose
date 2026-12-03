#!/usr/bin/env python3
"""Install the page upscaler weights, verifying their exact checksums.

Prepare › Upscale pages runs FBCNN (blind JPEG artifact removal) and then
Real-ESRGAN x4plus anime 6B. Both load through spandrel, which the workflow
environment already has for LaMa Manga.

    .venv-workflow/bin/python scripts/install-upscale.py

Weights go to data/models/upscale, or SCAN_UPSCALE_MODELS when it is set.
"""
import hashlib
import os
from pathlib import Path
import sys
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
FILES = {
    # https://github.com/jiaxi-jiang/FBCNN (Apache-2.0)
    'fbcnn_color.pth': ('https://github.com/jiaxi-jiang/FBCNN/releases/download/v1.0/fbcnn_color.pth',
                        '8b0e4ef23d59cf7ac934a342cb31a17619e4fa4a0b3374a9d78c5174312387e8'),
    # https://github.com/xinntao/Real-ESRGAN (BSD-3-Clause)
    'RealESRGAN_x4plus_anime_6B.pth': ('https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.2.4/RealESRGAN_x4plus_anime_6B.pth',
                                       'f872d837d3c90ed2e05227bed711af5671a6fd1c9f7d7e91c911a61f155e99da'),
}


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        while chunk := f.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def install(directory, name, url, expected):
    destination = directory / name
    if destination.is_file() and sha256(destination) == expected:
        print(f'{name} verified: {destination}')
        return
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=directory, suffix='.download', delete=False) as out:
            temporary = Path(out.name)
            digest = hashlib.sha256()
            with urllib.request.urlopen(url, timeout=120) as response:
                while chunk := response.read(1024 * 1024):
                    digest.update(chunk)
                    out.write(chunk)
        if digest.hexdigest() != expected:
            raise RuntimeError(f'{name} download checksum mismatch; the existing file was not changed')
        os.replace(temporary, destination)
        print(f'{name} installed: {destination}')
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    directory = Path(os.environ.get('SCAN_UPSCALE_MODELS') or ROOT / 'data/models/upscale')
    directory.mkdir(parents=True, exist_ok=True)
    for name, (url, expected) in FILES.items():
        install(directory, name, url, expected)
    sys.path.insert(0, str(ROOT / 'ocr'))
    import numpy as np
    import upscale
    out = upscale.upscale(np.full((40, 48, 3), 200, np.uint8), 2, 'cpu')
    assert out.shape == (80, 96, 3)
    print('Upscaler ready')
