"""Uploads and file references for locally hosted audio and video."""
import json
import os
import re
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile

import config
from . import local_media, photo_paths, storage
from .media_text import DESCRIPTION_LIMIT


UPLOAD_PATH = '/api/catalog/local-media'
FORMATS = {
    'audio': {'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'webm'},
    'video': {'mp4', 'm4v', 'webm', 'mov', 'ogv'},
}
COVER_DIRECTORIES = {'audio': 'musiccovers', 'radio': 'radiocovers', 'video': 'videocovers'}
IDENTITY = re.compile(r'[0-9a-f]{32}')
REFERENCE = re.compile(r'(audio|video)s?/([0-9a-f]{32})\.([a-z0-9]+)')
HEADER_LIMIT = 128 * 1024
COVER_LIMIT = 10 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024


def media_reference(kind, value, identity=None):
    match = REFERENCE.fullmatch(value) if isinstance(value, str) else None
    if (match and match[1] == kind and match[3] in FORMATS[kind]
            and (identity is None or match[2] == identity)):
        return value
    return ''


def cover_reference(kind, media, value):
    if not media_reference(kind, media):
        return ''
    cover = f'library/{kind}s/{Path(media).stem}.webp'
    return cover if value == cover else ''


def cover_photo_key(kind, value):
    if not isinstance(value, str):
        return ''
    medium = 'audio' if kind == 'radio' else kind
    match = re.fullmatch(rf'library/{medium}s/([0-9a-f]{{32}})\.webp', value)
    return f'{photo_paths.BASE_IMAGE_DIR}/{COVER_DIRECTORIES[kind]}/{match[1]}.webp' if match else ''


def public_cover_keys():
    """Resolve the current public self-hosted covers for a manual storage sync."""
    from . import music, musicdl_catalog, radio_catalog, resource_categories

    root = Path(config.PROJECT_ROOT).resolve()
    sources = (
        ('audio', 'music', lambda: ((row['id'], row['cover']) for row in musicdl_catalog.tracks()['tracks']
                                     if row['id'].startswith('local:'))),
        ('radio', 'radio', lambda: ((row['id'], row['cover']) for row in radio_catalog.library()['shows']
                                     if row['source'] == 'local')),
        ('video', 'video', lambda: ((row['media'], row['cover']) for row in music.bili_videos()['videos']
                                     if row.get('media'))),
    )
    private = local_media.private_keys()
    result = set()
    for kind, scope, covers in sources:
        directory = COVER_DIRECTORIES[kind]
        if not any((root / photo_paths.BASE_IMAGE_DIR / directory).glob('*.webp')):
            continue
        locked = {item for category in resource_categories.read_categories(scope)['categories']
                  if category.get('group') for item in category['items']}
        for identity, cover in covers():
            original = cover_photo_key(kind, cover)
            if not original or identity in locked:
                continue
            name = Path(original).name
            keys = (original, f'{photo_paths.THUMB_DIR}/{directory}/{name}',
                    f'{photo_paths.PREVIEW_DIR}/{directory}/{Path(name).stem}.avif')
            if not any(local_media.is_private(key, private) for key in keys):
                result.update(key for key in keys if local_media.path(key).is_file())
    return result


def _read_metadata(stream, length):
    header = stream.readline(min(length, HEADER_LIMIT + 1))
    if not header.endswith(b'\n') or len(header) > HEADER_LIMIT or len(header) == length:
        raise ValueError('上传资料或文件为空，或资料格式不正确')
    try:
        data = json.loads(header)
    except (ValueError, RecursionError):
        raise ValueError('上传资料格式不正确') from None
    if not isinstance(data, dict) or data.get('kind') not in ('audio', 'video', 'radio'):
        raise ValueError('上传资料类型不正确')
    kind = data['kind']
    medium = 'audio' if kind == 'radio' else kind
    cover_size = data.pop('coverSize', 0)
    if type(cover_size) is not int or not 0 <= cover_size <= COVER_LIMIT or cover_size >= length - len(header):
        raise ValueError('请选择有效且不超过 10 MB 的封面图片')
    required = {'kind', 'id', 'extension', 'title'}
    fields = {
        'audio': {'artist': 500, 'album': 300},
        'video': {'description': DESCRIPTION_LIMIT},
        'radio': {'author': 500},
    }[kind]
    if kind == 'radio':
        fields.update({field: limit for field, limit in {'channel': 300, 'categoryId': 32}.items() if field in data})
    if set(data) != required | fields.keys() or not all(isinstance(value, str) for value in data.values()):
        raise ValueError('上传资料格式不正确')
    identity, extension = data['id'], data['extension']
    if not IDENTITY.fullmatch(identity) or extension not in FORMATS[medium]:
        raise ValueError('请选择支持的音频或视频文件')
    title = data['title'].strip()
    if not 0 < len(title) <= (300 if medium == 'audio' else 500):
        raise ValueError('请填写有效的标题')
    details = {field: data[field].strip() for field in fields}
    if any(len(value) > fields[field] for field, value in details.items()):
        raise ValueError('资料超过允许的长度')
    key = f'{medium}s/{identity}.{extension}'
    return kind, identity, {'title': title, 'media': key, **details}, cover_size, length - len(header) - cover_size


def _write_cover(path, data):
    from PIL import Image, ImageOps
    from .photo_images import ImagePipeline, write_generated

    try:
        with Image.open(BytesIO(data)) as source:
            if source.width * source.height > 40_000_000:
                raise ValueError('封面图片像素过多')
            with ImageOps.exif_transpose(source) as image:
                image.thumbnail((960, 960))
                mode = 'RGBA' if 'A' in image.getbands() or 'transparency' in image.info else 'RGB'
                with image.convert(mode) as cover:
                    write_generated(cover, path, 'WEBP', quality=85)
                    ImagePipeline(local_media.path).generate_derivatives(cover, path.parent.name, path.stem)
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as error:
        raise ValueError('无法保存封面，请选择有效的图片') from error


def receive(stream, length):
    """处理本机自建媒体上传，校验字段后登记媒体、封面和节目资料。"""
    from . import music, musicdl_catalog, radio_catalog

    kind, identity, entry, cover_size, file_size = _read_metadata(stream, length)
    cover = stream.read(cover_size) if cover_size else b''
    if len(cover) != cover_size:
        raise ValueError('封面图片上传不完整')
    path = Path(config.PROJECT_ROOT).resolve() / entry['media']
    if path.resolve() != path:
        raise ValueError('媒体目录或文件路径无效')
    if cover:
        entry['cover'] = f'library/{path.parent.name}/{identity}.webp'
        cover_path = local_media.path(cover_photo_key(kind, entry['cover']))
    path.parent.mkdir(exist_ok=True)

    staged = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix='.upload-', delete=False) as output:
            staged = Path(output.name)
            remaining = file_size
            while remaining:
                chunk = stream.read(min(CHUNK_SIZE, remaining))
                if not chunk:
                    raise ValueError('上传文件不完整')
                output.write(chunk)
                remaining -= len(chunk)
            output.flush()
            os.fsync(output.fileno())

        with storage.transaction():
            if not path.exists():
                storage.install_file(path, staged)
            elif not path.is_file() or path.stat().st_size != file_size:
                raise ValueError('媒体编号已被使用，请重新选择文件')
            if kind == 'audio':
                result_id = 'local:' + identity
                musicdl_catalog.save_local_track({'id': result_id, 'cover': '', **entry})
            elif kind == 'video':
                result_id = entry['media']
                if not music.save_local_video(entry)['saved']:
                    return {'id': result_id}
            if cover and not cover_path.is_file():
                _write_cover(cover_path, cover)
            if kind == 'radio':
                result_id = radio_catalog.save_local_show(identity, entry)['id']
        return {'id': result_id}
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


def receive_remote(kind, identity, entry, data, cover=b''):
    """将同步 Worker 中下载的媒体安装到本机，并进入同一资源索引。"""
    from . import music, musicdl_catalog, radio_catalog

    if kind not in ('audio', 'video', 'radio') or not IDENTITY.fullmatch(identity):
        raise ValueError('媒体资料不正确')
    path = Path(config.PROJECT_ROOT).resolve() / entry['media']
    if path.resolve() != path:
        raise ValueError('媒体目录或文件路径无效')
    if cover:
        entry['cover'] = f'library/{path.parent.name}/{identity}.webp'
        cover_path = local_media.path(cover_photo_key(kind, entry['cover']))
    path.parent.mkdir(exist_ok=True)
    with storage.transaction():
        if not path.exists():
            storage.write_bytes(str(path), data)
        elif not path.is_file() or path.stat().st_size != len(data):
            raise ValueError('媒体编号已被使用，请重新选择文件')
        if kind == 'audio':
            result_id = 'local:' + identity
            musicdl_catalog.save_local_track({'id': result_id, 'cover': '', **entry})
        elif kind == 'video':
            result_id = entry['media']
            if not music.save_local_video(entry)['saved']:
                return {'id': result_id}
        if cover and not cover_path.is_file():
            _write_cover(cover_path, cover)
        if kind == 'radio':
            result_id = radio_catalog.save_local_show(identity, entry)['id']
    return {'id': result_id}
