"""Regression crops from the four uncleaned geometry evaluation pages."""
import importlib.util
import json
import pathlib
import unittest
import cv2
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('workflow', ROOT / 'ocr/workflow.py')
workflow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workflow)


class Geometry(unittest.TestCase):
    def test_closed_wavy_balloon_keeps_its_concave_outline(self):
        img = np.full((400, 400, 3), 255, np.uint8)
        angles = np.arange(16) * np.pi / 8
        radii = np.tile([150, 116], 8)
        points = np.column_stack((np.cos(angles), np.sin(angles)))
        vertices = np.rint(200 + points * radii[:, None]).astype(np.int32)
        cv2.polylines(img, [vertices], True, (0, 0, 0), 3)
        result = workflow.geometry(img, dict(kind="bubble", box=[.35, .4, .3, .2]))
        contour = np.array([[p["x"], p["y"]] for p in result["polygon"]], np.float32)
        self.assertGreaterEqual(len(contour), 16)
        self.assertLess(cv2.contourArea(contour), .88 * cv2.contourArea(cv2.convexHull(contour)))


    def test_page16_joined_bubbles_have_separate_polygons(self):
        cases = json.loads((ROOT / 'tests/fixtures/geometry/page16.json').read_text())
        for case in cases:
            with self.subTest(case=case['name']):
                img = cv2.imread(str(ROOT / case['image']))
                self.assertIsNotNone(img, 'licensed page 16 fixture must be present')
                H, W = img.shape[:2]
                boxes = [[r['box'][0] / W, r['box'][1] / H,
                          (r['box'][2] - r['box'][0]) / W,
                          (r['box'][3] - r['box'][1]) / H]
                         for r in case['outputs']['rtdetr'] if r['cls'] == 'text_bubble']
                self.assertEqual(len(boxes), 2)
                results = workflow.run({'cmd': 'geometry-batch', 'path': str(ROOT / case['image']),
                                        'method': 'opencv', 'regions': [
                                            {'box': box, 'kind': 'bubble'} for box in boxes]})['regions']
                masks = []
                centers = [(int((b[0] + b[2] / 2) * W), int((b[1] + b[3] / 2) * H)) for b in boxes]
                for i, result in enumerate(results):
                    self.assertTrue(result['split'])
                    self.assertGreaterEqual(len(result['polygon']), 6)
                    mask = np.zeros((H, W), np.uint8)
                    points = np.array([[round(p['x'] * W), round(p['y'] * H)]
                                       for p in result['polygon']], np.int32)
                    cv2.fillPoly(mask, [points], 255)
                    own, other = centers[i], centers[1 - i]
                    self.assertGreater(mask[own[1], own[0]], 0)
                    self.assertEqual(mask[other[1], other[0]], 0)
                    self.assertGreater(np.count_nonzero(mask), boxes[i][2] * W * boxes[i][3] * H)
                    masks.append(mask)
                self.assertEqual(np.count_nonzero(masks[0] & masks[1]), 0)

    def test_real_enclosures_and_artwork(self):
        fixtures = ROOT / 'tests/fixtures/geometry'
        cases = json.loads((fixtures / 'cases.json').read_text())
        missing = [case['name'] for case in cases if not (fixtures / (case['name'] + '.png')).is_file()]
        if missing:
            self.skipTest('private geometry crops are not present: ' + ', '.join(missing))
        for case in cases:
            img = cv2.imread(str(fixtures / (case['name'] + '.png')))
            for i, box in enumerate(case['boxes']):
                with self.subTest(case=case['name'], region=i):
                    result = workflow.geometry(img, {'box': box, 'neighbors':
                        [b for j, b in enumerate(case['boxes']) if i != j]})
                    self.assertEqual(bool(result['polygon']), case['found'])
                    if result['polygon']:
                        self.assertGreater(result['confidence'], 0)
                        self.assertTrue(all(0 <= p['x'] <= 1 and 0 <= p['y'] <= 1 for p in result['polygon']))

    def test_free_text_does_not_take_an_enclosing_phone_or_panel(self):
        img = np.full((300, 400, 3), 255, np.uint8)
        cv2.rectangle(img, (40, 40), (360, 260), (0, 0, 0), 4)
        result = workflow.geometry(img, {'box': [.3, .3, .4, .4], 'kind': 'free'})
        self.assertEqual(result['polygon'], [])
        self.assertEqual(result['confidence'], 0)

    def test_caption_box_inside_or_around_the_region(self):
        img = np.full((400, 500, 3), 255, np.uint8)
        cv2.rectangle(img, (40, 30), (260, 190), (0, 0, 0), 3)
        # Text sitting inside the frame: the stroke is in the expanded margin.
        tight = workflow.geometry(img, {'box': [80 / 500, 60 / 400, 140 / 500, 90 / 400], 'kind': 'free'})
        self.assertTrue(tight.get('boxed'))
        self.assertEqual(len(tight['polygon']), 4)
        self.assertGreater(tight['confidence'], 0)
        # Detector box already contains the frame.
        loose = workflow.geometry(img, {'box': [20 / 500, 10 / 400, 270 / 500, 210 / 400], 'kind': 'free'})
        self.assertTrue(loose.get('boxed'))
        self.assertEqual(len(loose['polygon']), 4)

    def test_oval_and_filled_black_are_not_caption_boxes(self):
        oval = np.full((300, 300, 3), 255, np.uint8)
        cv2.ellipse(oval, (150, 150), (90, 55), 0, 0, 360, (0, 0, 0), 3)
        result = workflow.geometry(oval, {'box': [80 / 300, 110 / 300, 140 / 300, 80 / 300], 'kind': 'free'})
        self.assertEqual(result['polygon'], [])
        filled = np.full((200, 200, 3), 255, np.uint8)
        cv2.rectangle(filled, (30, 30), (160, 140), (0, 0, 0), -1)
        result = workflow.geometry(filled, {'box': [50 / 200, 50 / 200, 80 / 200, 50 / 200], 'kind': 'bubble'})
        self.assertFalse(result.get('boxed', False))

    def test_solid_black_balloons_fit_their_silhouette(self):
        """White lettering on a black balloon: the balloon is the ink, not artwork inside it."""
        for name, bg, outline, text in [
            ('white page', 255, None, 'WHAT?!'),
            ('grey page', 150, None, 'WHAT?!'),
            ('white outline', 150, (255, 255, 255), 'WHAT?!'),
            ('heavy lettering', 255, None, "OH NO, DON'T!"),
        ]:
            with self.subTest(name):
                img = np.full((500, 600, 3), bg, np.uint8)
                cv2.rectangle(img, (0, 420), (600, 500), (90, 90, 90), -1)
                cv2.ellipse(img, (300, 220), (170, 110), 0, 0, 360, (0, 0, 0), -1)
                if outline is not None:
                    cv2.ellipse(img, (300, 220), (170, 110), 0, 0, 360, outline, 4)
                (tw, th), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_DUPLEX, 1.4, 3)
                org = (300 - tw // 2, 220 + th // 2)
                cv2.putText(img, text, org, cv2.FONT_HERSHEY_DUPLEX, 1.4, (255, 255, 255), 3, cv2.LINE_AA)
                box = [(org[0] - 10) / 600, (org[1] - th - 10) / 500, (tw + 20) / 600, (th + 20) / 500]
                result = workflow.geometry(img, {'box': box, 'kind': 'bubble', 'method': 'opencv'})
                self.assertGreaterEqual(len(result['polygon']), 3, result.get('message'))
                found = np.zeros((500, 600), np.uint8)
                cv2.fillPoly(found, [np.array([[p['x'] * 600, p['y'] * 500] for p in result['polygon']], np.int32)], 255)
                truth = np.zeros((500, 600), np.uint8)
                cv2.ellipse(truth, (300, 220), (170, 110), 0, 0, 360, 255, -1)
                iou = np.count_nonzero(found & truth) / np.count_nonzero(found | truth)
                self.assertGreater(iou, .9)

    def test_manhwa_caption_boxes(self):
        pages = json.loads((ROOT / 'fixtures/manhwa-pages/gold.json').read_text())
        expect = {
            '003-mood': True, '003-worry': True, '007-stairs': True,
            '003-rumour': False, '004-listen': False, '007-message': False, '008-silence': False,
        }
        by_id = {}
        for page in pages:
            img = cv2.imread(str(ROOT / page['file']))
            self.assertIsNotNone(img, page['file'])
            height, width = img.shape[:2]
            for line in page['lines']:
                if line['id'] not in expect:
                    continue
                x0, y0, x1, y1 = line['boxes'][0]
                result = workflow.geometry(img, {'box': [
                    x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height,
                ], 'kind': 'free'})
                by_id[line['id']] = bool(result.get('boxed'))
                if expect[line['id']]:
                    self.assertGreaterEqual(len(result['polygon']), 4, line['id'])
        self.assertEqual(by_id, expect)

    def test_free_text_rectangle_is_not_split_by_overlapping_regions(self):
        points = [{'x': .1, 'y': .1}, {'x': .9, 'y': .1}, {'x': .9, 'y': .9}, {'x': .1, 'y': .9}]
        result = workflow.geometry(np.full((100, 100, 3), 255, np.uint8), {
            'kind': 'free', 'method': 'split', 'polygon': points,
            'box': [.1, .1, .8, .8], 'neighbors': [[.5, .5, .2, .2]]})
        self.assertEqual(result['polygon'], points)
        self.assertFalse(result['split'])

    def test_nested_duplicate_detection_does_not_split_its_bubble(self):
        import tempfile
        img = np.full((400, 400, 3), 90, np.uint8)
        cv2.ellipse(img, (200, 200), (110, 150), 0, 0, 360, (255, 255, 255), -1)
        cv2.ellipse(img, (200, 200), (110, 150), 0, 0, 360, (0, 0, 0), 3)
        for y in range(130, 280, 30):
            cv2.rectangle(img, (175, y), (195, y + 20), (0, 0, 0), -1)
            cv2.rectangle(img, (215, y), (235, y + 20), (0, 0, 0), -1)
        bubble = [160 / 400, 120 / 400, 90 / 400, 170 / 400]
        # A second detector's box around one column, centred off the bubble's centre.
        column = [210 / 400, 125 / 400, 30 / 400, 160 / 400]
        with tempfile.TemporaryDirectory() as tmp:
            path = str(pathlib.Path(tmp) / 'page.png')
            cv2.imwrite(path, img)
            result = workflow.run({'cmd': 'geometry-batch', 'path': path, 'method': 'opencv',
                                   'regions': [{'box': bubble, 'kind': 'bubble'},
                                               {'box': column, 'kind': 'free'}]})['regions'][0]
        self.assertFalse(result['split'])
        xs = [p['x'] * 400 for p in result['polygon']]
        self.assertLess(min(xs), 100)
        self.assertGreater(max(xs), 300)

if __name__ == '__main__':
    unittest.main()
