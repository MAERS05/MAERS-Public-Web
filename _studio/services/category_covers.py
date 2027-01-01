"""相册与逻辑类别共用的自定义封面文件。"""

import base64
import binascii
import hashlib
import io
import re
from pathlib import Path

import config
from . import local_media, photo_images, storage
from .photo_paths import BASE_IMAGE_DIR, PREVIEW_DIR, THUMB_DIR


DIRECTORY = 'category-covers'
NAME = re.compile(r'([a-z]+)-([0-9a-f]{32})-[0-9a-f]{16}\.(?:jpe?g|png|webp|avif|gif|bmp|tiff?|heic|heif)')
IMAGE_LIMIT = 10 * 1024 * 1024
FORMAT_EXTENSIONS = {
    'JPEG': 'jpg', 'MPO': 'jpg', 'PNG': 'png', 'WEBP': 'webp', 'AVIF': 'avif',
    'GIF': 'gif', 'BMP': 'bmp', 'TIFF': 'tif', 'HEIF': 'heic', 'HEIC': 'heic',
}


def matches(name, scope, identity):
    match = NAME.fullmatch(name) if isinstance(name, str) else None
    return bool(match and match.group(1, 2) == (scope, identity))


def keys(name):
    if name is None:
        return ()
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError('类别封面编号不正确')
    stem = name.rsplit('.', 1)[0]
    return (f'{BASE_IMAGE_DIR}/{DIRECTORY}/{name}',
            f'{PREVIEW_DIR}/{DIRECTORY}/{stem}.avif',
            f'{THUMB_DIR}/{DIRECTORY}/{stem}.webp')


def thumbnail(name):
    private = local_media.private_keys()
    original, preview, thumb = keys(name)
    if any(local_media.is_private(key, private) for key in (original, preview, thumb)):
        raise FileNotFoundError(name)
    path = local_media.path(thumb)
    return path if path.is_file() else None


def stored_names():
    private = local_media.private_keys()
    folder = Path(config.PROJECT_ROOT).resolve() / BASE_IMAGE_DIR / DIRECTORY
    if folder.resolve() != folder:
        raise ValueError('类别封面目录不能使用链接')
    return sorted(path.name for path in folder.glob('*')
                  if NAME.fullmatch(path.name) and path.resolve() == path and path.is_file()
                  and not any(local_media.is_private(key, private) for key in keys(path.name)))


def public_cover_keys():
    """收集当前公开类别实际引用的本地封面。"""
    from . import resource_categories
    private = local_media.private_keys()
    result = set()
    for rows in resource_categories._read_index().values():
        for row in rows:
            if row.get('group') or not row.get('cover'):
                continue
            files = keys(row['cover'])
            if any(local_media.is_private(key, private) for key in files):
                continue
            result.update(key for key in files if local_media.path(key).is_file())
    return result


def save(scope, identity, encoded):
    from PIL import Image, ImageOps

    if not isinstance(encoded, str) or not 0 < len(encoded) <= 4 * ((IMAGE_LIMIT + 2) // 3):
        raise ValueError('请选择不超过 10 MB 的图片')
    try:
        original = base64.b64decode(encoded, validate=True)
        if len(original) > IMAGE_LIMIT:
            raise ValueError('图片过大')
        with Image.open(io.BytesIO(original)) as source:
            if source.width * source.height > 40_000_000:
                raise ValueError('图片像素过多')
            extension = FORMAT_EXTENSIONS.get((source.format or '').upper())
            if not extension:
                raise ValueError('请选择常见图片格式')
            digest = hashlib.sha256(original).hexdigest()[:16]
            name = f'{scope}-{identity}-{digest}.{extension}'
            original_key, preview_key, thumb_key = keys(name)
            storage.write_bytes(local_media.path(original_key), original)
            with ImageOps.exif_transpose(source) as oriented:
                mode = 'RGBA' if 'A' in oriented.getbands() or 'transparency' in oriented.info else 'RGB'
                with oriented.convert(mode) as image:
                    image.thumbnail((2560, 2560))
                    photo_images.write_generated(image, local_media.path(preview_key), 'AVIF', quality=70)
                    image.thumbnail((960, 960))
                    photo_images.write_generated(image, local_media.path(thumb_key), 'WEBP', quality=82)
        return name
    except (binascii.Error, OSError, SyntaxError, ValueError, Image.DecompressionBombError) as error:
        raise ValueError('无法保存封面，请选择有效且不超过 10 MB 的图片') from error


def remove(name):
    from . import resource_categories

    if name is None or any(category['cover'] == name for rows in resource_categories._read_index().values() for category in rows):
        return
    for key in keys(name):
        storage.remove(local_media.path(key))
