"""图库索引：JSON 真源校验、可重建 SQLite 缓存和事务内的索引发布。"""
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from . import photo_images, storage, validation
from .media_text import valid_markdown


_SCHEMA = '''CREATE TABLE photos (id TEXT PRIMARY KEY, category TEXT, name TEXT,
                    path TEXT, thumb TEXT, preview TEXT, hash TEXT, created_at REAL, sort_order INTEGER, tags TEXT,
                    bucket_id TEXT NOT NULL DEFAULT '', custom_markdown TEXT NOT NULL DEFAULT '', auto_location TEXT)'''


class PhotoEditConflict(Exception):
    pass


def check_photo_baseline(current, proposed, previous):
    if previous is not None and current not in (previous, proposed):
        raise PhotoEditConflict


def top_order(connection, category):
    minimum = connection.execute("SELECT MIN(sort_order) FROM photos WHERE category=?", (category,)).fetchone()[0]
    return (minimum if minimum is not None else 0) - 1


def _rendition_identity(photo):
    return photo['id'], photo.get('hash') or '', photo.get('thumb') or '', photo.get('preview') or ''


def _positive_dimension(value):
    return value if type(value) is int and value > 0 else 0


class GalleryStore:
    """路径由入口注入，生产配置与测试沙盒共用同一套索引实现。"""

    def __init__(self, database_path, source_path, media_path, validate_paths=None):
        self.database_path = database_path
        self.source_path = source_path
        self.media_path = media_path
        self.validate_paths = validate_paths

    def _cache_record(self, category, order, row):
        """将真源中的单张图片校验并转换为缓存行。"""
        timestamp = row.get('created_at', 0)
        if type(timestamp) not in (int, float):
            raise ValueError('照片拍摄时间须为数字时间戳')
        tags = row.get('tags', [])
        validation.strings(tags)
        markdown = row.get('customMarkdown', '')
        if not valid_markdown(markdown):
            raise ValueError('照片想法格式不正确')
        return (row['id'], category, row['name'], row['path'], row.get('thumb', ''),
                row.get('preview', ''), row.get('hash', ''), timestamp, order,
                json.dumps(tags, ensure_ascii=False), row.get('bucketId', ''), markdown if markdown.strip() else '',
                row.get('autoLocation'))

    def _read_source(self):
        data = {}
        if os.path.exists(self.source_path()):
            with open(self.source_path(), encoding='utf-8') as source:
                data = json.load(source)
        if not isinstance(data, dict) or any(not isinstance(rows, list) for rows in data.values()):
            raise ValueError('Invalid gallery source')
        return data

    def _records(self, data):
        keys = (row[field] for rows in data.values() for row in rows
                for field in ('path', 'thumb', 'preview') if row.get(field))
        if self.validate_paths is None:
            for key in keys:
                self.media_path(key)
        else:
            self.validate_paths(keys)
        for category, rows in data.items():
            for order, row in enumerate(rows):
                yield self._cache_record(category, order, row)

    def _cache_matches(self, records):
        database = Path(self.database_path()).absolute()
        if database.is_symlink() or not database.is_file():
            return False
        try:
            with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=0)) as connection:
                schema = connection.execute('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').fetchall()
                if schema != [(_SCHEMA,)] or connection.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                    return False
                # 新图会使用负序号，删除也会留下空位。只比较类内顺序，重复序号仍会触发重建。
                rows = connection.execute('''
                    SELECT id, category, name, path, thumb, preview, hash, created_at,
                           CASE WHEN typeof(sort_order) = 'integer'
                                THEN RANK() OVER (PARTITION BY category ORDER BY sort_order) - 1 END,
                           tags, bucket_id, custom_markdown, auto_location
                    FROM photos ORDER BY category, sort_order
                ''').fetchall()
        except sqlite3.DatabaseError:
            return False
        # 对比真源投影，外部编辑、回滚和同尺寸的内容变更都能被识别。
        return rows == sorted(records, key=lambda row: (row[1], row[8]))

    @storage.serialized
    def ensure_cache(self, data):
        """启动时复用与已校验的 JSON 真源一致的缓存。"""
        records = list(self._records(data))
        if not self._cache_matches(records):
            self._replace_cache(records)

    @storage.serialized
    def rebuild_cache(self) -> None:
        """显式重建时始终以 photos-data.json 为准。"""
        self._replace_cache(self._records(self._read_source()))

    def _replace_cache(self, records):
        import tempfile
        os.makedirs(os.path.dirname(self.database_path()), exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix='.gallery-cache-', suffix='.db', dir=os.path.dirname(self.database_path()))
        os.close(fd)
        try:
            with closing(sqlite3.connect(temporary)) as connection, connection:
                connection.execute(_SCHEMA)
                connection.executemany('INSERT INTO photos VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', records)
            os.replace(temporary, self.database_path())
        finally:
            if os.path.exists(temporary):
                os.remove(temporary)

    def get_db(self):
        if not os.path.exists(self.database_path()):
            self.rebuild_cache()
        connection = sqlite3.connect(self.database_path())
        connection.row_factory = sqlite3.Row
        return connection

    @storage.serialized
    def sync_gallery_js(self) -> None:
        """从数据库生成静态 JSON 数据供前端读取"""
        with closing(self.get_db()) as connection:
            rows = connection.execute("SELECT * FROM photos ORDER BY sort_order ASC").fetchall()

        # 已有的尺寸与衍生文件一起保留，云端构建无需读取本机图片。
        previous = {_rendition_identity(row): row for records in self._read_source().values() for row in records}
        data = {}
        for row in rows:
            cat = row['category']

            item = {
                "id": row['id'],
                "path": row['path'],
                "name": row['name'],
                "thumb": row['thumb'],
                "preview": row['preview'],
                "hash": row['hash'],
                "created_at": row['created_at'],
                "tags": json.loads(row['tags']) if row['tags'] else []
            }
            if row['bucket_id']:
                item['bucketId'] = row['bucket_id']
            if row['custom_markdown']:
                item['customMarkdown'] = row['custom_markdown']
            if row['auto_location'] and row['auto_location'] in item['tags']:
                item['autoLocation'] = row['auto_location']
            indexed = previous.get(_rendition_identity(item), {})
            width = _positive_dimension(indexed.get('width'))
            height = _positive_dimension(indexed.get('height'))
            thumb_width = _positive_dimension(indexed.get('thumbWidth'))
            preview = item['preview'] or item['thumb'] or item['path']
            if not (width and height):
                width, height = photo_images.image_dimensions(self.media_path(preview))
            if not thumb_width and item['thumb']:
                thumb_width = width if item['thumb'] == preview else photo_images.image_dimensions(self.media_path(item['thumb']))[0]
            if width and height:
                item.update(width=width, height=height)
            if thumb_width:
                item['thumbWidth'] = thumb_width
            data.setdefault(cat, []).append(item)

        storage.write_json(self.source_path(), data)
