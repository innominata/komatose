#!/usr/bin/env python3
"""Install a pinned local chat model GGUF (and vision projector) for llama-server.

qwen3.8-27b: ISTA Qwen3.8 27B IQ3_S MTP, the default chat model.
qwen4-35b-a3b: Qwen 4 35B-A3B (MoE, 3B active) at unsloth's UD-IQ4_XS, the smallest Q4.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import urllib.request

from model_download_deps import hf_urlopen

ROOT = Path(__file__).resolve().parents[1]
MODELS = {
    'qwen3.8-27b': {
        'repo': 'ISTA-DASLab/Qwen3.8-27B-GSQ-RCO-GGUF',
        'revision': 'd562806dbafae37109975e970aae91b43e73b440',
        'env': 'SCAN_LLM_MODELS_DIR',
        'dest': 'models/ISTA-DASLab/Qwen3.8-27B-GSQ-RCO-GGUF',
        'files': [
            {
                'filename': 'Qwen3.8-27B-GSQ-RCO-IQ3_S-mtp.gguf',
                'bytes': 12120016960,
                'sha256': '58fd826723939933dc86f45b7fe04545cbc2de1c70f6fe2cdd3858c87a98c12f',
            },
            {
                'filename': 'mmproj-Qwen3.8-27B-BF16.gguf',
                'bytes': 931146528,
                'sha256': '13cb7bebccbd04afc8f4090cb949ecf8937cdf7377c5799b1a0c594e7c0d3e16',
            },
        ],
    },
    # Two shards: llama-server is given the first and loads the second itself.
    'qwen4-35b-a3b': {
        'repo': 'unsloth/Qwen4-35B-A3B-GGUF',
        'revision': 'a1d33fca9a3f7cab8a959f600ff3afb9a02d3aa3',
        'env': 'SCAN_QWEN4_MODELS_DIR',
        'dest': 'models/unsloth/Qwen4-35B-A3B-GGUF',
        'files': [
            {
                'filename': 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
                'bytes': 20516282464,
                'sha256': '513d029c8c267ee07c9d6742dd9958629bb73d4046604524ce3a6734b813120c',
            },
            {
                'filename': 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf',
                'bytes': 11520258240,
                'sha256': '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
            },
            {
                'filename': 'mmproj-F16.gguf',
                'bytes': 899283200,
                'sha256': '3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6',
            },
        ],
    },
}
MODEL = MODELS['qwen3.8-27b']


def default_dest(model=None):
    model = model or MODEL
    return Path(os.environ.get(model['env']) or Path.home() / model['dest'])


def verified(path, spec):
    if not path.is_file() or path.stat().st_size != spec['bytes']:
        return False
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest() == spec['sha256']


def download_url(url, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_suffix(path.suffix + '.download')
    print(f'Downloading {url} ({path.name})', flush=True)
    try:
        with hf_urlopen(url, timeout=120) as response, partial.open('wb') as output:
            shutil.copyfileobj(response, output, 1024 * 1024)
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)


def download_hub(dest, spec):
    from huggingface_hub import hf_hub_download
    print(f'Downloading {MODEL["repo"]}/{spec["filename"]}@{MODEL["revision"]}', flush=True)
    hf_hub_download(
        repo_id=MODEL['repo'],
        filename=spec['filename'],
        revision=MODEL['revision'],
        local_dir=str(dest),
    )


def install_file(dest, spec):
    path = dest / spec['filename']
    if verified(path, spec):
        print(f'Already verified {path}', flush=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    needed = spec['bytes'] + 128 * 1024**2
    if shutil.disk_usage(path.parent).free < needed:
        raise RuntimeError(f'Insufficient disk space for {path.name}')
    try:
        download_hub(dest, spec)
    except ImportError:
        url = f'https://huggingface.co/{MODEL["repo"]}/resolve/{MODEL["revision"]}/{spec["filename"]}'
        download_url(url, path)
    if not verified(path, spec):
        raise RuntimeError(f'Size or SHA256 verification failed for {path.name}')
    print(f'Verified {path}', flush=True)


def main():
    global MODEL
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', choices=sorted(MODELS), default='qwen3.8-27b')
    parser.add_argument('--dest', type=Path)
    parser.add_argument('--verify-only', action='store_true')
    args = parser.parse_args()
    MODEL = MODELS[args.model]
    FILES = MODEL['files']
    dest = (args.dest or default_dest()).expanduser().resolve()
    if args.verify_only:
        missing = [spec['filename'] for spec in FILES if not verified(dest / spec['filename'], spec)]
        if missing:
            raise SystemExit('Not installed or checksum mismatch: ' + ', '.join(missing))
        print(f'Verified {dest}', flush=True)
        return
    for spec in FILES:
        install_file(dest, spec)
    marker = dest / 'installed.json'
    marker.write_text(json.dumps({
        'repository': MODEL['repo'],
        'revision': MODEL['revision'],
        'files': FILES,
    }, indent=2) + '\n')


if __name__ == '__main__':
    main()
