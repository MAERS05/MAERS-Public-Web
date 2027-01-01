# -*- coding: utf-8 -*-
"""从资料索引、正文和封面收集引用，隔离未引用的本机文件并重建查询缓存。"""

import json
import os
import uuid
from pathlib import Path

import config
from . import category_covers, cms, data_safety, local_av, local_media, photo_paths, photos, resource_categories, storage


_IMAGE_PREFIXES = ('photos/images/', 'photos/thumbnails/', 'photos/previews/')


class MaersJanitor:
    """收集当前资料索引引用的图片及其衍生文件。"""

    def __init__(self):
        self.used_files = set()

    def _add_photo_variants(self, path, *, is_url=False):
        key = photos.normalize_media_reference(path) if is_url else (path or '').replace('\\', '/')
        if not key:
            return
        self.used_files.add(key)
        for prefix in _IMAGE_PREFIXES:
            if key.startswith(prefix):
                tail = key[len(prefix):]
                stem = os.path.splitext(tail)[0]
                self.used_files.update(directory + tail for directory in _IMAGE_PREFIXES)
                self.used_files.update(('photos/thumbnails/' + stem + '.webp', 'photos/previews/' + stem + '.avif'))
                return

    def _collect_config_media(self, value, *, local_cover_kind=None):
        # 文件键来自索引。正文和外链则按 URL 路径查找本机媒体。
        if isinstance(value, dict):
            if local_cover_kind:
                self._add_photo_variants(local_av.cover_photo_key(local_cover_kind, value.get('cover')))
            for child in value.values():
                self._collect_config_media(child, local_cover_kind=local_cover_kind)
        elif isinstance(value, list):
            for child in value:
                self._collect_config_media(child, local_cover_kind=local_cover_kind)
        elif isinstance(value, str):
            if value.startswith(('http://', 'https://', '//')):
                self._add_photo_variants(value, is_url=True)
            elif value.replace('\\', '/').startswith('photos/'):
                self._add_photo_variants(value)
            else:
                for reference in photos.media_references(value):
                    self._add_photo_variants(reference, is_url=True)

    def collect_from_cms(self):
        for module in config.CMS_MODULES:
            for node in cms.fetch_module_tree(module)['root']:
                self._collect_config_media(node.get('coverImage'))
                for reference in photos.media_references(node.get('content') or ''):
                    self._add_photo_variants(reference, is_url=True)

    def collect_from_audiovisual(self):
        for path, kind in ((Path(config.MUSIC_DATA), 'video'),
                           (Path(config.DATA_DIR) / 'musicdl-tracks.json', 'audio'),
                           (Path(config.DATA_DIR) / 'radio.json', 'radio')):
            if path.is_file():
                self._collect_config_media(json.loads(path.read_text(encoding='utf-8')), local_cover_kind=kind)

    def collect_from_space(self):
        if not os.path.isfile(config.SPACE_DATA):
            return
        with open(config.SPACE_DATA, encoding='utf-8') as source:
            tree = json.load(source)
        self._collect_config_media(tree)

    def collect_category_covers(self):
        for categories in resource_categories._read_index().values():
            for category in categories:
                self.used_files.update(category_covers.keys(category['cover']))
                self._collect_config_media(category.get('content'))

    def collect_from_gallery(self):
        # 共享图库里的照片本身就是收藏。附件和作品封面需由索引正文引用。
        gallery = photos.read_gallery_source()
        referenced = {os.path.normcase(key) for key in self.used_files}
        for category, rows in gallery.items():
            for row in rows:
                keys = {row[field] for field in ('path', 'thumb', 'preview') if row.get(field)}
                if category == photo_paths.SHARED_ALBUM or any(os.path.normcase(key) in referenced for key in keys):
                    self.used_files.update(keys)


def _image_family(key):
    return os.path.normcase(os.path.splitext(key.split('/', 2)[2])[0])


@storage.transactional
def clean_unused_images(*, permanent=False):
    """移除未被引用的本地图片和衍生图。"""
    data_safety.preflight_cleanup()
    photos.rebuild_cache()
    janitor = MaersJanitor()
    janitor.collect_from_cms()
    janitor.collect_from_audiovisual()
    janitor.collect_from_space()
    janitor.collect_category_covers()
    for key in local_media.private_keys().values():
        janitor._add_photo_variants(key)
    janitor.collect_from_gallery()

    referenced = {_image_family(key) for key in janitor.used_files if key.startswith(_IMAGE_PREFIXES)}
    batch = uuid.uuid4().hex
    count = 0
    for key, path in local_media.files(Path(config.PROJECT_ROOT).resolve()):
        if path.suffix.lower() in photo_paths.IMAGE_EXTENSIONS and _image_family(key) not in referenced:
            if permanent:
                storage.remove(path)
            else:
                data_safety.quarantine(path, batch)
            count += 1
    return {'deleted_files_count': count, 'quarantine_batch': batch if count and not permanent else None}
