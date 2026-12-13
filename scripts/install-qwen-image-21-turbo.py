#!/usr/bin/env python3
"""Install Qwen Image 2.1 Turbo as a local artwork editor for stable-diffusion.cpp.

Downloads the Q8_0 Qwen-Image-2.1-Turbo transformer, the Qwen-Image 2.1 BF16 VAE,
and the Qwen3-VL 8B text encoder + F16 vision projector into
data/models/image/qwen-image-2.1-turbo, verifies each file, ensures the pinned
sd-server binary is built, and writes installed.json.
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
    "unsloth/Qwen-Image-2.1-Turbo-GGUF",
    "bd53e520a64472adaff780da0b2f2d7eb1605e30",
    "qwen-image-2.1-turbo-Q8_0.gguf",
    7640860480,
    "399d2ddc3636f36456e2f5bfa57187da4e38721bc046430317f42a9eab5b1712",
)
VAE = (
    "Comfy-Org/Qwen-Image-2.1",
    "aacf31a6d48e707f352ecba714cee0680da3479b",
    "vae/qwen_image_2.1_vae_bf16.safetensors",
    675509688,
    "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9",
)
TEXT_ENCODER = (
    "Qwen/Qwen3-VL-8B-Instruct-GGUF",
    "f982a07559d4a2f6c8744d840bf6fccab30eea96",
    "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
    5027784800,
    "67d1659bfe71b89d50b45a4ad1a9e5b997e5bb16ce5da66a6a6167abd569e9e2",
)
VISION = (
    "Qwen/Qwen3-VL-8B-Instruct-GGUF",
    "f982a07559d4a2f6c8744d840bf6fccab30eea96",
    "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
    1159029824,
    "ca524100ebf825c9a870db1c580d03879e0da0ab2541697e2458e64891cf9d38",
)


def dest_dir():
    return Path(os.environ.get("SCAN_IMAGE_MODELS_DIR") or (qwen.ROOT / "data/models/image")) / "qwen-image-2.1-turbo"


def main():
    parser = argparse.ArgumentParser(description="Install Qwen Image 2.1 Turbo for stable-diffusion.cpp")
    parser.add_argument("--sd-backend", choices=sorted(qwen.SD_BACKENDS), default="vulkan")
    parser.add_argument("--skip-sd-build", action="store_true")
    args = parser.parse_args()

    dest = dest_dir()
    dest.mkdir(parents=True, exist_ok=True)
    qwen.install_file(dest, *DIFFUSION)

    vae_name = Path(VAE[2]).name
    if qwen.verified(dest / vae_name, VAE[3], VAE[4]):
        print(f"Already verified {vae_name}", flush=True)
    else:
        qwen.install_file(dest, *VAE)
        shutil.move(str(dest / VAE[2]), str(dest / vae_name))
        shutil.rmtree(dest / "vae", ignore_errors=True)

    qwen.install_file(dest, *TEXT_ENCODER)
    qwen.install_file(dest, *VISION)

    if not args.skip_sd_build:
        qwen.build_sd_server(args.sd_backend)

    marker = {
        "model": "Qwen-Image-2.1-Turbo",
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
        "license": "Apache-2.0",
    }
    (dest / "installed.json").write_text(json.dumps(marker, indent=2) + "\n")
    print(f"Qwen Image 2.1 Turbo installed in {dest}", flush=True)


if __name__ == "__main__":
    main()
