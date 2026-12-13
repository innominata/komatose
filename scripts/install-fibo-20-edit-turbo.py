#!/usr/bin/env python3
"""Install Bria Fibo 2.0 Edit Turbo as a local artwork editor for stable-diffusion.cpp.

Downloads the Q8_0 Fibo-2.0-edit-turbo transformer, the FLUX.2 VAE, and the
Qwen3-VL 4B text encoder + F16 vision projector into
data/models/image/fibo-2.0-edit-turbo, verifies each file, ensures the pinned
sd-server binary is built, and writes installed.json.

Weights are under Bria AI's CC BY-NC 4.0 license (non-commercial use).
"""
import argparse
import importlib.util
import json
import os
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("qwen_installer", HERE / "install-image-edit-model.py")
qwen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qwen)

DIFFUSION = (
    "Abiray/Fibo-2.0-edit-turbo-GGUF",
    "623b8e5ae4bac9627c216c713c56b38cd0144974",
    "fibo2_edit_turbo-Q8_0.gguf",
    8752349664,
    "21d12d73d45c20988b7c775faf077994a7399cf1bf927e099893b6dee8ff0544",
)
VAE = (
    "Comfy-Org/Fibo-2.0",
    "4742d4bec410034142c8e65559e5f00c6f29eccb",
    "vae/flux2-vae.safetensors",
    336211292,
    "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3",
)
TEXT_ENCODER = (
    "Qwen/Qwen3-VL-4B-Instruct-GGUF",
    "1cd86afb9a95c410a6038ab3b40d8b578c892266",
    "Qwen3VL-4B-Instruct-Q8_0.gguf",
    4280406144,
    "054721f478bc5fa6beffb7f38eae575d45298f88cbb8d2f83ef675a727863eb1",
)
VISION = (
    "Qwen/Qwen3-VL-4B-Instruct-GGUF",
    "1cd86afb9a95c410a6038ab3b40d8b578c892266",
    "mmproj-Qwen3VL-4B-Instruct-F16.gguf",
    836180256,
    "256f3a43bd4205ffef48d6b92715e1e70b5b0e9aef06522584967513a9985331",
)


def models_root():
    return Path(os.environ.get("SCAN_IMAGE_MODELS_DIR") or (qwen.ROOT / "data/models/image"))


def dest_dir():
    return models_root() / "fibo-2.0-edit-turbo"


def reuse_or_install(dest: Path, filename: str, spec_tuple, sibling_dir: Path):
    target = dest / filename
    if qwen.verified(target, spec_tuple[3], spec_tuple[4]):
        print(f"Already verified {filename}", flush=True)
        return
    sibling = sibling_dir / filename
    if qwen.verified(sibling, spec_tuple[3], spec_tuple[4]):
        print(f"Reusing verified {filename} from {sibling_dir.name}", flush=True)
        try:
            os.link(sibling, target)
        except OSError:
            shutil.copy2(sibling, target)
        return
    qwen.install_file(dest, *spec_tuple)
    if Path(spec_tuple[2]).name != spec_tuple[2]:
        shutil.move(str(dest / spec_tuple[2]), str(target))
        top = Path(spec_tuple[2]).parts[0]
        shutil.rmtree(dest / top, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description="Install Bria Fibo 2.0 Edit Turbo for stable-diffusion.cpp")
    parser.add_argument("--sd-backend", choices=sorted(qwen.SD_BACKENDS), default="vulkan")
    parser.add_argument("--skip-sd-build", action="store_true")
    args = parser.parse_args()

    dest = dest_dir()
    dest.mkdir(parents=True, exist_ok=True)
    flux3 = models_root() / "flux-3-image-klein"

    qwen.install_file(dest, *DIFFUSION)
    vae_name = Path(VAE[2]).name
    reuse_or_install(dest, vae_name, VAE, flux3)
    reuse_or_install(dest, TEXT_ENCODER[2], TEXT_ENCODER, flux3)
    qwen.install_file(dest, *VISION)

    if not args.skip_sd_build:
        qwen.build_sd_server(args.sd_backend)

    marker = {
        "model": "Fibo-2.0-Edit-Turbo",
        "quant": "q8_0",
        "diffusion": {"repo": DIFFUSION[0], "revision": DIFFUSION[1], "file": DIFFUSION[2], "bytes": DIFFUSION[3], "sha256": DIFFUSION[4]},
        "vae": {"repo": VAE[0], "revision": VAE[1], "file": vae_name, "bytes": VAE[3], "sha256": VAE[4]},
        "textEncoder": {
            "repo": TEXT_ENCODER[0],
            "revision": TEXT_ENCODER[1],
            "file": TEXT_ENCODER[2],
            "bytes": TEXT_ENCODER[3],
            "sha256": TEXT_ENCODER[4],
            "vision": VISION[2],
            "visionBytes": VISION[3],
            "visionSha256": VISION[4],
        },
        "license": "CC BY-NC 4.0 (weights); Apache-2.0 (VAE, encoder)",
    }
    (dest / "installed.json").write_text(json.dumps(marker, indent=2) + "\n")
    print(f"Fibo 2.0 Edit Turbo installed in {dest}", flush=True)


if __name__ == "__main__":
    main()
