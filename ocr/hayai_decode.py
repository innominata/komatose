"""Decoding for trained font readers (Hayai Nova checkpoints).

Two things the stock `generate` cannot do:

* Script masks. A reader trained for a Korean series should never write kana, CJK
  ideographs or loose jamo; on stylised sound effects it otherwise does (ス작 for 짝).
  The tokenizer is byte-level BPE, so the mask works on bytes: a token is banned when it
  holds a lead byte of a banned script, and kana's second byte is banned right after a
  token that ended on kana's lead byte (E3 also starts CJK punctuation and compatibility jamo).
* Line reading. On long bubbles the reader can lose its place and skip or repeat syllables
  across a line break. Bubbles whose ink falls into wide bands of similar height are read
  one text line at a time and joined with spaces; anything else is read whole.
"""
import re

import numpy as np
import torch
from PIL import ImageOps

HANGUL = re.compile(r"[가-힣]")
# Text a line read may contain; anything else means the split cut a glyph apart.
LINE_TEXT = re.compile(r"^[가-힣ㄱ-ㆎ0-9A-Za-z\s.,!?~…·\-—–'\"“”‘’()\[\]♡♥☆★:;/%+=^*]*$")


def _byte_decoder():
    """GPT-2's byte-to-unicode table, inverted: token characters back to bytes."""
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return {chr(c): b for b, c in zip(bs, cs)}


def token_bytes(tokenizer):
    """Byte string of every token id; special tokens map to None."""
    table = _byte_decoder()
    special = set(tokenizer.all_special_ids)
    out = []
    for token_id in range(len(tokenizer)):
        token = tokenizer.convert_ids_to_tokens(token_id)
        if token_id in special or token is None or any(ch not in table for ch in token):
            out.append(None)
        else:
            out.append(bytes(table[ch] for ch in token))
    return out


class ScriptMask:
    """Banned-token masks for a Korean reader."""

    def __init__(self, tokenizer, latin=True):
        pieces = token_bytes(tokenizer)
        size = len(pieces)
        banned = torch.zeros(size, dtype=torch.bool)
        after_e3 = torch.zeros(size, dtype=torch.bool)
        self.ends_e3 = torch.zeros(size, dtype=torch.bool)
        for token_id, raw in enumerate(pieces):
            if raw is None:
                # <unk> and friends never belong in a reading; eos/pad stay allowed.
                banned[token_id] = token_id not in (tokenizer.eos_token_id, tokenizer.pad_token_id)
                continue
            bad = any(b == 0xE1 or 0xE4 <= b <= 0xE9 for b in raw)  # U+1000–1FFF (loose jamo…), CJK ideographs
            bad = bad or any(raw[i] == 0xE3 and raw[i + 1] in (0x81, 0x82, 0x83) for i in range(len(raw) - 1))  # kana
            if not latin:
                bad = bad or any(65 <= b <= 90 or 97 <= b <= 122 for b in raw)
            banned[token_id] = bad
            after_e3[token_id] = raw[0] in (0x81, 0x82, 0x83)
            self.ends_e3[token_id] = raw[-1] == 0xE3
        self.banned, self.after_e3 = banned, after_e3

    def to(self, device):
        self.banned, self.after_e3, self.ends_e3 = self.banned.to(device), self.after_e3.to(device), self.ends_e3.to(device)
        return self


@torch.no_grad()
def greedy(model, pixels, tokenizer, mask=None, max_new_tokens=128):
    """The checkpoint's own greedy loop (KV cache, 2D mRoPE), with an optional script mask."""
    dec = model.decoder
    rope = __import__(type(model).__module__, fromlist=["compute_batch_2d_mrope_freqs"]).compute_batch_2d_mrope_freqs
    pixel_values = pixels["pixel_values"]
    device, b = pixel_values.device, pixel_values.size(0)
    bos_id, eos_id = tokenizer.bos_token_id, tokenizer.eos_token_id
    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else eos_id
    if mask is not None and mask.banned.device != device:
        mask.to(device)
    on_gpu = device.type == "cuda"

    def pick(logits, previous):
        if mask is not None:
            logits = logits.masked_fill(mask.banned.unsqueeze(0), float("-inf"))
            if previous is not None:
                kana = mask.ends_e3[previous].unsqueeze(1) & mask.after_e3.unsqueeze(0)
                logits = logits.masked_fill(kana, float("-inf"))
        return torch.argmax(logits, dim=-1)

    with torch.autocast(device_type=device.type, dtype=torch.float16, enabled=on_gpu):
        vision = model.vision_encoder(pixel_values=pixel_values, pixel_attention_mask=pixels["pixel_attention_mask"],
                                      spatial_shapes=pixels["spatial_shapes"])
        embeddings, shapes = dec.projector(vision.last_hidden_state, pixels["spatial_shapes"])
        m_vision = embeddings.size(1)
        x = torch.cat([embeddings, dec.token_embeddings(torch.full((b, 1), bos_id, dtype=torch.long, device=device))], dim=1)
        cos, sin = rope(shapes, m_vision, 1, d_head=64, device=device)
        freqs = 1.0 / (10000.0 ** (torch.arange(0, 32, 2, device=device).float() / 32))
        steps = torch.arange(max_new_tokens + 1, device=device, dtype=torch.float32)
        table = torch.cat([torch.outer(steps, freqs), torch.outer(steps, freqs)], dim=-1)
        cos_text, sin_text = torch.cos(table), torch.sin(table)
        length = m_vision + max_new_tokens + 1
        cache = {i: (torch.zeros((b, layer.attn.h_kv, length, layer.attn.d_head), dtype=x.dtype, device=device),
                     torch.zeros((b, layer.attn.h_kv, length, layer.attn.d_head), dtype=x.dtype, device=device))
                 for i, layer in enumerate(dec.layers)}
        attn = dec.generate_block_causal_mask(m_vision, 1, device)
        for i, layer in enumerate(dec.layers):
            x = layer(x, mask=attn, cos_sin=(cos, sin), kv_cache=cache, layer_idx=i, cache_seqlens=0)
        seen = x.size(1)
        token = pick(dec.output_head(dec.final_norm(x[:, -1:]))[:, -1, :].float(), None)
        out = [token]
        live = (token != eos_id) & (token != pad_id)
        for step in range(1, max_new_tokens):
            if not live.any():
                break
            h = dec.token_embeddings(token.unsqueeze(1))
            c = cos_text[step].unsqueeze(0).expand(b, 1, -1)
            s = sin_text[step].unsqueeze(0).expand(b, 1, -1)
            for i, layer in enumerate(dec.layers):
                h = layer(h, mask=None, cos_sin=(c, s), kv_cache=cache, layer_idx=i, cache_seqlens=seen)
            seen += 1
            nxt = pick(dec.output_head(dec.final_norm(h))[:, -1, :].float(), token)
            token = torch.where(live, nxt, torch.full_like(nxt, pad_id))
            out.append(token)
            live = live & (token != eos_id) & (token != pad_id)
    ids = torch.stack(out, dim=1).tolist()
    return [tokenizer.decode([t for t in row if t not in (eos_id, pad_id)], skip_special_tokens=True).strip() for row in ids]


CLAMP_MARGIN = True


def split_lines(image):
    """Text-line crops of a bubble, and whether they look like dialogue lines.

    Ink rows are projected and cut at valleys; thin bands (dots, stray strokes, a jamo
    cut off its syllable) join their neighbour. Dialogue means two or more bands of
    similar height that are wide for their height; big sound effects fail that test.
    Lines whose strokes touch stay together, and such a bubble is read whole (cutting
    through touching strokes, or by strokes, lost more final consonants than it saved
    skipped syllables).
    """
    ink = np.asarray(image.convert("L"), dtype=np.float32) < 128
    h, w = ink.shape
    rows = np.convolve(ink.sum(1).astype(np.float32), np.ones(3) / 3, mode="same")
    if rows.max() <= 0:
        return [image], False
    on = rows > 0.06 * np.median(rows[rows > 0])
    bands, start = [], None
    for y, value in enumerate(list(on) + [False]):
        if value and start is None:
            start = y
        if not value and start is not None:
            bands.append([start, y])
            start = None
    tallest = max(b[1] - b[0] for b in bands)
    thin = lambda band: band[1] - band[0] < 0.4 * tallest
    merged = []
    for band in bands:
        if merged and (thin(band) or thin(merged[-1])) and band[0] - merged[-1][1] < 0.5 * tallest:
            merged[-1][1] = band[1]
        else:
            merged.append(band)
    merged = [b for b in merged if b[1] - b[0] >= 0.3 * tallest]
    if len(merged) < 2:
        return [image], False
    heights = [b[1] - b[0] for b in merged]
    median = sorted(heights)[len(heights) // 2]
    pad = int(0.15 * median)
    crops, aspects = [], []
    for i, (top, bottom) in enumerate(merged):
        cols = np.where(ink[top:bottom].any(0))[0]
        aspects.append((cols[-1] - cols[0] + 1) / (bottom - top))
        # The margin never takes in a neighbouring line: a sliver of the next line's tops reads
        # as extra syllables (늑대에 대히히 for 늑대에, in a bubble whose lines nearly touch).
        # Where a neighbour cuts the margin short, the rest of it is white.
        upper = max(0, top - pad, merged[i - 1][1] if CLAMP_MARGIN and i else 0)
        lower = min(h, bottom + pad, merged[i + 1][0] if CLAMP_MARGIN and i + 1 < len(merged) else h)
        crop = image.crop((max(0, cols[0] - pad), upper, min(w, cols[-1] + 1 + pad), lower))
        if CLAMP_MARGIN:
            above, below = max(0, top - pad) - upper, lower - min(h, bottom + pad)
            if above < 0 or below < 0:
                crop = ImageOps.expand(crop, (0, -min(above, 0), 0, -min(below, 0)), fill="white")
        crops.append(crop)
    dialogue = (all(0.6 * median <= x <= 1.6 * median for x in heights)
                and sum(a >= 1.8 for a in aspects) >= len(aspects) - 1 and max(aspects) >= 2.5)
    return crops, bool(dialogue)


def _swaps(text):
    """Every text that differs from `text` by one jamo of one Hangul syllable: (index, syllable, text)."""
    out = []
    for i, ch in enumerate(text):
        o = ord(ch) - 0xAC00
        if not 0 <= o < 11172:
            continue
        a, v, f = o // 588, (o % 588) // 28, o % 28
        alts = ({chr(0xAC00 + x * 588 + v * 28 + f) for x in range(19)}
                | {chr(0xAC00 + a * 588 + x * 28 + f) for x in range(21)}
                | {chr(0xAC00 + a * 588 + v * 28 + x) for x in range(28)})
        alts.discard(ch)
        out += [(i, c, text[:i] + c + text[i + 1:]) for c in sorted(alts)]
    return out


@torch.no_grad()
def loglik(model, processor, tokenizer, image, texts, device, chunk=512):
    """Log-likelihood of each text as the reading of one image, the image encoded once."""
    dec = model.decoder
    rope = __import__(type(model).__module__, fromlist=["compute_batch_2d_mrope_freqs"]).compute_batch_2d_mrope_freqs
    dtype = next(model.parameters()).dtype
    inputs = processor(images=[image], max_num_patches=512, return_tensors="pt")
    pixels = {k: v.to(device, dtype) if v.is_floating_point() else v.to(device) for k, v in inputs.items()}
    on_gpu = torch.device(device).type == "cuda"
    with torch.autocast(device_type=torch.device(device).type, dtype=torch.float16, enabled=on_gpu):
        vision = model.vision_encoder(**pixels).last_hidden_state
        embeddings, shapes = dec.projector(vision, pixels["spatial_shapes"])
    pad = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else tokenizer.eos_token_id
    scores = []
    for start in range(0, len(texts), chunk):
        part = texts[start:start + chunk]
        ids = [tokenizer.encode(t, add_special_tokens=False) for t in part]
        n = max(len(x) for x in ids) + 1
        inp = torch.full((len(part), n), pad, dtype=torch.long)
        tgt = torch.full((len(part), n), -100, dtype=torch.long)
        for j, x in enumerate(ids):
            inp[j, :len(x) + 1] = torch.tensor([tokenizer.bos_token_id] + x)
            tgt[j, :len(x) + 1] = torch.tensor(x + [tokenizer.eos_token_id])
        inp, tgt = inp.to(device), tgt.to(device)
        with torch.autocast(device_type=torch.device(device).type, dtype=torch.float16, enabled=on_gpu):
            m = embeddings.size(1)
            x = torch.cat([embeddings.expand(len(part), -1, -1), dec.token_embeddings(inp)], 1)
            cos_sin = rope(shapes.expand(len(part), -1), m, n, d_head=64, device=x.device)
            attn = dec.generate_block_causal_mask(m, n, x.device)
            for layer in dec.layers:
                x = layer(x, mask=attn, cos_sin=cos_sin, cache_seqlens=0)
            logits = dec.output_head(dec.final_norm(x[:, m:])).float()
        lp = torch.log_softmax(logits, -1).gather(-1, tgt.clamp(min=0).unsqueeze(-1)).squeeze(-1)
        scores += (lp * (tgt != -100)).sum(1).tolist()
    return scores


class FontCheck:
    """Second look at one text line in the series' own font (render and compare).

    The reader's look-alike slips (정/적, 설/실) are single jamo. For a line it read, every
    one-jamo change the reader itself finds nearly as likely is drawn in the lettering
    font and matched against the crop where that syllable sits. A syllable is replaced
    only when its own glyph matches well (the position is right), the alternative matches
    clearly better, and it is the best alternative there. Hand-drawn sound effects match
    no font glyph well, so they are left alone.
    """

    def __init__(self, model, processor, tokenizer, fonts, device, min_own=0.7, margin=0.05, max_drop=4.0, top=6):
        from PIL import ImageFont
        self.model, self.processor, self.tokenizer, self.device = model, processor, tokenizer, device
        self.fonts = [str(f) for f in fonts]
        self.min_own, self.margin, self.max_drop, self.top = min_own, margin, max_drop, top
        self._font = lambda path, size: ImageFont.truetype(path, size)
        self._glyphs, self._layouts = {}, {}

    def _glyph(self, ch, path, size):
        from PIL import Image, ImageDraw
        key = (ch, path, size)
        if key not in self._glyphs:
            im = Image.new("L", (size * 2, size * 2), 255)
            ImageDraw.Draw(im).text((size // 3, size // 3), ch, font=self._font(path, size), fill=0)
            box = im.point(lambda v: 255 - v).getbbox()
            self._glyphs[key] = im.crop(box) if box else im
        return self._glyphs[key]

    def _layout(self, text, path):
        from PIL import Image, ImageDraw
        key = (text, path)
        if key not in self._layouts:
            font = self._font(path, 100)
            im = Image.new("L", (int(font.getlength(text)) + 100, 200), 255)
            ImageDraw.Draw(im).text((20, 20), text, font=font, fill=0)
            self._layouts[key] = (im.point(lambda v: 255 - v).getbbox(), [20 + font.getlength(text[:i]) for i in range(len(text) + 1)])
        return self._layouts[key]

    @staticmethod
    def _ink(image, blur):
        import torch.nn.functional as F
        t = torch.from_numpy((np.asarray(image.convert("L"), dtype=np.float32) < 150).astype(np.float32))[None, None]
        r = max(1, int(blur * 2))
        k = torch.exp(-torch.arange(-r, r + 1).float() ** 2 / (2 * blur ** 2))
        k = k / k.sum()
        t = F.conv2d(F.pad(t, (r, r, 0, 0), mode="replicate"), k.view(1, 1, 1, -1))
        return F.conv2d(F.pad(t, (0, 0, r, r), mode="replicate"), k.view(1, 1, -1, 1))

    @staticmethod
    def _ncc(window, template):
        """Best normalized cross-correlation of a template inside a window (CPU: MIOpen will not build these)."""
        import torch.nn.functional as F
        if template.shape[-1] > window.shape[-1] or template.shape[-2] > window.shape[-2]:
            return -1.0
        t0 = template - template.mean()
        norm = t0.norm()
        if norm < 1e-6:
            return -1.0
        ones = torch.ones_like(template)
        n = template.numel()
        s1, s2 = F.conv2d(window, ones), F.conv2d(window * window, ones)
        den = torch.sqrt((s2 - s1 * s1 / n).clamp(min=1e-6))
        return float((F.conv2d(window, t0 / norm) / den).max())

    def _score(self, crop, text, k, candidate, path, ink_box):
        from PIL import Image
        cx0, cy0, cx1, cy1 = ink_box
        box, xs = self._layout(text, path)
        if not box:
            return -1.0
        sx = (cx1 - cx0) / max(1, box[2] - box[0])
        sy = (cy1 - cy0) / max(1, box[3] - box[1])
        centre = cx0 + ((xs[k] + xs[k + 1]) / 2 - box[0]) * sx
        advance = (xs[k + 1] - xs[k]) * sx
        blur = max(0.8, (cy1 - cy0) / 30)
        templates = [self._glyph(candidate, path, max(8, int(round(100 * sy * m)))) for m in (0.85, 0.95, 1.05, 1.15)]
        half = max(1.1 * advance, 0.65 * max(t.width for t in templates))
        pad = max(0.2 * (cy1 - cy0), 0.6 * max(t.height for t in templates) - 0.5 * (cy1 - cy0))
        left, top = int(round(centre - half)), int(round(cy0 - pad))
        window = Image.new("RGB", (int(round(centre + half)) - left, int(round(cy1 + pad)) - top), "white")
        window.paste(crop, (-left, -top))
        w = self._ink(window, blur)
        return max(self._ncc(w, self._ink(t, blur)) for t in templates)

    def __call__(self, crop, text):
        if not self.fonts or not text or not HANGUL.search(text):
            return text
        ink = np.asarray(crop.convert("L")) < 150
        ys, xs = np.where(ink)
        if len(xs) == 0:
            return text
        ink_box = (xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)
        candidates = _swaps(text)
        scores = loglik(self.model, self.processor, self.tokenizer, crop, [text] + [c[2] for c in candidates], self.device)
        own_ll = scores[0]
        likely = sorted(zip(candidates, scores[1:]), key=lambda pair: -pair[1])[:self.top]
        best = {}  # position -> (alt score, syllable)
        own_scores = {}
        for (k, syllable, _), ll in likely:
            if ll - own_ll < -self.max_drop:
                continue
            if k not in own_scores:
                own_scores[k] = max(self._score(crop, text, k, text[k], f, ink_box) for f in self.fonts)
            if own_scores[k] < self.min_own:
                continue
            alt = max(self._score(crop, text, k, syllable, f, ink_box) for f in self.fonts)
            if alt >= own_scores[k] + self.margin and alt > best.get(k, (-2, None))[0]:
                best[k] = (alt, syllable)
        if not best:
            return text
        chars = list(text)
        for k, (_, syllable) in best.items():
            chars[k] = syllable
        return "".join(chars)


def confidence(model, processor, tokenizer, image, text, device):
    """Mean log-likelihood per token of `text` (plus end of text) as the reading of the whole crop.

    A font reader's misreads are mostly its least confident readings, so a low value marks a
    reading worth a second look.
    """
    n = len(tokenizer.encode(text or "", add_special_tokens=False)) + 1
    return float(loglik(model, processor, tokenizer, image, [text or ""], device)[0]) / n


def _syllables(text):
    return "".join(HANGUL.findall(text or ""))


def phantom_tail(text, padded):
    """`padded` (a read of the crop with a white margin) is `text` minus its last syllable.

    A stroke at the crop's edge (a speed line, a bit of bubble outline) can read as one more
    syllable after a short sound effect: 덜 read as 덜른, 빠 as 빠나. With a margin added the
    reader no longer sees the stroke as text, so it drops the extra syllable and changes
    nothing else. A syllable that repeats the one before it (퍽 퍽, 하하) is real lettering.
    """
    a, b = _syllables(text), _syllables(padded)
    return 2 <= len(a) <= 3 and b == a[:-1] and a[-1] != a[-2]


def read_images(model, processor, tokenizer, images, device, mask=None, lines=False, batch=24, max_new_tokens=256,
                check=None, edge_retry=False):
    """Read crops; with `lines`, dialogue bubbles are read a line at a time.

    `check` (a FontCheck) takes a second look at every single text line: each line of a
    split bubble, and crops that hold one line to begin with. `edge_retry` reads short
    results again with a white margin and keeps that read when it only drops a phantom
    final syllable (see `phantom_tail`).
    """
    dtype = next(model.parameters()).dtype

    def run(crops):
        texts = []
        for start in range(0, len(crops), batch):
            inputs = processor(images=crops[start:start + batch], max_num_patches=512, return_tensors="pt")
            pixels = {k: v.to(device, dtype) if v.is_floating_point() else v.to(device) for k, v in inputs.items()}
            texts += greedy(model, pixels, tokenizer, mask, max_new_tokens)
        return texts

    images = [im.convert("RGB") for im in images]
    whole = run(images)
    if not lines and check is None:
        return whole
    cuts = [split_lines(im) for im in images]
    queue = [(i, crop) for i, (crops, dialogue) in enumerate(cuts) if lines and dialogue for crop in crops]
    parts = run([crop for _, crop in queue]) if queue else []
    joined = {}
    for (i, crop), text in zip(queue, parts):
        joined.setdefault(i, []).append((crop, text))
    out = []
    for i, text in enumerate(whole):
        pieces = joined.get(i)
        # Every line must read as text with Hangul in it; otherwise the split was wrong.
        if pieces and all(p and HANGUL.search(p) and LINE_TEXT.match(p) for _, p in pieces):
            out.append(" ".join(check(crop, p) if check else p for crop, p in pieces))
        elif check and len(cuts[i][0]) == 1:
            out.append(check(images[i], text))
        else:
            out.append(text)
    if edge_retry:
        short = [i for i, text in enumerate(out) if 2 <= len(_syllables(text)) <= 3]
        if short:
            padded = run([ImageOps.expand(images[i], int(max(images[i].size) * 0.15), fill="white") for i in short])
            for i, text in zip(short, padded):
                if phantom_tail(out[i], text):
                    out[i] = text
    return out
