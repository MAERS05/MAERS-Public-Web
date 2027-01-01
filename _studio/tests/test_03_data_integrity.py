# -*- coding: utf-8 -*-
"""套件 03：data/ JSON 快照、SQLite Schema 与内联 Markdown（只读）"""

import os
import pathlib
import sqlite3
import unittest
import json

from .helpers import abs_path, exists, list_files_by_ext, read_json
from config import CMS_MODULES


def publication_issues(root, *, preparing=False):
    """只读发布门禁：本机事务、云端待办及凭据撤销均须完成。"""
    local = pathlib.Path(root) / '_studio' / '.local'
    issues = []
    if list((local / 'transactions').glob('*/manifest.json')):
        issues.append('存在未恢复或未收尾的文件事务')
    outbox = local / 'media-outbox.json'
    if outbox.exists():
        try:
            with outbox.open(encoding='utf-8') as source:
                jobs = json.load(source)
            if not isinstance(jobs, list) or any(
                not preparing or not isinstance(job, dict) or job.get('deferred') is not True for job in jobs
            ):
                issues.append('存在未完成的媒体同步任务')
        except (OSError, ValueError):
            issues.append('媒体待办无法读取')
    return issues


def _table_columns(db_rel, table):
    """只读方式打开 SQLite，返回表字段集合（避免误建空库）"""
    uri = pathlib.Path(abs_path(db_rel)).as_uri() + '?mode=ro'
    conn = sqlite3.connect(uri, uri=True)
    try:
        return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    finally:
        conn.close()


class Test03_DataAndStorageIntegrity(unittest.TestCase):
    """验证 data/ 目录下的 JSON 快照、SQLite 数据库 Schema 与内联 Markdown。"""

    def test_01_all_data_json_valid(self):
        """data/ 与 data/tags/ 下所有 .json 文件均为合法 UTF-8 JSON"""
        json_files = list_files_by_ext('data', '.json')
        self.assertGreaterEqual(len(json_files), 15)
        for rel in json_files:
            with self.subTest(file=rel):
                try:
                    read_json(rel)
                except Exception as e:
                    self.fail(f"{rel} JSON 解析失败: {e}")

    def test_02_cms_tree_snapshots_structure(self):
        """影视、游戏、书单索引具有 root 数组。"""
        for mod in CMS_MODULES:
            with self.subTest(module=mod):
                tree = read_json(f"data/{mod}-tree.json")
                self.assertIsInstance(tree, dict)
                self.assertIsInstance(tree.get('root'), list, f"{mod}-tree.json 缺少 root 数组")

    def test_03_cms_tree_inline_content(self):
        """节点 id 唯一，正文内联为 JSON 字符串，不使用旧文件夹或外置 Markdown 文件。"""
        for mod in CMS_MODULES:
            seen_ids = set()
            for node in read_json(f"data/{mod}-tree.json").get('root', []):
                node_id = node.get('id')
                if node_id:
                    with self.subTest(module=mod, id=node_id):
                        self.assertNotIn(node_id, seen_ids, f"[{mod}] 节点 id 重复: {node_id}")
                    seen_ids.add(node_id)
                self.assertEqual(node.get('type'), 'note')
                self.assertNotIn('children', node)
                self.assertNotIn('_enc', node)
                self.assertNotIn('_private_id', node)
                self.assertNotIn('_private_group', node)
                self.assertIsInstance(node.get('content'), str)
        self.assertFalse(pathlib.Path(abs_path('markdown')).exists())

    def test_work_indexes_are_directly_readable(self):
        from services import cms
        cms.validate_sources()
        for module in CMS_MODULES:
            self.assertEqual(cms.fetch_module_tree(module), read_json(f'data/{module}-tree.json'))
        self.assertFalse(exists('data/cms.db'))

    def test_05_gallery_sqlite_schema(self):
        """data/gallery.db 的 photos 表结构完整且可读"""
        if not exists('data/gallery.db'):
            return
        cols = _table_columns('data/gallery.db', 'photos')
        expected = {'id', 'category', 'name', 'path', 'thumb', 'preview', 'hash', 'created_at', 'sort_order', 'tags'}
        self.assertFalse(expected - cols, f"gallery.db photos 表缺少字段: {expected - cols}")

    def test_06_tag_category_files_naming_and_format(self):
        """data/tags/ 下的配置文件符合命名规范且内容为合法分类列表"""
        tag_files = list_files_by_ext('data/tags', '.json')
        self.assertGreaterEqual(len(tag_files), 5)
        for rel in tag_files:
            with self.subTest(file=rel):
                filename = os.path.basename(rel)
                self.assertTrue(filename.endswith('-tag-categories.json'))
                self.assertIsInstance(read_json(rel), list)

    def test_shared_photo_index_is_canonical(self):
        from services import resource_categories
        self.assertFalse(exists('data/album-config.json'))
        gallery = read_json('data/photos-data.json')
        rows = gallery['album']
        self.assertTrue(all(type(row['created_at']) in (int, float) and isinstance(row['tags'], list) for row in rows))
        known = {row['id'] for row in rows}
        self.assertEqual(len(known), len(rows), "相册中存在重复的照片 ID")
        for category in resource_categories.read_categories('photos')['categories']:
            self.assertTrue(set(category['items']) <= known)
        self.assertEqual([os.path.basename(path) for path in list_files_by_ext('data/tags', '.json')
                          if os.path.basename(path).startswith('photos')], ['photos-album-tag-categories.json'])

    def test_10_space_data_valid(self):
        """data/space-tree.json 与 data/tags/space-tag-categories.json 结构合法"""
        self.assertIsInstance(read_json('data/space-tree.json').get('root'), list)
        self.assertIsInstance(read_json('data/tags/space-tag-categories.json'), list)

    def test_11_music_data_valid(self):
        """data/music-data.json 结构合法"""
        videos = read_json('data/music-data.json')
        self.assertIsInstance(videos, list)
        self.assertTrue(all(isinstance(video, dict) for video in videos))
        self.assertFalse(any(key in video for video in videos for key in ('category', 'collection', 'collections', 'albums')))

    @unittest.skipUnless(exists('data/crypto-keyring.json'), "未配置加密密钥环")
    def test_12_keyring_json_contract(self):
        """data/crypto-keyring.json 只包含访客解锁需要的字段"""
        kr = read_json('data/crypto-keyring.json')
        self.assertEqual(kr.get('v'), 1)
        for key in ('dek_id', 'pw'):
            self.assertIn(key, kr)
