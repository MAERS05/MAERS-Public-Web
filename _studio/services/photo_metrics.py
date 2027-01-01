"""在归一化的 sRGB 原图上计算明暗、冷暖和主色。"""

from io import BytesIO

import numpy as np
from PIL import ImageCms

try:
    from ._photo_metrics import measure as _measure_rust
except ModuleNotFoundError:
    _measure_rust = None


_SRGB = np.arange(256, dtype=np.float32) / 255
_LINEAR = np.where(_SRGB <= 0.04045, _SRGB / 12.92, ((_SRGB + 0.055) / 1.055) ** 2.4)
_LINEAR_VALUES = _LINEAR.tolist()

# 按 OKLCH 角度分区，品红横跨 360°。
_HUES = (8, 40, 83, 114, 170, 224, 284, 320)
_COLORS = ('红', '橙', '黄', '绿', '青', '蓝', '紫', '品红', '黑', '灰', '白')
TAG_GROUPS = {
    '明暗': ('高亮', '亮', '中', '暗', '深暗'),
    '色温': ('暖', '温', '平', '清', '冷'),
    '色彩': _COLORS,
}


def _lightness(r, g, b):
    """相对 D65 白点的 CIE L*，范围 0–100。"""
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    return np.where(y > 216 / 24389, 116 * np.cbrt(y) - 16, (24389 / 27) * y)


def _oklch(r, g, b):
    # 线性 sRGB → LMS → OKLab → OKLCH，D65。https://www.w3.org/TR/css-color-4/#color-conversion-code
    long = np.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    medium = np.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    short = np.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    light = 0.2104542553 * long + 0.7936177850 * medium - 0.0040720468 * short
    a = 1.9779984951 * long - 2.4285922050 * medium + 0.4505937099 * short
    b = 0.0259040371 * long + 0.7827717662 * medium - 0.8086757660 * short
    return light, np.hypot(a, b), np.degrees(np.arctan2(b, a)) % 360


def _brightness(mean, bright, dark, whites):
    # 同时限制暗部。雪景等有大面积极亮细节的照片可适当放宽亮部要求。
    if dark <= 15 and (bright >= 65 or (bright >= 55 and whites >= 20)):
        return '高亮'
    return '深暗' if mean < 21 else '暗' if mean < 41 else '中' if mean < 60 else '亮'


def _warmth_votes(chroma, hue):
    # 视觉冷暖，按色相连续过渡。绿色、品红附近趋于中性，低色度减权。
    direction = np.interp(hue, (0, 30, 60, 90, 110, 123, 140, 165, 195, 240, 270, 305, 330, 360),
                          (0.45, 1, 1, 0.9, 0.5, 0.12, 0, -0.35, -0.8, -1, -1, -0.35, 0, 0.45))
    return direction * np.clip((chroma - 0.012) / (0.095 - 0.012), 0, 1)


def _warmth(score):
    if abs(score) <= 0.08:
        return '平'
    if abs(score) >= 0.28:
        return '暖' if score > 0 else '冷'
    return '温' if score > 0 else '清'


def _color_counts(light, chroma, hue):
    # 暗部降低中性色门槛。每个像素只计一次，色度不改变面积权重。
    threshold = np.clip(0.055 * light, 0.003, 0.024)
    neutral = np.where(light < 0.25, 8, np.where(light >= 0.89, 10, 9))
    color = (np.searchsorted(_HUES, hue, side='right') - 1) % len(_HUES)
    return np.bincount(np.where(chroma < threshold, neutral, color).ravel(), minlength=len(_COLORS))


def _measure_numpy(strip, brightness, warmth, color):
    """未编译扩展时使用原有的 NumPy 计算。"""
    channels = _LINEAR[np.asarray(strip)].transpose(2, 0, 1)
    levels = (0., 0, 0, 0)
    weights = (0., 0.)
    counts = np.zeros(len(_COLORS), dtype=np.int64)
    if brightness:
        lightness = _lightness(*channels)
        levels = (float(lightness.sum(dtype=np.float64)), np.count_nonzero(lightness >= 80),
                  np.count_nonzero(lightness < 35), np.count_nonzero(lightness >= 90))
    if warmth or color:
        light, chroma, hue = _oklch(*channels)
        if warmth:
            votes = _warmth_votes(chroma, hue)
            weights = (float(np.maximum(votes, 0).sum()), float(np.maximum(-votes, 0).sum()))
        if color:
            counts = _color_counts(light, chroma, hue)
    return levels, weights, counts


def measure(rgb, dimension='all'):
    """按 128 行分块统计全部像素，统一生成指标和标签。"""
    if dimension not in ('brightness', 'warmth', 'color', 'all'):
        raise ValueError('未知计算维度')
    brightness = dimension in ('brightness', 'all')
    warmth = dimension in ('warmth', 'all')
    color = dimension in ('color', 'all')
    width, height = rgb.size
    total = width * height
    light_sum = warm = cool = 0.0
    bright = dark = whites = 0
    counts = np.zeros(len(_COLORS), dtype=np.int64)
    for top in range(0, height, 128):
        with rgb.crop((0, top, width, min(top + 128, height))) as strip:
            if _measure_rust is not None and strip.mode == 'RGB':
                levels, weights, colors = _measure_rust(strip.tobytes(), _LINEAR_VALUES, brightness, warmth, color)
            else:
                levels, weights, colors = _measure_numpy(strip, brightness, warmth, color)
        light_sum += levels[0]
        bright += levels[1]
        dark += levels[2]
        whites += levels[3]
        warm += weights[0]
        cool += weights[1]
        counts += colors

    tags, metrics = {}, {}
    if brightness:
        mean = light_sum / total
        high, low, white = (100 * n / total for n in (bright, dark, whites))
        tags['明暗'] = _brightness(mean, high, low, white)
        metrics['明暗'] = dict(meanL=mean, brightPercent=high, darkPercent=low, above90Percent=white)
    if warmth:
        score = (warm - cool) / total
        tags['色温'] = _warmth(score)
        metrics['色温'] = dict(score=score, warmWeight=warm / total, coolWeight=cool / total)
    if color:
        first, second = np.argsort(-counts, kind='stable')[:2]
        tags['色彩'] = _COLORS[first]
        metrics['色彩'] = dict(percent=100 * int(counts[first]) / total, runnerUp=_COLORS[second],
                             margin=100 * int(counts[first] - counts[second]) / total)
    return metrics, tags


def analyze_image(image, dimension='all'):
    profile = image.info.get('icc_profile')
    if profile:
        try:
            rgb = ImageCms.profileToProfile(
                image, BytesIO(profile), ImageCms.createProfile('sRGB'), outputMode='RGB',
            )
        except ImageCms.PyCMSError:
            rgb = image.convert('RGB')
    else:
        rgb = image.convert('RGB')
    with rgb:
        metrics, primary = measure(rgb, dimension)
    tags = {group: [tag] for group, tag in primary.items()}
    color = metrics.get('色彩')
    if color and color['margin'] < 5:
        tags['色彩'].append(color['runnerUp'])
    return metrics, tags


def upload_tags(image, existing=(), *, private=False):
    from . import operation_status, photo_location, site_settings
    tags = list(existing)
    if len(tags) >= 100 or not site_settings.auto_tags_enabled():
        return tags, None
    location = photo_location.start_lookup(image, private)
    operation_status.update('正在计算照片的明暗、色温和色彩')
    _, calculated = analyze_image(image)
    given = set(existing)
    for group, suggestions in calculated.items():
        if given.isdisjoint(TAG_GROUPS[group]):
            tags.extend(suggestions[:100 - len(tags)])
    if location is not None:
        operation_status.update('正在查询照片拍摄地点')
        label = photo_location.finish_lookup(location)
        if label and label not in tags and len(tags) < 100:
            tags.append(label)
            return tags, label
    return tags, None


def imported_tag_groups(location):
    """合并云端上传后的编辑时，只保留本机导入自动计算的额外标签。"""
    groups = list(TAG_GROUPS.values())
    if location:
        groups.append((location,))
    return groups
