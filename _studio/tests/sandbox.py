# -*- coding: utf-8 -*-
"""
沙盒夹具：内存级 R2/S3 客户端 + 与真实 data/、photos/ 完全隔离的临时环境。

仅沙盒套件导入本模块（会加载后端 routes/services 与 Pillow）。
"""

import hashlib
import io
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from unittest import mock

from . import helpers  # noqa: F401  确保 STUDIO_DIR 已注入 sys.path

import config
import routes
from services import cms, cms_nodes, photos, space, music, crypto_keyring, media_store, local_media, storage, category_covers


class MockS3Client:
    """内存级 Cloudflare R2 / S3 兼容客户端，用于沙盒测试公私桶迁移与故障回滚"""

    def __init__(self):
        self.buckets = {'pub-bucket': {}, 'priv-bucket': {}}
        self.fail_on_upload = False

    def _guard_upload(self, op):
        if self.fail_on_upload:
            raise RuntimeError(f"模拟 R2 S3 {op} 网络中断")

    def upload_file(self, local_path, bucket, key, ExtraArgs=None):
        self._guard_upload('upload_file')
        with open(local_path, 'rb') as f:
            data = f.read()
        ctype = (ExtraArgs or {}).get('ContentType', 'application/octet-stream')
        self.buckets.setdefault(bucket, {})[key] = {'data': data, 'content_type': ctype,
                                                    'cache_control': (ExtraArgs or {}).get('CacheControl')}

    def put_object(self, Bucket, Key, Body, ContentType='application/octet-stream', CacheControl=None):
        self._guard_upload('put_object')
        data = Body.read() if hasattr(Body, 'read') else bytes(Body)
        self.buckets.setdefault(Bucket, {})[Key] = {'data': data, 'content_type': ContentType,
                                                    'cache_control': CacheControl}
        return {'ETag': hashlib.sha256(data).hexdigest()}

    def _entry(self, Bucket, Key):
        bucket = self.buckets.get(Bucket, {})
        if Key not in bucket:
            raise KeyError(f"NoSuchKey: {Bucket}/{Key}")
        return bucket[Key]

    def get_object(self, Bucket, Key):
        entry = self._entry(Bucket, Key)
        return {'Body': io.BytesIO(entry['data']), **self.head_object(Bucket, Key)}

    def head_object(self, Bucket, Key):
        entry = self._entry(Bucket, Key)
        return {'ContentType': entry['content_type'], 'ContentLength': len(entry['data']),
                'CacheControl': entry.get('cache_control'), 'ETag': hashlib.sha256(entry['data']).hexdigest()}

    def delete_object(self, Bucket, Key, VersionId=None):
        self.buckets.get(Bucket, {}).pop(Key, None)

    def get_paginator(self, operation):
        if operation not in ('list_objects_v2', 'list_object_versions'):
            raise ValueError('Unsupported mock operation')
        buckets = self.buckets
        class Paginator:
            def paginate(self, Bucket, Prefix=''):
                keys = [key for key in sorted(buckets.get(Bucket, {})) if key.startswith(Prefix)]
                if operation == 'list_object_versions':
                    yield {'Versions': [{'Key': key, 'VersionId': 'mock-version'} for key in keys]}
                else:
                    yield {'Contents': [{'Key': key} for key in keys]}
        return Paginator()


_GALLERY_SCHEMA = '''
    CREATE TABLE IF NOT EXISTS photos (
        id TEXT PRIMARY KEY, category TEXT, name TEXT, path TEXT, thumb TEXT,
        preview TEXT, hash TEXT, created_at REAL, sort_order INTEGER, tags TEXT, bucket_id TEXT NOT NULL DEFAULT '',
        custom_markdown TEXT NOT NULL DEFAULT '', auto_location TEXT
    )
'''


def named_bucket_config(public, private, *, public_id='public-store', private_id='private-store'):
    """当前双桶配置：每个物理桶独立登记，默认逻辑位置指向实际桶。"""
    return {'bucket': private, 'paths': {'public': 'public/', 'private': ''}, 'primary_bucket_id': private_id,
            'bucket_groups': {public_id: {'bucket': public}},
            'bucket_routes': {'default': {'public': public_id, 'private': private_id}}}


class SandboxTestCase(unittest.TestCase):
    """
    每个用例拥有独立临时根目录；全部全局路径通过 mock.patch.object 重定向，
    并以 addCleanup 注册还原，即使 setUp 中途失败也不会污染真实数据或残留补丁。
    """

    def setUp(self):
        # Windows CI 的 TEMP 可能使用 8.3 别名，统一路径后再注入配置。
        self.temp_root = os.path.realpath(tempfile.mkdtemp(prefix='maers_sandbox_'))
        self.addCleanup(shutil.rmtree, self.temp_root, ignore_errors=True)

        self.temp_data = os.path.join(self.temp_root, 'data')
        self.temp_photos = os.path.join(self.temp_root, 'photos')
        os.makedirs(os.path.join(self.temp_data, 'tags'), exist_ok=True)
        os.makedirs(self.temp_photos, exist_ok=True)
        self.mock_s3 = MockS3Client()

        for target, attr, value in self._sandbox_patches():
            patcher = mock.patch.object(target, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)

        orig_cwd = os.getcwd()
        os.chdir(self.temp_root)
        self.addCleanup(os.chdir, orig_cwd)

        for name in (*config.CMS_MODULES, 'space'):
            cms.save_json(self.data_path(f'{name}-tree.json'), {'root': []})
        for name, value in [('photos-data', {}), ('music-data', [])]:
            cms.save_json(self.data_path(f'{name}.json'), value)

        self._exec_sql(config.GALLERY_DB, _GALLERY_SCHEMA)

    def _sandbox_patches(self):
        d = self.data_path
        return [
            (config, 'PROJECT_ROOT', self.temp_root),
            (config, 'DATA_DIR', self.temp_data),
            (config, 'PHOTOS_ROOT', self.temp_photos),
            (config, 'GALLERY_DB', d('gallery.db')),
            (config, 'MUSIC_DATA', d('music-data.json')),
            (config, 'SPACE_DATA', d('space-tree.json')),
            (cms, 'DATA_DIR', self.temp_data),
            (photos, 'PROJECT_ROOT', self.temp_root),
            (photos, 'DATA_DIR', self.temp_data),
            (photos, 'DB_PATH', d('gallery.db')),
            (photos, 'GALLERY_JSON_FILE', d('photos-data.json')),
            (photos, 'DISABLE_MEDIA_SYNC', True),
            (media_store, 'get_store', lambda: media_store.MediaStore(self.mock_s3, 'pub-bucket', 'priv-bucket')),
            (space, 'PROJECT_ROOT', self.temp_root),
            (space, 'DATA_DIR', self.temp_data),
            (music, 'MUSIC_JSON_FILE', d('music-data.json')),
            (crypto_keyring, 'KEYRING_FILE', d('crypto-keyring.json')),
        ]

    # ---------- 路径与数据访问 ----------

    def data_path(self, *parts):
        return os.path.join(self.temp_data, *parts)

    def root_path(self, *parts):
        return os.path.join(self.temp_root, *parts)

    def load_json(self, abs_file):
        return helpers.read_json(abs_file)

    def gallery_json(self):
        return self.load_json(photos.GALLERY_JSON_FILE)

    @staticmethod
    def _exec_sql(db_path, sql, params=()):
        conn = sqlite3.connect(db_path)
        try:
            conn.execute(sql, params)
            conn.commit()
        finally:
            conn.close()


    def insert_gallery_row(self, **row):
        cols = ', '.join(row)
        marks = ', '.join('?' for _ in row)
        self._exec_sql(config.GALLERY_DB, f'INSERT INTO photos ({cols}) VALUES ({marks})', tuple(row.values()))

    # ---------- 路由调用（日志由 runner 的 buffer=True 统一捕获） ----------

    def call_get(self, path, query=None):
        return routes.dispatch_get(path, query or {})

    def call_post(self, path, query=None, body=None, file_data=None):
        return routes.dispatch_post(path, query or {}, body if body is not None else {}, file_data=file_data)

    def cms(self, action, body, module='games'):
        """CMS 节点操作快捷入口：POST /api/cms/node?module=..&action=.."""
        if action in ('add', 'update'):
            context = cms.get_context()
            try:
                if action == 'add':
                    changed = cms_nodes.add_node(module, body['title'], context, node_id=body.get('id'))
                else:
                    changed = cms_nodes.update_node(module, body['id'], body['data'], context)
            except cms_nodes.MarkdownConflictError as error:
                return 409, {'error': str(error), 'code': 'markdown_conflict', 'currentRevision': error.revision}
            except OSError as error:
                return 500, {'error': str(error)}
            except (KeyError, TypeError, ValueError) as error:
                return 400, {'error': str(error)}
            return (200, {'status': 'success'}) if changed else (400, {'error': 'No changes made'})
        return self.call_post('/api/cms/node', {'module': [module], 'action': [action]}, body)

    def add_node(self, node_id, title, node_type='note', parent='root', module='games'):
        code, res = self.cms('add', {'id': node_id, 'parentId': parent, 'type': node_type, 'title': title}, module)
        self.assertEqual(code, 200, f"新建节点失败: {res}")
        return res

    def fetch_tree(self, module='games'):
        code, tree = self.call_get('/api/cms/fetch', {'module': [module]})
        self.assertEqual(code, 200, f"拉取 {module} 树失败: {tree}")
        return tree

    def upload_png(self, category, name, color):
        code, res = self.call_post('/upload', {'category': [category], 'name': [name]},
                                   file_data=helpers.make_test_png_bytes(color))
        self.assertEqual(code, 200, f"上传图片失败: {res}")
        return res
