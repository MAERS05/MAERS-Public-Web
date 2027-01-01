"""从公开类别的原图计算明暗、冷暖和主色，输出标签对照。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from importlib.util import find_spec
import json
from pathlib import Path
import sys

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def analyze_photo(photo, resolve_path, *, dimension='all'):
    from services.photo_metrics import TAG_GROUPS, analyze_image
    if not photo['path'].startswith('photos/images/'):
        raise ValueError(f"「{photo['name']}」的原图路径无效")
    filename = Path(resolve_path(photo['path']))
    before = filename.stat()
    with Image.open(filename) as original:
        measurements, recommended = analyze_image(original, dimension)

    after = filename.stat()
    if (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
        raise ValueError(f"「{photo['name']}」的原图在计算期间发生变化")

    current = {key: [tag for tag in photo.get('tags', []) if tag in TAG_GROUPS[key]] for key in recommended}
    return {
        'id': photo['id'],
        'name': photo['name'],
        'path': photo['path'],
        'hash': photo.get('hash', ''),
        'size': after.st_size,
        'mtime': after.st_mtime_ns,
        'currentTags': current,
        'recommendedTags': recommended,
        'metrics': measurements,
    }


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('category', help='公开照片类别的完整名称')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--color-only', dest='dimension', action='store_const', const='color', help='只计算主色')
    mode.add_argument('--dimension', '--trial', choices=('brightness', 'warmth', 'color', 'all'),
                      help='计算明暗、冷暖、主色或全部，默认计算全部')
    parser.set_defaults(dimension='all')
    args = parser.parse_args()
    if not find_spec('numpy'):
        parser.error('请先安装 _studio/requirements.txt 中的依赖')
    from services import photos, resource_categories

    matches = [category for category in resource_categories.read_categories('photos')['categories']
               if category['title'] == args.category and not category.get('group')]
    if len(matches) != 1:
        parser.error('需要唯一匹配的公开照片类别')
    category = matches[0]
    _, _, photo_rows = resource_categories._photo_rows()
    by_id = {photo['id']: photo for photo in photo_rows}
    if any(identity not in by_id for identity in category['items']):
        parser.error('类别引用了无法读取的公开照片')

    members = [by_id[identity] for identity in category['items']]
    with ThreadPoolExecutor(max_workers=2) as workers:
        analysis = list(workers.map(
            lambda photo: analyze_photo(photo, photos.media_path, dimension=args.dimension), members,
        ))
    result = {'category': category['id'], 'title': category['title'], 'dimension': args.dimension, 'photos': analysis}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == '__main__':
    main()
