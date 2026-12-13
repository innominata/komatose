#!/usr/bin/env python3
"""Fine-tune Hayai OCR v2.5 Nova on a series' own lettering and score it.

The model reads a whole region crop and writes its text, exactly as the review
worker serves it (ocr/hayai_review.py): the SigLIP2 NaFlex processor with 512
patches, then greedy decoding (ocr/hayai_decode.py: an optional script mask, and
dialogue bubbles read a line at a time). Training is teacher-forced cross-entropy
on [bos] + text -> text + [eos]; with lineCrops, real dialogue bubbles also train
as single text lines.

Protocol: one JSON request on stdin; JSON lines on stdout ({"protocol": 1,
"requestId", "type": "progress" | "result"}); diagnostics on stderr.

Request:
  base        Nova checkpoint folder (data/models/review/hayai-ocr-v2.5-nova)
  out         folder for the trained reader (data/models/review/<reader id>)
  train       [{labels, root, repeat}]  JSON-lines files of {"image", "text", ...}
  val, test   {labels, root}            real held-out crops; test is scored for base and tuned
  marker      extra fields for komatose-reader.json
  decode      {mask, latin, lines, edgeRetry, fonts}: how the reader is served; scoring uses the
              same. The run adds minConfidence, calibrated on the validation chapters.
              fonts are file names in fontDir, copied into the reader for its font check
  fontDir     folder holding the lettering fonts
  lineCrops   also train on the text lines of real dialogue bubbles
  epochs, batch, lrEncoder, lrDecoder, evalEvery, patience, maxSteps, device, seed, probe, screen
"""
import json
import math
import os
import random
import re
import shutil
import sys
import time
import unicodedata
from pathlib import Path

COPY_FILES = ("config.json", "configuration_hayai.py", "modeling_hayai.py", "tokenizer.json", "tokenizer_config.json")


def emit(request_id, **event):
    print(json.dumps({"protocol": 1, "requestId": request_id, **event}, ensure_ascii=False), flush=True)


def key(text):
    """What two readings must share: Hangul, digits and Latin letters, without spacing or punctuation."""
    return re.sub(r"[^가-힣0-9A-Za-z]", "", unicodedata.normalize("NFKC", text or ""))


def edit_distance(a, b):
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        current = [i]
        for j, cb in enumerate(b, 1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ca != cb)))
        previous = current
    return previous[-1]


def score(pairs):
    """Character error rate and exact lines on comparable characters, over (gold, read) pairs."""
    errors = chars = exact = 0
    for gold, read in pairs:
        g, r = key(gold), key(read)
        errors += edit_distance(r, g)
        chars += max(1, len(g))
        exact += g == r
    n = len(pairs)
    return {"cer": errors / chars if chars else 0.0, "exact": exact / n if n else 0.0, "lines": n}


def pick_device(choice, need_gib):
    """`auto`: the discrete GPU with the most free memory right now; `cpu` or `cuda:N` as given."""
    import torch
    if choice not in (None, "", "auto"):
        return choice
    if not torch.cuda.is_available():
        return "cpu"
    best, best_free = None, 0
    for index in range(torch.cuda.device_count()):
        props = torch.cuda.get_device_properties(index)
        if getattr(props, "is_integrated", False) or "Graphics" == props.name.split()[-1]:
            continue
        free, _ = torch.cuda.mem_get_info(index)
        if free > best_free:
            best, best_free = index, free
    if best is None:
        return "cpu"
    if best_free < need_gib * 2**30:
        raise RuntimeError(f"No GPU has {need_gib:g} GB free (the roomiest has {best_free / 2**30:.1f} GB). "
                           "Stop a model on Admin → Hardware and start again.")
    return f"cuda:{best}"


def similarity(a, b):
    return 1 - edit_distance(a, b) / max(1, len(a), len(b))


def misplaced(rows, reads):
    """Rows whose reading fits another label on the same page far better than their own.

    A saved script can drift one box over (each box holding its neighbour's text); the
    proofreader's labels follow the script, so such rows would teach the reader wrong text.
    """
    by_page = {}
    for row in rows:
        if row.get("page"):
            by_page.setdefault(row["page"], []).append(row)
    flagged = []
    for row, read in zip(rows, reads):
        own = similarity(key(read), key(row["text"]))
        others = [(similarity(key(read), key(o["text"])), o) for o in by_page.get(row.get("page"), []) if o is not row]
        if not others:
            continue
        best, other = max(others, key=lambda pair: pair[0])
        if best >= 0.6 and best > own + 0.25 and key(read):
            flagged.append({"id": row.get("id"), "chapter": row.get("chapter"), "label": row["text"], "read": read,
                            "matches": other["text"], "matchesId": other.get("id")})
    return flagged


def assign_lines(text, reads):
    """Split a bubble's label across its text lines, guided by what was read on each line.

    The label is cut at word boundaries (or between syllables when there are fewer words
    than lines) into as many pieces as there are lines, choosing the cut that makes each
    piece most like its line's reading. Returns the pieces and the worst line's similarity.
    """
    n = len(reads)
    words = text.split()
    units = words if len(words) >= n else list(text.replace(" ", ""))
    joiner = " " if len(words) >= n else ""
    if len(units) < n:
        return None, 0.0
    keys = [key(r) for r in reads]
    memo = {}

    def best(i, line):
        # Best total similarity placing units[i:] on lines line..n-1.
        if (i, line) in memo:
            return memo[(i, line)]
        left = n - line
        if left == 1:
            piece = joiner.join(units[i:])
            result = (similarity(key(piece), keys[line]), [piece])
        else:
            result = (-1.0, None)
            for j in range(i + 1, len(units) - left + 2):
                piece = joiner.join(units[i:j])
                score, rest = best(j, line + 1)
                if rest is None:
                    continue
                total = similarity(key(piece), keys[line]) + score
                if total > result[0]:
                    result = (total, [piece] + rest)
        memo[(i, line)] = result
        return result

    _, pieces = best(0, 0)
    if not pieces:
        return None, 0.0
    return pieces, min(similarity(key(p), k) for p, k in zip(pieces, keys))


def load_rows(spec):
    root = Path(spec["root"])
    rows = []
    with open(spec["labels"], encoding="utf-8") as f:
        for line in f:
            if line.strip():
                row = json.loads(line)
                row["path"] = str(root / row["image"])
                rows.append(row)
    return rows


def main():
    request = json.loads(sys.stdin.readline())
    rid = request.get("requestId", "")
    try:
        result = train(request, lambda **e: emit(rid, type="progress", **e))
        emit(rid, type="result", ok=True, output=result)
    except Exception as exc:
        import traceback
        traceback.print_exc(file=sys.stderr)
        emit(rid, type="result", ok=False, error={"kind": "error", "message": str(exc)[:2000]})


def train(request, progress):
    base = Path(request["base"])
    out = Path(request["out"])
    os.environ["HF_HOME"] = str(base.parent / "hf-cache")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    device = request.get("device") or "auto"
    if device != "cpu":
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from rocm_idle import arm_rocm_blocking_sync
        arm_rocm_blocking_sync()
    import torch
    device = pick_device(device, float(request.get("needGiB", 10)))
    progress(message=f"Training on {torch.cuda.get_device_name(int(device[5:])) if device.startswith('cuda') else 'CPU'}",
             stage="start", device=device)
    from PIL import Image
    from transformers import AutoModel, AutoProcessor, PreTrainedTokenizerFast

    seed = int(request.get("seed", 1))
    random.seed(seed)
    torch.manual_seed(seed)
    torch.set_num_threads(int(request.get("threads", 8)))
    started = time.time()
    tokenizer = PreTrainedTokenizerFast.from_pretrained(base, local_files_only=True)
    processor = AutoProcessor.from_pretrained("google/siglip2-base-patch16-naflex", local_files_only=True)
    bos = tokenizer.bos_token_id or 1
    eos = tokenizer.eos_token_id or 2
    pad = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else eos
    max_tokens = int(request.get("maxTokens", 128))

    def load_model(path):
        model, info = AutoModel.from_pretrained(path, trust_remote_code=True, local_files_only=True,
                                                output_loading_info=True, dtype=torch.float32)
        missing = [k for k in info.get("missing_keys", []) if not k.startswith("decoder.ids_")]
        if missing:
            raise RuntimeError("Checkpoint weights did not load: " + ", ".join(missing[:5]))
        return model.to(device)

    train_rows = []
    for spec in request["train"]:
        rows = load_rows(spec)
        train_rows += rows * max(1, int(spec.get("repeat", 1)))
    val_rows = load_rows(request["val"]) if request.get("val") else []
    if not train_rows:
        raise ValueError("No training crops")

    def encode(texts):
        ids = [tokenizer(t, add_special_tokens=False)["input_ids"][: max_tokens - 1] for t in texts]
        width = max(len(x) for x in ids) + 1
        inputs = torch.full((len(ids), width), pad, dtype=torch.long)
        targets = torch.full((len(ids), width), -100, dtype=torch.long)
        for i, x in enumerate(ids):
            inputs[i, : len(x) + 1] = torch.tensor([bos] + x)
            targets[i, : len(x) + 1] = torch.tensor(x + [eos])
        return inputs, targets

    class Crops(torch.utils.data.Dataset):
        def __init__(self, rows):
            self.rows = rows

        def __len__(self):
            return len(self.rows)

        def __getitem__(self, i):
            row = self.rows[i]
            return Image.open(row["path"]).convert("RGB"), row["text"]

    def collate(batch):
        images, texts = zip(*batch)
        pixels = processor(images=list(images), max_num_patches=512, return_tensors="pt")
        inputs, targets = encode(list(texts))
        return dict(pixels), inputs, targets

    def to_device(pixels):
        return {k: (v.to(device) if hasattr(v, "to") else v) for k, v in pixels.items()}

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import hayai_decode
    decode = request.get("decode") or {}
    script_mask = hayai_decode.ScriptMask(tokenizer, latin=decode.get("latin", True)) if decode.get("mask") else None

    font_dir = Path(request["fontDir"]) if request.get("fontDir") else None
    check_fonts = [font_dir / name for name in decode.get("fonts", [])] if font_dir else []

    def read(model, rows, batch=24, served=True, check=False):
        """Read crops the way the review server will (script mask, line reading, font check), or plainly.

        The font check is slow (a second look per line), so it only runs for final scores.
        """
        model.eval()
        checker = hayai_decode.FontCheck(model, processor, tokenizer, check_fonts, device) \
            if check and served and check_fonts else None
        outputs = []
        with torch.inference_mode():
            for i in range(0, len(rows), 96):
                images = [Image.open(r["path"]).convert("RGB") for r in rows[i:i + 96]]
                outputs += hayai_decode.read_images(model, processor, tokenizer, images, device,
                                                    mask=script_mask if served else None,
                                                    lines=bool(decode.get("lines")) and served, batch=batch, check=checker,
                                                    edge_retry=bool(decode.get("edgeRetry")) and served)
        return outputs

    model = load_model(base)
    screened, screened_ids = [], set()
    if request.get("screen", True):
        real = [r for spec in request["train"] if spec.get("real") for r in load_rows(spec)] + val_rows
        if real:
            progress(message=f"Checking {len(real)} real labels against their boxes", stage="screen")
            screened = misplaced(real, read(model, real, served=False))
            drop = {r["id"] for r in screened}
            screened_ids = drop
            if drop:
                train_rows = [r for r in train_rows if r.get("id") not in drop]
                val_rows = [r for r in val_rows if r.get("id") not in drop]
                progress(message=f"Held back {len(drop)} labels that match a neighbouring box", stage="screen")
    line_rows = []
    if request.get("lineCrops"):
        # Dialogue bubbles also train as single text lines, the way the server reads them.
        seen, cut = set(), []
        for spec in request["train"]:
            if not spec.get("real"):
                continue
            folder = Path(spec["labels"]).parent / "lines"
            folder.mkdir(parents=True, exist_ok=True)
            for row in load_rows(spec):
                if row.get("id") in screened_ids or row["path"] in seen:
                    continue
                seen.add(row["path"])
                crops, dialogue = hayai_decode.split_lines(Image.open(row["path"]).convert("RGB"))
                if dialogue:
                    cut.append((row, crops, folder, int(spec.get("repeat", 1))))
        if cut:
            progress(message=f"Splitting {len(cut)} bubbles into text lines", stage="lines")
            flat = [crop for _, crops, _, _ in cut for crop in crops]
            model.eval()
            with torch.inference_mode():
                reads = hayai_decode.read_images(model, processor, tokenizer, flat, device)
            k = 0
            for row, crops, folder, repeat in cut:
                pieces, worst = assign_lines(row["text"], reads[k:k + len(crops)])
                k += len(crops)
                if not pieces or worst < 0.5:
                    continue
                stem = Path(row["path"]).stem
                for j, (crop, piece) in enumerate(zip(crops, pieces)):
                    path = folder / f"{stem}-l{j}.jpg"
                    crop.save(path, quality=92)
                    line_rows += [{"path": str(path), "text": piece, "id": row.get("id"), "line": True}] * repeat
            kept = len({r["path"] for r in line_rows})
            progress(message=f"Added {kept} line crops from {len(cut)} bubbles", stage="lines")
            train_rows += line_rows
    batch = int(request.get("batch", 32))
    epochs = float(request.get("epochs", 3))
    workers = int(request.get("workers", 4))
    loader = torch.utils.data.DataLoader(Crops(train_rows), batch_size=batch, shuffle=True,
                                         drop_last=len(train_rows) >= batch, num_workers=workers,
                                         collate_fn=collate, persistent_workers=workers > 0)
    total = max(1, int(len(loader) * epochs))
    total = min(total, int(request.get("maxSteps", total)))
    warmup = min(500, max(1, total // 20))
    vision = [p for n, p in model.named_parameters() if n.startswith("vision_encoder.")]
    rest = [p for n, p in model.named_parameters() if not n.startswith("vision_encoder.")]
    optimizer = torch.optim.AdamW([
        {"params": vision, "lr": float(request.get("lrEncoder", 1e-5))},
        {"params": rest, "lr": float(request.get("lrDecoder", 3e-5))},
    ], weight_decay=0.01)
    scheduler = torch.optim.lr_scheduler.LambdaLR(
        optimizer, lambda step: min(1.0, (step + 1) / warmup) * 0.5 * (1 + math.cos(math.pi * min(1.0, step / total))))
    use_amp = device != "cpu"
    amp_dtype = torch.bfloat16 if use_amp and torch.cuda.is_bf16_supported() else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp and amp_dtype == torch.float16)
    eval_every = int(request.get("evalEvery", 500))
    patience = int(request.get("patience", 4))
    best, best_step, stale, step, history = None, 0, 0, 0, []
    staging = out.with_name(out.name + ".partial")
    shutil.rmtree(staging, ignore_errors=True)

    def evaluate():
        nonlocal best, best_step, stale
        reads = read(model, val_rows)
        metrics = score([(r["text"], o) for r, o in zip(val_rows, reads)])
        history.append({"step": step, **metrics})
        if best is None or metrics["cer"] < best["cer"] - 1e-9 or (
                metrics["cer"] <= best["cer"] + 1e-9 and metrics["exact"] > best["exact"]):
            best, best_step, stale = metrics, step, 0
            model.save_pretrained(staging, safe_serialization=True)
        else:
            stale += 1
        wrong = [{"gold": r["text"], "read": o} for r, o in zip(val_rows, reads) if key(r["text"]) != key(o)]
        if probe_rows:
            fit = score([(r["text"], o) for r, o in zip(probe_rows, read(model, probe_rows))])
            history[-1]["trainCer"] = fit["cer"]
        progress(message=f"Step {step} of {total}: validation CER {metrics['cer']:.2%}, {metrics['exact']:.0%} exact",
                 stage="validate", step=step, total=total, valCer=metrics["cer"], valExact=metrics["exact"],
                 trainCer=history[-1].get("trainCer"), wrong=wrong[:12])
        model.train()

    # A fixed sample of real training crops: whether the reader fits real lettering at all.
    real_train = list({r["id"]: r for spec in request["train"] if spec.get("real") for r in load_rows(spec)}.values())
    probe_rows = random.Random(seed).sample(real_train, min(len(real_train), int(request.get("probe", 120))))
    if val_rows:
        evaluate()  # the base model's own score is the bar to beat
    model.train()
    running, seen = 0.0, 0
    done = False
    while not done:
        for pixels, inputs, targets in loader:
            pixels, inputs, targets = to_device(pixels), inputs.to(device), targets.to(device)
            with torch.autocast(device_type="cuda" if use_amp else "cpu", dtype=amp_dtype, enabled=use_amp):
                logits = model(text_token_ids=inputs, **pixels)
            loss = torch.nn.functional.cross_entropy(logits.float().reshape(-1, logits.size(-1)), targets.reshape(-1),
                                                     ignore_index=-100)
            optimizer.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            scheduler.step()
            step += 1
            running += loss.item()
            seen += 1
            if step % 25 == 0:
                progress(message=f"Step {step} of {total}: loss {running / seen:.3f}", stage="train", step=step,
                         total=total, loss=running / seen)
                running, seen = 0.0, 0
            if val_rows and step % eval_every == 0:
                evaluate()
                if stale >= patience:
                    done = True
            if step >= total or done:
                done = True
                break
    if val_rows:
        if step % eval_every:
            evaluate()
    else:
        model.save_pretrained(staging, safe_serialization=True)
        best_step = step
    del model, optimizer
    if use_amp:
        torch.cuda.empty_cache()

    # Same architecture, new weights: the base's config, code and tokenizer load them unchanged.
    for name in COPY_FILES:
        if (base / name).is_file():
            shutil.copy2(base / name, staging / name)
    tuned = load_model(staging)  # proves the saved reader loads the way the review worker loads it
    alpha, blends = 1.0, []
    if val_rows and request.get("blend", True):
        # Weight-space blend of tuned and base (WiSE-FT): fine-tuning on one font drifts the
        # decoder off words the base already read; part of the base back keeps most of the gain.
        progress(message="Blending with the base reader", stage="blend")
        tuned_state = {k: v.detach().clone() for k, v in tuned.state_dict().items()}
        base_state = load_model(base).state_dict()
        for mix in (1.0, 0.75, 0.5):
            tuned.load_state_dict({k: (mix * v.float() + (1 - mix) * base_state[k].float()).to(v.dtype)
                                   if v.is_floating_point() and k in base_state else v for k, v in tuned_state.items()})
            metrics = score([(r["text"], o) for r, o in zip(val_rows, read(tuned, val_rows))])
            blends.append({"alpha": mix, **metrics})
        # Lowest validation CER; on a tie the middle blend, which held up best on unseen chapters.
        chosen = min(blends, key=lambda b: (round(b["cer"], 5), -round(b["exact"], 5), abs(b["alpha"] - 0.75)))
        alpha = chosen["alpha"]
        tuned.load_state_dict({k: (alpha * v.float() + (1 - alpha) * base_state[k].float()).to(v.dtype)
                               if v.is_floating_point() and k in base_state else v for k, v in tuned_state.items()})
        del base_state, tuned_state
        if alpha != 1.0:
            tuned.save_pretrained(staging, safe_serialization=True)
            for name in COPY_FILES:
                if (base / name).is_file():
                    shutil.copy2(base / name, staging / name)
        best = {k: chosen[k] for k in ("cer", "exact", "lines")}
        progress(message=f"Kept {alpha:g} of the trained weights: validation CER {best['cer']:.2%}", stage="blend")
    report = {"steps": step, "bestStep": best_step, "trainCrops": len(train_rows), "history": history, "screened": screened,
              "val": best, "alpha": alpha, "blends": blends, "minutes": round((time.time() - started) / 60, 1)}
    if decode and val_rows and request.get("calibrate", True):
        # Readings below the 15th percentile of the reader's own confidence on the validation
        # chapters are served as unsure, so Transcribe sends them to review unless another reader
        # agrees. On Rabbit Garden that flagged 18% of unseen lines and caught 8 of 9 misreads.
        progress(message="Calibrating the reader's confidence", stage="blend")
        reads = read(tuned, val_rows, check=True)
        with torch.inference_mode():
            confidences = [hayai_decode.confidence(tuned, processor, tokenizer, Image.open(r["path"]).convert("RGB"), o, device)
                           for r, o in zip(val_rows, reads)]
        decode["minConfidence"] = round(sorted(confidences)[int(0.15 * (len(confidences) - 1))], 4)
        report["confidence"] = {"minConfidence": decode["minConfidence"],
                                "missesFlagged": sum(c < decode["minConfidence"] for r, o, c in zip(val_rows, reads, confidences)
                                                     if key(r["text"]) != key(o)),
                                "misses": sum(key(r["text"]) != key(o) for r, o in zip(val_rows, reads))}
    held = {name: load_rows(request[name]) for name in ("test", "live") if request.get(name)}
    rows = [r for name in held for r in held[name]]
    if rows:
        progress(message=f"Scoring {len(rows)} held-out crops", stage="test")
        tuned_reads = read(tuned, rows, check=True)
        del tuned
        base_model = load_model(base)
        base_reads = read(base_model, rows, check=True)
        del base_model
        report["lines"] = []
        offset = 0
        for name, part in held.items():
            b, t = base_reads[offset:offset + len(part)], tuned_reads[offset:offset + len(part)]
            offset += len(part)
            report[name] = {"base": score([(r["text"], o) for r, o in zip(part, b)]),
                            "tuned": score([(r["text"], o) for r, o in zip(part, t)])}
            for split in ("raw", "up"):
                idx = [i for i, r in enumerate(part) if r.get("regime") == split]
                if idx:
                    report[name][split] = {"base": score([(part[i]["text"], b[i]) for i in idx]),
                                           "tuned": score([(part[i]["text"], t[i]) for i in idx])}
            report["lines"] += [{"id": r.get("id"), "split": name, "chapter": r.get("chapter"), "view": r.get("view"),
                                 "gold": r["text"], "base": x, "tuned": y} for r, x, y in zip(part, b, t)]
    else:
        del tuned
    marker = {"version": 1, "arch": "nova", "base": base.name, "createdAt": int(time.time() * 1000),
              "metrics": {k: report.get(k) for k in ("val", "test", "live")}, **request.get("marker", {})}
    if decode:
        marker["decode"] = decode
    if check_fonts:
        # The reader keeps its own copy of the lettering fonts for the font check.
        (staging / "fonts").mkdir(exist_ok=True)
        for path in check_fonts:
            shutil.copy2(path, staging / "fonts" / path.name)
    (staging / "komatose-reader.json").write_text(json.dumps(marker, ensure_ascii=False, indent=1), encoding="utf-8")
    shutil.rmtree(out, ignore_errors=True)
    staging.rename(out)
    report["out"] = str(out)
    return report


if __name__ == "__main__":
    main()
