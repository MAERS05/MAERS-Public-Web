"""CMS 作品封面附件登记与删除。"""

import re
from contextlib import closing

from . import photos, cms_store, relay_media


_ATTACHMENT_CATEGORIES = {'_games', '_literature', '_videos',
                          *cms_store.WORK_COVER_CATEGORIES.values()}
_RELAY_NAME = re.compile(r'[0-9]{8}_[0-9]{6}_[a-f0-9]{32}\.[a-z0-9]{1,10}')


def _rows_by_paths(paths):
    paths = [path for path in (paths or []) if path]
    if not paths:
        return []
    with closing(photos.get_db()) as connection:
        marks = ','.join('?' * len(paths))
        rows = connection.execute(f"SELECT * FROM photos WHERE path IN ({marks})", paths)
        return [dict(row) for row in rows]


def delete_unused_work_covers(module, references):
    """删除作品刚解除引用的封面及变体。"""
    category = cms_store.WORK_COVER_CATEGORIES[module]
    prefixes = (f'photos/images/{category}/',)
    if module == 'videos':
        prefixes += ('photos/images/_videos/',)
    paths = {photos.normalize_media_reference(value) for value in references
             if isinstance(value, str) and value.replace('\\', '/').startswith(prefixes)}
    rows = _rows_by_paths(paths)
    if not rows:
        return
    from .janitor import MaersJanitor
    references = MaersJanitor()
    references.collect_from_cms()
    references.collect_from_audiovisual()
    references.collect_from_space()
    for row in rows:
        if not any(row.get(field) in references.used_files for field in ('path', 'thumb', 'preview')):
            photos.handle_delete({'path': row['path']})


def restore_relay_attachments(references):
    """补登正文和封面引用的原图，合并时从当前 Worker 的 KV 下载。"""
    paths = set()
    for reference in references:
        path = photos.normalize_media_reference(reference)
        parts = path.split('/')
        if (len(parts) == 4 and parts[:2] == ['photos', 'images'] and
                parts[2] in _ATTACHMENT_CATEGORIES and _RELAY_NAME.fullmatch(parts[3])):
            paths.add(path)
    if not paths:
        return {}
    photos.rebuild_cache()
    indexed = {row['path']: row for row in _rows_by_paths(paths)}
    missing = paths - indexed.keys()
    if not missing:
        return indexed
    if not relay_media.active():
        raise ValueError('请刷新本地后台后再合并 KV 图片草稿')
    for path in sorted(missing):
        category, name = path.split('/')[2:]
        try:
            photos.register_photo({'category': category, 'path': path, 'name': name})
        except FileNotFoundError as error:
            raise ValueError(f'找不到图片 {name}，无法补齐图片登记') from error
    return {row['path']: row for row in _rows_by_paths(paths)}
