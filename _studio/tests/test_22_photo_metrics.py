"""用已知像素分布检查照片标签计算。"""

from pathlib import Path
from random import Random
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image

from tools.analyze_photo_tags import analyze_photo

from services import photo_metrics
from services.photo_metrics import measure


class Test22_PhotoMetrics(unittest.TestCase):
    @unittest.skipUnless(photo_metrics._measure_rust, '未编译 Rust 照片统计扩展')
    def test_rust_matches_numpy(self):
        # 该颜色的色相恰好落在 224° 分界线上。第二张图跨越多个条带和并行块。
        size = (257, 259)
        samples = (Image.new('RGB', (1, 1), (69, 201, 244)),
                   Image.frombytes('RGB', size, Random(42).randbytes(3 * size[0] * size[1])))
        for image in samples:
            with image:
                for dimension in ('brightness', 'warmth', 'color', 'all'):
                    with self.subTest(size=image.size, dimension=dimension):
                        with patch.object(photo_metrics, '_measure_rust', None):
                            expected, tags = measure(image, dimension)
                        actual, actual_tags = measure(image, dimension)
                        self.assertEqual(actual_tags, tags)
                        for group, fields in expected.items():
                            for key, value in fields.items():
                                if isinstance(value, str):
                                    self.assertEqual(actual[group][key], value)
                                else:
                                    self.assertAlmostEqual(actual[group][key], value, delta=1e-5)

    def test_independent_dimensions_match_combined_across_strips(self):
        rgb = Image.new('RGB', (2, 201), 'orange')
        rgb.paste('blue', (0, 0, 2, 100))
        metrics, tags = measure(rgb)
        for dimension, key in [('brightness', '明暗'), ('warmth', '色温'), ('color', '色彩')]:
            with self.subTest(dimension=dimension):
                self.assertEqual(measure(rgb, dimension), ({key: metrics[key]}, {key: tags[key]}))
        self.assertEqual(tags['色彩'], '橙')
        self.assertEqual(metrics['色彩']['runnerUp'], '蓝')
        self.assertAlmostEqual(metrics['色彩']['margin'], 100 / 201)

    def test_backlight_and_snow(self):
        scene = Image.new('RGB', (100, 1), '#dddddd')
        scene.paste('#191919', (0, 0, 46, 1))
        metrics, tags = measure(scene, 'brightness')
        self.assertEqual(metrics['明暗']['darkPercent'], 46)
        self.assertEqual(metrics['明暗']['brightPercent'], 54)
        self.assertEqual(tags['明暗'], '中')
        scene.paste('white', (0, 0, 23, 1))
        scene.paste('#999999', (23, 0, 54, 1))
        scene.paste('#222222', (54, 0, 67, 1))
        self.assertEqual(measure(scene, 'brightness')[1]['明暗'], '高亮')

    def test_neutral_pixels_and_dark_hues(self):
        for value, expected in [('black', '黑'), ('gray', '灰'), ('white', '白'),
                                ('#001536', '蓝'), ('#203825', '绿'), ('#ff0000', '红'),
                                ('#7733dd', '紫'), ('#ff00ff', '品红')]:
            with self.subTest(value=value):
                metrics, tags = measure(Image.new('RGB', (1, 1), value))
                self.assertEqual(tags['色彩'], expected)
                self.assertEqual(metrics['色彩']['percent'], 100)
                if expected in ('黑', '灰', '白'):
                    self.assertEqual(tags['色温'], '平')

    def test_warmth_weighting_and_neutral_area(self):
        for color, expected in [('lime', '平'), ('orange', '暖'), ('#001536', '冷')]:
            scene = Image.new('RGB', (10, 1), color)
            self.assertEqual(measure(scene, 'warmth')[1]['色温'], expected)
            scene.paste('gray', (2, 0, 10, 1))
            if expected != '平':
                self.assertEqual(measure(scene, 'warmth')[1]['色温'], '温' if expected == '暖' else '清')

    def test_readonly_comparison_separates_saved_tags(self):
        with TemporaryDirectory() as folder:
            file = Path(folder) / 'sample.png'
            Image.new('RGB', (1, 1), 'blue').save(file)
            photo = dict(id='1', name=file.name, path='photos/images/album/sample.png',
                         tags=['湖边', '中', '暖', '灰'])
            result = analyze_photo(photo, lambda _: file, dimension='color')
            self.assertEqual(result['currentTags'], {'色彩': ['灰']})
            self.assertEqual(result['recommendedTags'], {'色彩': ['蓝']})
            self.assertEqual(photo['tags'], ['湖边', '中', '暖', '灰'])
            self.assertEqual(set(analyze_photo(photo, lambda _: file)['recommendedTags']), {'明暗', '色温', '色彩'})

    def test_recommend_both_colors_only_below_five_percentage_points(self):
        with TemporaryDirectory() as folder:
            file = Path(folder) / 'sample.png'
            photo = dict(id='1', name=file.name, path='photos/images/album/sample.png')
            for orange, expected in [(100, ['橙', '蓝']), (104, ['橙', '蓝']), (105, ['橙'])]:
                with self.subTest(orange=orange):
                    with Image.new('RGB', (200, 1), 'blue') as rgb:
                        rgb.paste('orange', (0, 0, orange, 1))
                        rgb.save(file)
                    result = analyze_photo(photo, lambda _: file, dimension='color')
                    self.assertEqual(result['recommendedTags'], {'色彩': expected})
