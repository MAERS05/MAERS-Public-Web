"""原图和衍生图统一留在图库目录，本机私密标记用于发布与清理。"""
import json
import os
from pathlib import Path

import config
from . import photo_paths, storage, storage_journal

PRIVATE_KEYS_FILE = 'private-photo-keys.json'


def path(key):
    target = Path(photo_paths.media_path(key, config.PROJECT_ROOT))
    expected = Path(config.PROJECT_ROOT).resolve().joinpath(*key.split('/'))
    if target != expected:
        raise ValueError('图片路径不能使用符号链接或目录联接')
    return target


def _registry():
    return Path(storage_journal.local_root()) / PRIVATE_KEYS_FILE


def private_keys():
    try:
        keys = json.loads(_registry().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    if not isinstance(keys, list):
        raise ValueError('本机私密图片索引无效')
    for key in keys:
        photo_paths.media_parts(key)
    return {os.path.normcase(key): key for key in keys}


def is_private(key, keys=None):
    keys = private_keys() if keys is None else keys
    return os.path.normcase(key) in keys


def set_private(keys, private=True):
    keys = set(keys)
    if not keys:
        return
    current = private_keys()
    changes = {os.path.normcase(key): key for key in keys}
    if private:
        for key in keys:
            path(key)
        updated = current | changes
    else:
        updated = {name: key for name, key in current.items() if name not in changes}
    if updated != current:
        storage.write_json(str(_registry()), sorted(updated.values()))


def keep(key, data):
    target = path(key)
    if not target.is_file() or target.read_bytes() != data:
        storage.write_bytes(target, data)


def files(root):
    for folder in ('images', 'previews', 'thumbnails'):
        for source in sorted((root / 'photos' / folder).glob('*/*')):
            if not source.is_file() or source.name.startswith('.'):
                continue
            if source.resolve() != source:
                raise ValueError('图片目录包含符号链接或目录联接')
            yield source.relative_to(root).as_posix(), source
