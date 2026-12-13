"""Font reader data and scoring: rendering, glyph filtering, label screening.

Runs in .venv-workflow (PIL, numpy). Rendering tests use a system Noto Sans CJK font and
skip when it is missing; the series fonts a real run uses are never committed. The
training smoke test needs the Nova weights and .venv-review, so it only runs when
KOMATOSE_SLOW_TESTS=1.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ocr"))

import font_reader_data as data  # noqa: E402
import font_reader_train as train  # noqa: E402

NOTO = next((p for p in [
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
] if Path(p).is_file()), None)
NOVA = ROOT / "data/models/review/hayai-ocr-v2.5-nova"


class TextTests(unittest.TestCase):
    def test_vowel_swaps_make_near_miss_syllables(self):
        rng = random.Random(1)
        seen = {data.swap_vowel("게", rng) for _ in range(60)}
        self.assertLessEqual(seen, {"개", "거", "계", "겐", "겡"})
        self.assertIn("개", seen)
        self.assertIn("너", {data.swap_vowel("녀", rng) for _ in range(30)})
        self.assertIn("뮐", {data.swap_vowel("뭘", rng) for _ in range(30)})
        self.assertEqual(data.swap_vowel("A", rng), "A")

    def test_text_source_skips_held_out_lines_and_undrawable_text(self):
        covered = set("가나다라마바사 ") | {"!"}
        source = data.TextSource(["가나 다라!", "마바사", "가나다"], ["바사 가나"], ["마바사"], covered, random.Random(3))
        self.assertNotIn("마바사", source.series)
        for _ in range(200):
            text = source.sample()
            self.assertTrue(data.drawable(text, covered), text)
            self.assertNotEqual(text, "마바사")

    def test_wrap_breaks_only_at_spaces(self):
        class Font:
            def getlength(self, text):
                return len(text) * 10
        self.assertEqual(data.wrap("가나 다라 마바", Font(), 45), ["가나", "다라", "마바"])
        self.assertEqual(data.wrap("가나다라마바사", Font(), 30), ["가나다라마바사"])


@unittest.skipUnless(NOTO, "Noto Sans CJK is not installed")
class RenderTests(unittest.TestCase):
    def test_coverage_finds_hangul_and_rejects_private_use(self):
        covered = data.coverage(NOTO)
        self.assertIn("뭘", covered)
        self.assertIn("!", covered)
        self.assertNotIn("", covered)

    def test_generation_is_deterministic_and_labels_match_files(self):
        request = {"requestId": "t", "seed": 5, "count": 12, "fonts": [{"path": NOTO, "weight": 1}],
                   "texts": {"series": ["엄마도 물 속에 들어와!", "참방 참방", "얼마나 재밌는데!"], "other": ["다음 화에 계속"]},
                   "glyphPx": [18, 22], "upscaledShare": 0, "maskedShare": 0.5}
        outputs = []
        for _ in range(2):
            with tempfile.TemporaryDirectory() as directory:
                result = data.generate({**request, "out": directory}, lambda **_: None)
                self.assertEqual(result["count"], 12)
                rows = [json.loads(line) for line in open(Path(directory) / "labels.jsonl", encoding="utf-8")]
                for row in rows:
                    self.assertTrue((Path(directory) / row["image"]).is_file())
                    self.assertEqual(row["text"], data.normalize(row["text"]))
                outputs.append([(row["text"], row["masked"]) for row in rows])
        self.assertEqual(outputs[0], outputs[1])

    def test_finish_inverts_light_text_on_dark_like_the_app(self):
        from PIL import Image
        dark = Image.new("RGB", (40, 20), (20, 20, 20))
        mask = Image.new("L", (40, 20), 0)
        finished = data.finish(dark, mask, False, random.Random(1))
        self.assertGreater(sum(finished.convert("L").getdata()) / (40 * 20), 200)


class ScoringTests(unittest.TestCase):
    def test_scores_ignore_spacing_and_punctuation(self):
        result = train.score([("엄마도 물 속에 들어와!", "엄마도물속에들어와"), ("뭘", "뮐")])
        self.assertEqual(result["lines"], 2)
        self.assertEqual(result["exact"], 0.5)
        self.assertAlmostEqual(result["cer"], 1 / 10)  # one wrong of ten Hangul

    def test_misplaced_finds_labels_shifted_one_box(self):
        rows = [
            {"id": "a", "page": "p", "text": "이얏호!!!"},
            {"id": "b", "page": "p", "text": "다다다닷"},
            {"id": "c", "page": "p", "text": "엄마도 물 속에 들어와!"},
            {"id": "d", "page": "q", "text": "짬푸!!"},
        ]
        reads = ["다", "이얏호!!!!", "엄마도물 속에들어와!", "잠푸"]
        flagged = train.misplaced(rows, reads)
        self.assertEqual([f["id"] for f in flagged], ["b"])
        self.assertEqual(flagged[0]["matches"], "이얏호!!!")


class LineTests(unittest.TestCase):
    def test_a_margin_read_only_drops_a_phantom_final_syllable(self):
        from hayai_decode import phantom_tail
        self.assertTrue(phantom_tail("덜른", "덜"))
        self.assertTrue(phantom_tail("빠나!", "빠!"))
        self.assertFalse(phantom_tail("퍽 퍽", "퍽"))  # a repeat is real lettering
        self.assertFalse(phantom_tail("다다닷", "다다다"))  # a changed syllable is not a phantom
        self.assertFalse(phantom_tail("덜", ""))
        self.assertFalse(phantom_tail("그런데 말이야", "그런데 말이"))  # long lines keep their read

    def test_labels_split_across_lines_by_their_readings(self):
        pieces, worst = train.assign_lines("너무 피곤해서 오늘은 일찍 잘래", ["너무 피곤해서", "오늘은 일찍 잘래"])
        self.assertEqual(pieces, ["너무 피곤해서", "오늘은 일찍 잘래"])
        self.assertEqual(worst, 1.0)
        # A misread line still finds its words; a reading that skipped a word still cuts in the right place.
        pieces, worst = train.assign_lines("그래도 옛 정이 있으니까 죽이지만은 않을게.", ["그래도 옛 적이", "있으니까 죽이지만은", "않을게."])
        self.assertEqual(pieces, ["그래도 옛 정이", "있으니까 죽이지만은", "않을게."])
        self.assertGreater(worst, 0.7)
        # One word wrapped over two lines splits between syllables.
        pieces, _ = train.assign_lines("으아아아아아악", ["으아아아", "아아악"])
        self.assertEqual(pieces, ["으아아아", "아아악"])
        # Lines that do not fit the label at all score low and are dropped by the trainer.
        _, worst = train.assign_lines("참방 참방", ["다음 화에", "계속"])
        self.assertLess(worst, 0.5)

    @unittest.skipUnless(NOTO, "Noto Sans CJK not installed")
    def test_dialogue_splits_into_lines_and_sound_effects_stay_whole(self):
        from PIL import Image, ImageDraw, ImageFont
        import hayai_decode
        font = ImageFont.truetype(NOTO, 28)
        dialogue = Image.new("RGB", (360, 130), "white")
        draw = ImageDraw.Draw(dialogue)
        draw.text((20, 15), "그래도 너와 웃으며", font=font, fill="black")
        draw.text((40, 70), "함께 놀았던 옛 정이", font=font, fill="black")
        crops, is_dialogue = hayai_decode.split_lines(dialogue)
        self.assertTrue(is_dialogue)
        self.assertEqual(len(crops), 2)
        self.assertGreater(crops[0].width, 2.5 * crops[0].height)
        big = Image.new("RGB", (220, 220), "white")
        ImageDraw.Draw(big).text((20, 10), "쿵", font=ImageFont.truetype(NOTO, 170), fill="black")
        crops, is_dialogue = hayai_decode.split_lines(big)
        self.assertFalse(is_dialogue)

    @unittest.skipUnless(NOTO, "Noto Sans CJK not installed")
    def test_a_line_crop_never_takes_in_its_neighbour(self):
        from PIL import Image, ImageDraw, ImageFont
        import numpy as np
        import hayai_decode
        font = ImageFont.truetype(NOTO, 28)
        tight = Image.new("RGB", (360, 90), "white")
        draw = ImageDraw.Draw(tight)
        draw.text((20, 4), "그래도 너와 웃으며", font=font, fill="black")
        draw.text((20, 34), "함께 놀았던 옛 정이", font=font, fill="black")  # nearly touching
        crops, is_dialogue = hayai_decode.split_lines(tight)
        self.assertTrue(is_dialogue)
        self.assertEqual(len(crops), 2)
        for crop in crops:
            ink = (np.asarray(crop.convert("L")) < 128).any(1)
            rows = np.where(ink)[0]
            # One band of ink with a white margin above and below: no sliver of the other line.
            self.assertTrue(ink[rows[0]:rows[-1] + 1].all() or (~ink[rows[0]:rows[-1] + 1]).sum() < 6)
            self.assertGreater(rows[0], 0)
            self.assertLess(rows[-1], crop.height - 1)

    @unittest.skipUnless(NOTO, "Noto Sans CJK not installed")
    def test_font_check_prefers_the_glyph_that_is_on_the_page(self):
        from PIL import Image, ImageDraw, ImageFont
        import numpy as np
        import hayai_decode
        line = Image.new("RGB", (330, 60), "white")
        ImageDraw.Draw(line).text((12, 8), "그래도 옛 정이 있었는데", font=ImageFont.truetype(NOTO, 30), fill="black")
        check = hayai_decode.FontCheck(None, None, None, [NOTO], "cpu")
        ys, xs = np.where(np.asarray(line.convert("L")) < 150)
        box = (xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)
        text = "그래도 옛 적이 있었는데"  # what the reader wrote
        k = text.index("적")
        on_page = check._score(line, text, k, "정", NOTO, box)
        for wrong in ("적", "점", "젓"):
            self.assertGreater(on_page, check._score(line, text, k, wrong, NOTO, box) + 0.03, wrong)
        self.assertGreater(on_page, 0.8)
        # Single-jamo swaps: initial, vowel and final changes of one syllable, nothing else.
        swaps = {c for _, c, _ in hayai_decode._swaps("정")}
        self.assertTrue({"적", "청", "중", "저"} <= swaps)
        self.assertEqual(len(swaps), 18 + 20 + 27)

    @unittest.skipUnless((NOVA / "tokenizer.json").is_file(), "Nova tokenizer not installed")
    def test_script_mask_bans_kana_ideographs_and_loose_jamo_but_not_hangul(self):
        from transformers import PreTrainedTokenizerFast
        import hayai_decode
        tok = PreTrainedTokenizerFast.from_pretrained(str(NOVA))
        mask = hayai_decode.ScriptMask(tok, latin=False)
        ids = lambda text: tok.encode(text, add_special_tokens=False)
        for text in ["짝 퍽 쿵", "...!!??", "ㅋㅋ", "…", "~", "60"]:
            self.assertFalse(any(mask.banned[i] for i in ids(text)), text)
        for text in ["漢字", "ᄀ", "Hello"]:
            self.assertTrue(any(mask.banned[i] for i in ids(text)), text)
        # Kana: either a token holds the whole character, or its lead byte ends a token and the next is banned after it.
        for text in ["ス", "ト", "う"]:
            pieces = ids(text)
            whole = any(mask.banned[i] for i in pieces)
            split = any(mask.ends_e3[a] and mask.after_e3[b] for a, b in zip(pieces, pieces[1:]))
            self.assertTrue(whole or split, text)
        self.assertFalse(any(ScriptMaskLatin(tok).banned[i] for i in ids("OK TV")))


def ScriptMaskLatin(tok):
    import hayai_decode
    return hayai_decode.ScriptMask(tok, latin=True)


@unittest.skipUnless(os.environ.get("KOMATOSE_SLOW_TESTS") == "1" and (NOVA / "model.safetensors").is_file(),
                     "set KOMATOSE_SLOW_TESTS=1 with Nova installed")
class TrainingSmokeTest(unittest.TestCase):
    def test_two_cpu_steps_save_a_loadable_reader(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data.generate({"out": str(root / "syn"), "seed": 2, "count": 8, "fonts": [{"path": NOTO, "weight": 1}],
                           "texts": {"series": ["참방 참방", "다음 화에 계속"], "other": []}, "glyphPx": [22],
                           "upscaledShare": 0, "maskedShare": 0}, lambda **_: None)
            syn = {"labels": str(root / "syn/labels.jsonl"), "root": str(root / "syn")}
            request = {"requestId": "smoke", "base": str(NOVA), "out": str(root / "reader-smoke"),
                       "train": [{**syn, "repeat": 1}], "val": syn, "test": syn, "batch": 4, "maxSteps": 2,
                       "evalEvery": 2, "device": "cpu", "workers": 0, "screen": False}
            result = subprocess.run([str(ROOT / ".venv-review/bin/python"), str(ROOT / "ocr/font_reader_train.py")],
                                    input=json.dumps(request) + "\n", capture_output=True, text=True, timeout=900)
            final = json.loads(result.stdout.strip().splitlines()[-1])
            self.assertTrue(final["ok"], result.stderr[-2000:])
            self.assertEqual(final["output"]["steps"], 2)
            marker = json.loads((root / "reader-smoke/komatose-reader.json").read_text())
            self.assertEqual(marker["arch"], "nova")
            self.assertIn("tuned", final["output"]["test"])


if __name__ == "__main__":
    unittest.main()
