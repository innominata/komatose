#!/usr/bin/env python3
"""Synthetic region crops for training a series font reader.

Text is drawn in the series' own font, so every label is exact by construction.
Crops go through the same path the real ones did:
- a low-quality page JPEG (the "raw" regime), optionally redrawn by the page
  upscaler (the "up" regime: ocr/upscale.py, FBCNN then Real-ESRGAN anime x2);
- then the app's crop step: light-on-dark crops are inverted (bubbles.ts
  maybeInvert) and a share are lettering-masked (reviewMask.ts applyLetteringMask);
- then JPEG q90.

Protocol: one JSON request on stdin; JSON lines on stdout ({"protocol": 1,
"requestId", "type": "progress" | "result"}); diagnostics on stderr.
"""
import io
import json
import math
import random
import re
import sys
import unicodedata
from pathlib import Path

HANGUL = re.compile("[가-힣]")
PUNCT = list(".,!?~…'\"()-") + ["...", "!!", "??", "?!"]
# Look-alike medial vowels in handwriting fonts, by jamo index (ㅏ=0 … ㅣ=20), from the
# misreadings seen on real pages: 세/새, 녀/너, 론/른, 웅/융, 뭘/뮐, 게/거.
VOWEL_CONFUSIONS = {
    0: [2], 1: [5, 3], 2: [0], 3: [1, 7], 4: [6, 5], 5: [1, 4, 7], 6: [4], 7: [5, 3],
    8: [18, 12], 9: [14], 10: [15, 11], 11: [16, 10], 12: [8], 13: [17, 18], 14: [16, 9],
    15: [10], 16: [14, 11], 17: [13], 18: [8, 13, 19], 19: [18, 20], 20: [19],
}
# Final consonants that blur together (index 0 is no final): ㅇ dropped or added, ㄴ/ㄹ, ㅁ/ㅂ, ㄱ/ㄲ.
FINAL_CONFUSIONS = {0: [21, 4], 21: [0], 4: [8, 0], 8: [4], 16: [17], 17: [16], 1: [2, 0], 2: [1]}
# Light tints seen behind lettering: lavender, beige, mint, pink, grey.
TINTS = [(140, 140, 170), (210, 200, 180), (218, 232, 190), (240, 215, 220), (200, 200, 200), (230, 225, 210)]


def emit(request_id, **event):
    print(json.dumps({"protocol": 1, "requestId": request_id, **event}, ensure_ascii=False), flush=True)


def coverage(font_path):
    """Characters the font draws: anything whose glyph differs from the .notdef box of a private-use code point."""
    from PIL import ImageFont
    font = ImageFont.truetype(font_path, 40)

    def signature(ch):
        mask = font.getmask(ch)
        return mask.size, bytes(mask)
    notdef = signature("")
    chars = [chr(c) for c in range(0xAC00, 0xD7A4)] + list("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.,!?~…'\"()-:;♡♥")
    return {ch for ch in chars if signature(ch) != notdef}


def normalize(text):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", text)).strip()


def drawable(text, covered):
    return all(ch == " " or ch in covered for ch in text)


def swap_vowel(ch, rng):
    """A near-miss of a syllable: a look-alike vowel, or now and then a look-alike final."""
    code = ord(ch) - 0xAC00
    if not 0 <= code < 11172:
        return ch
    initial, vowel, final = code // 588, (code % 588) // 28, code % 28
    if final in FINAL_CONFUSIONS and rng.random() < 0.3:
        final = rng.choice(FINAL_CONFUSIONS[final])
    else:
        vowel = rng.choice(VOWEL_CONFUSIONS[vowel])
    return chr(0xAC00 + initial * 588 + vowel * 28 + final)


class TextSource:
    """Series lines (mostly), other Korean lines, recombined phrases and syllable strings."""

    def __init__(self, series, other, exclude, covered, rng):
        banned = {normalize(t) for t in exclude}
        clean = lambda texts: [t for t in (normalize(t) for t in texts) if t and t not in banned and HANGUL.search(t)]
        self.series, self.other, self.covered, self.rng = clean(series), clean(other), covered, rng
        self.words = [w for t in self.series + self.other for w in t.split(" ") if HANGUL.search(w)]
        self.syllables = sorted(ch for ch in covered if HANGUL.match(ch))
        common = {}
        for t in self.series + self.other:
            for ch in t:
                if HANGUL.match(ch) and ch in covered:
                    common[ch] = common.get(ch, 0) + 1
        self.common = sorted(common, key=common.get, reverse=True)[:900] or self.syllables

    def _phrase(self):
        rng = self.rng
        words = [rng.choice(self.words) for _ in range(rng.choice([1, 2, 2, 3, 3, 4, 5, 6]))]
        text = " ".join(words)
        if rng.random() < 0.35:
            text += rng.choice(PUNCT[:5] + PUNCT[-4:])
        return text

    def _syllables(self):
        rng = self.rng
        pool = self.syllables if rng.random() < 0.5 else self.common
        words = []
        for _ in range(rng.choice([1, 1, 2, 2, 3, 4])):
            word = "".join(rng.choice(pool) for _ in range(rng.choice([1, 2, 2, 3, 3, 4])))
            if rng.random() < 0.4:  # near-miss of a common syllable: the confusions we are fixing
                i = rng.randrange(len(word))
                word = word[:i] + swap_vowel(word[i], rng) + word[i + 1:]
            words.append(word)
        text = " ".join(words)
        return text + (rng.choice(PUNCT) if rng.random() < 0.3 else "")

    def sample(self):
        rng = self.rng
        for _ in range(50):
            roll = rng.random()
            # Mostly real sentences: random syllables teach shapes but loosen the reader's
            # sense of which words exist, so they stay a small share.
            if roll < 0.42 and self.series:
                text = rng.choice(self.series)
            elif roll < 0.62 and self.words:
                text = self._phrase()
            elif roll < 0.90 and self.other:
                text = rng.choice(self.other)
            else:
                text = self._syllables()
            text = normalize(text)
            if text and drawable(text, self.covered) and len(text) <= 80:
                return text
        return rng.choice(self.syllables)


def wrap(text, font, max_width):
    """Greedy wrap at spaces; a lone over-long word stays on its own line."""
    lines, line = [], ""
    for word in text.split(" "):
        trial = f"{line} {word}" if line else word
        if line and font.getlength(trial) > max_width:
            lines.append(line)
            line = word
        else:
            line = trial
    return lines + [line] if line else lines


def line_window(text, rng):
    """A run of whole words short enough to sit on one line of a bubble."""
    words = text.split()
    limit = rng.choice([5, 7, 9, 11, 13, 16, 20])
    start = rng.randrange(len(words)) if words else 0
    picked = []
    for word in words[start:]:
        if picked and len(" ".join(picked + [word])) > limit:
            break
        picked.append(word)
    return " ".join(picked) or text


def render(text, font_path, px, rng, single=False):
    """One crop at the raw page scale: (RGB image, ink mask) before any JPEG or upscaling.

    `single` draws the text as one line, like a text line cut out of a dialogue bubble.
    """
    from PIL import Image, ImageDraw, ImageFont, ImageFilter
    px = max(6, int(round(px)))
    font = ImageFont.truetype(font_path, max(8, int(round(px * 1.18))))
    syllables = len(HANGUL.findall(text))
    if single:
        lines = [text]
    elif " " not in text and 2 <= syllables <= 4 and rng.random() < 0.12:
        per = rng.choice([1, 2])
        lines = [text[i:i + per] for i in range(0, len(text), per)]  # stacked sound effect
    else:
        # Real bubbles hold one to five lines: wrap no narrower than that allows.
        chars = max(rng.choice([4, 6, 8, 10, 12, 14, 18, 24]), math.ceil(len(text) / 5))
        lines = wrap(text, font, font.getlength("가") * chars)
    spacing = int(px * rng.uniform(0.08, 0.4))
    widths = [font.getlength(line) for line in lines]
    ascent, descent = font.getmetrics()
    line_h = ascent + descent
    width = int(max(widths)) + 4 * px
    height = line_h * len(lines) + spacing * (len(lines) - 1) + 4 * px
    inverted = rng.random() < 0.07
    if inverted:  # white lettering on a dark box
        ink = tuple(rng.randint(235, 255) for _ in range(3))
        paper = tuple(int(c * rng.uniform(0.25, 0.45)) for c in (110, 80, 60))
    else:
        base = rng.choice([(58, 42, 32), (58, 42, 32), (45, 32, 25), (20, 20, 20), (70, 50, 40)])
        ink = tuple(max(0, min(255, c + rng.randint(-10, 10))) for c in base)
        roll = rng.random()
        paper = tuple(rng.randint(244, 255) for _ in range(3)) if roll < 0.72 else \
            tuple(max(0, min(255, c + rng.randint(-12, 12))) for c in rng.choice(TINTS))
    image = Image.new("RGB", (width, height), paper)
    mask = Image.new("L", (width, height), 0)
    draw, mdraw = ImageDraw.Draw(image), ImageDraw.Draw(mask)
    align = "center" if rng.random() < 0.85 else "left"
    y = 2 * px
    stroke = 1 if rng.random() < 0.08 else 0
    for line, w in zip(lines, widths):
        x = 2 * px + ((max(widths) - w) / 2 if align == "center" else 0)
        draw.text((x, y), line, font=font, fill=ink, stroke_width=stroke, stroke_fill=ink)
        mdraw.text((x, y), line, font=font, fill=255, stroke_width=stroke)
        y += line_h + spacing
    box = mask.getbbox() or (0, 0, width, height)
    # Things lettering shares a crop with: a bubble outline, a panel border, speed lines.
    deco = ImageDraw.Draw(image)
    line_w = max(1, int(px * rng.uniform(0.08, 0.14)))
    if rng.random() < 0.45:
        cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        rx = (box[2] - box[0]) / 2 * rng.uniform(1.0, 1.25) + px * rng.uniform(0.2, 0.9)
        ry = (box[3] - box[1]) / 2 * rng.uniform(1.0, 1.6) + px * rng.uniform(0.2, 0.9)
        deco.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), outline=ink if not inverted else paper, width=line_w)
    if rng.random() < 0.12:
        yy = rng.uniform(box[1], box[3])
        deco.line((0, yy, width, yy + rng.uniform(-px, px)), fill=(40, 30, 25), width=line_w)
    if rng.random() < 0.08:
        for _ in range(rng.randint(3, 8)):
            x0, y0 = rng.uniform(0, width), rng.uniform(0, height)
            angle = rng.uniform(0, math.pi)
            length = rng.uniform(px, 4 * px)
            deco.line((x0, y0, x0 + length * math.cos(angle), y0 + length * math.sin(angle)), fill=(60, 45, 35), width=1)
    angle = rng.uniform(-2.0, 2.0) if rng.random() < 0.8 else rng.uniform(-14, 14) if syllables <= 4 else rng.uniform(-4, 4)
    if abs(angle) > 0.05:
        image = image.rotate(angle, resample=Image.BICUBIC, expand=False, fillcolor=paper)
        mask = mask.rotate(angle, resample=Image.BICUBIC, expand=False, fillcolor=0)
    box = mask.getbbox() or box
    margin = lambda: int(px * rng.uniform(0.05, 0.6))
    left, top, right, bottom = box[0] - margin(), box[1] - margin(), box[2] + margin(), box[3] + margin()
    if rng.random() < 0.05:  # region boxes sometimes clip an edge of the lettering
        side = rng.randrange(4)
        cut = int(px * rng.uniform(0.05, 0.25))
        left, top, right, bottom = [v + (cut if i == side and i < 2 else -cut if i == side else 0)
                                    for i, v in enumerate((left, top, right, bottom))]
    left, top = max(0, left), max(0, top)
    right, bottom = min(width, max(left + 4, right)), min(height, max(top + 4, bottom))
    image, mask = image.crop((left, top, right, bottom)), mask.crop((left, top, right, bottom))
    if rng.random() < 0.15:
        image = image.filter(ImageFilter.GaussianBlur(rng.uniform(0.3, 0.7)))
    return image, mask


def jpeg(image, quality, subsampling=2):
    from PIL import Image
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=quality, subsampling=subsampling)
    buffer.seek(0)
    return Image.open(buffer).convert("RGB")


def finish(image, mask, masked, rng):
    """The app's crop step: lettering mask, light-on-dark inversion, JPEG q90."""
    from PIL import Image, ImageFilter, ImageOps
    import numpy as np
    if masked:
        grown = mask.filter(ImageFilter.MaxFilter(3 if image.width < 200 else 5)).point(lambda v: 255 if v > 40 else 0)
        pixels = np.array(image)
        pixels[np.array(grown) == 0] = 255
        image = Image.fromarray(pixels)
    luma = np.asarray(image.convert("L"), dtype=np.float32).mean()
    if luma < 110:
        image = ImageOps.invert(image)
    return jpeg(image, 90, subsampling=2)


def upscale_batch(images, device):
    """Redraw raw crops with the page upscaler at x2, packed onto shared canvases to keep the GPU busy."""
    import numpy as np
    from PIL import Image
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import upscale
    pad, canvas_w = 8, 1024
    out = [None] * len(images)
    order = sorted(range(len(images)), key=lambda i: -images[i].height)
    while order:
        x = y = row_h = 0
        placed = []
        rest = []
        for i in order:
            w, h = images[i].width + 2 * pad, images[i].height + 2 * pad
            if w > canvas_w:
                rest.append(i)
                continue
            if x + w > canvas_w:
                x, y, row_h = 0, y + row_h, 0
            if y + h > canvas_w:
                rest.append(i)
                continue
            placed.append((i, x, y))
            x, row_h = x + w, max(row_h, h)
        if not placed:  # a crop wider than a canvas: upscale it alone
            placed, rest = [(rest[0], 0, 0)], rest[1:]
            canvas_size = (images[placed[0][0]].width + 2 * pad, images[placed[0][0]].height + 2 * pad)
        else:
            canvas_size = (canvas_w, max(py + images[i].height + 2 * pad for i, _, py in placed))
        canvas = Image.new("RGB", canvas_size, (255, 255, 255))
        for i, px_, py in placed:
            framed = np.pad(np.asarray(images[i]), ((pad, pad), (pad, pad), (0, 0)), mode="edge")
            canvas.paste(Image.fromarray(framed), (px_, py))
        bgr = np.ascontiguousarray(np.asarray(canvas)[:, :, ::-1])
        big = upscale.upscale(bgr, scale=2, device=device)[:, :, ::-1]
        for i, px_, py in placed:
            w, h = images[i].size
            out[i] = Image.fromarray(np.ascontiguousarray(big[2 * (py + pad):2 * (py + pad + h), 2 * (px_ + pad):2 * (px_ + pad + w)]))
        order = rest
    return out


def main():
    request = json.loads(sys.stdin.readline())
    rid = request.get("requestId", "")
    try:
        result = generate(request, lambda **e: emit(rid, type="progress", **e))
        emit(rid, type="result", ok=True, output=result)
    except Exception as exc:  # reported, not raised: the server reads the result line
        import traceback
        traceback.print_exc(file=sys.stderr)
        emit(rid, type="result", ok=False, error={"kind": "error", "message": str(exc)[:2000]})


def generate(request, progress):
    from PIL import Image
    rng = random.Random(request.get("seed", 1))
    out = Path(request["out"])
    (out / "syn").mkdir(parents=True, exist_ok=True)
    fonts = [(f["path"], float(f.get("weight", 1))) for f in request["fonts"]]
    extra = [(f["path"], float(f.get("weight", 0.1))) for f in request.get("extraFonts", []) if Path(f["path"]).is_file()]
    covered_by = {path: coverage(path) for path, _ in fonts + extra}
    series_cover = set.intersection(*(covered_by[p] for p, _ in fonts)) if fonts else set()
    texts = TextSource(request.get("texts", {}).get("series", []), request.get("texts", {}).get("other", []),
                       request.get("exclude", []), series_cover, rng)
    glyphs = [float(g) for g in request.get("glyphPx", []) if 6 <= float(g) <= 120] or [22.0]
    line_share = float(request.get("lineShare", 0))
    count = int(request.get("count", 1000))
    up_share = float(request.get("upscaledShare", 0.5))
    mask_share = float(request.get("maskedShare", 0.3))
    device = request.get("device") or "auto"
    if up_share > 0:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import upscale
        from font_reader_train import pick_device
        if not upscale.available():
            progress(message="The page upscaler is not installed; every crop uses the raw page look", stage="render")
            up_share = 0.0
        else:
            device = pick_device(device, 3)
    weights = [w for _, w in fonts + extra]
    choices = [p for p, _ in fonts + extra]
    labels = open(out / "labels.jsonl", "w", encoding="utf-8")
    batch, written, chunk = [], 0, 256

    def flush(items):
        nonlocal written
        ups = [it for it in items if it["regime"] == "up"]
        if ups:
            for it, big in zip(ups, upscale_batch([it["image"] for it in ups], device)):
                it["image"] = big
                it["mask"] = it["mask"].resize(big.size, Image.NEAREST)
        for it in items:
            image = finish(it["image"], it["mask"], it["masked"], rng)
            name = f"syn/{written:06d}.jpg"
            image.save(out / name, "JPEG", quality=95)
            labels.write(json.dumps({"image": name, "text": it["text"], "regime": it["regime"], "masked": it["masked"],
                                     "font": Path(it["font"]).name}, ensure_ascii=False) + "\n")
            written += 1
        progress(message=f"Rendered {written} of {count} crops", stage="render", done=written, total=count)

    for _ in range(count):
        font = rng.choices(choices, weights)[0]
        text = texts.sample()
        single = rng.random() < line_share
        if single:
            text = line_window(text, rng)
        if not drawable(text, covered_by[font]):
            font = fonts[0][0]
        px = rng.choice(glyphs) * rng.uniform(0.88, 1.12)
        image, mask = render(text, font, px, rng, single=single)
        image = jpeg(image, rng.randint(70, 92), subsampling=2)  # the low-quality source page
        batch.append({"image": image, "mask": mask, "text": text, "font": font,
                      "regime": "up" if rng.random() < up_share else "raw", "masked": rng.random() < mask_share})
        if len(batch) >= chunk:
            flush(batch)
            batch = []
    if batch:
        flush(batch)
    labels.close()
    preview(out, min(48, written))
    return {"count": written, "labels": str(out / "labels.jsonl"), "preview": str(out / "preview.jpg"),
            "syllables": len([c for c in series_cover if HANGUL.match(c)])}


def preview(out, n):
    """A contact sheet of the first crops, for the report."""
    from PIL import Image
    if not n:
        return
    tiles = []
    with open(out / "labels.jsonl", encoding="utf-8") as f:
        for line, _ in zip(f, range(n)):
            image = Image.open(out / json.loads(line)["image"]).convert("RGB")
            image.thumbnail((240, 120))
            tiles.append(image)
    cols = 6
    sheet = Image.new("RGB", (cols * 248, ((len(tiles) + cols - 1) // cols) * 128), (90, 90, 90))
    for i, tile in enumerate(tiles):
        sheet.paste(tile, ((i % cols) * 248 + 4, (i // cols) * 128 + 4))
    sheet.save(out / "preview.jpg", "JPEG", quality=85)


if __name__ == "__main__":
    main()
