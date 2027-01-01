# -*- coding: utf-8 -*-
"""套件 07：隔离沙盒下 Space、Music、动态建页安全、密钥环防覆盖与 Janitor 垃圾清理"""

import os
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from urllib3.response import HTTPResponse

from .sandbox import SandboxTestCase
from services import cms, space
import config


class Test07_SpaceMusicPortalAndJanitorSandbox(SandboxTestCase):
    """在隔离沙盒中测试 Space、Music、动态建页路径穿越防御、密钥环与 Janitor 垃圾清理"""

    def clean_data(self):
        code, res = self.call_post('/api/admin/clean_unused_images')
        self.assertEqual(code, 200, res)
        return res

    def write_file(self, abs_file, data):
        os.makedirs(os.path.dirname(abs_file), exist_ok=True)
        mode = 'wb' if isinstance(data, bytes) else 'w'
        with open(abs_file, mode, **({} if mode == 'wb' else {'encoding': 'utf-8'})) as f:
            f.write(data)
        return abs_file

    # ---------- Space ----------

    def test_website_tags_use_shared_catalog(self):
        node = {'id': 'website-1', 'type': 'link', 'name': '工具站', 'url': 'https://example.org',
                'content': '', 'icon': '', 'tags': ['AI', '设计']}
        space.save_tree({'root': [node]})
        code, result = self.call_post('/api/cms/tag_catalog', {'module': ['space']}, {
            'categories': [{'name': '类型', 'tags': ['设计']}],
            'changes': [{'oldName': 'AI', 'newName': None}]})
        self.assertEqual(code, 200, result)
        self.assertEqual(space.bookmarks()['root'][0]['tags'], ['设计'])

    def test_website_bookmark_edits_use_flat_index(self):
        route = '/api/space/bookmarks'
        node = {'id': 'existing', 'type': 'link', 'name': '原网站', 'url': 'https://example.org',
                'tags': ['工具'], 'icon': '', 'content': '原简介'}
        space.save_tree({'root': [node]})
        original = self.call_get(route)[1]
        draft = {'name': '', 'url': 'example.net/path', 'content': '简介', 'icon': '', 'tags': ['工具', '工具']}
        create = {'id': 'added', 'action': 'create', 'revision': original['revision'], 'data': draft}
        self.assertEqual(self.call_post(route, body={**create, 'data': {**draft, 'url': 'file:///example'}})[0], 400)
        code, created = self.call_post(route, body=create)
        self.assertEqual(code, 200, created)
        added = created['root'][1]
        self.assertEqual((added['name'], added['url'], added['tags']), ('example.net', 'https://example.net/path', ['工具']))
        self.assertEqual(self.call_post(route, body=create)[0], 409)
        update = {'id': 'existing', 'action': 'update', 'revision': created['revision'],
                  'data': {**draft, 'name': '编辑后'}}
        code, moved = self.call_post(route, body=update)
        self.assertEqual(code, 200, moved)
        self.assertEqual(moved['root'][0]['name'], '编辑后')
        self.assertEqual(self.call_post(route, body={'id': 'added', 'action': 'delete', 'revision': moved['revision']})[0], 200)
        self.assertEqual(self.load_json(config.SPACE_DATA)['root'], moved['root'][:1])

    def test_02_space_metadata_redirect_and_relative_icon(self):
        route = '/api/space/fetch_meta'
        html = '<title>网站 &amp; 收藏</title><meta name="description" content="网站简介"><link rel="icon" href="icons/site.png">'
        address = [(None, None, None, None, ('93.184.216.34', 443))]
        with patch('services.space.socket.getaddrinfo', return_value=address), \
                patch('services.space.urllib3.HTTPSConnectionPool') as pool:
            pool.return_value.request.side_effect = [
                HTTPResponse(status=302, headers={'Location': '/pages/home'}, body=BytesIO(), preload_content=False),
                HTTPResponse(status=200, headers={'Content-Type': 'text/html; charset=utf-8'},
                             body=BytesIO(html.encode()), preload_content=False),
            ]
            code, result = self.call_post(route, body={'url': 'example.org'})
            self.assertEqual(code, 200, result)
            self.assertTrue(result['fetched'])
            self.assertEqual(result['title'], '网站 & 收藏')
            self.assertEqual(result['description'], '网站简介')
            self.assertEqual(result['icon_url'], 'https://example.org/pages/icons/site.png')
            self.assertEqual(pool.call_args.args, ('93.184.216.34', 443))
            self.assertEqual(pool.call_args.kwargs['server_hostname'], 'example.org')

    def test_02_space_metadata_reports_rejection_and_rate_limit(self):
        address = [(None, None, None, None, ('93.184.216.34', 443))]
        with patch('services.space.socket.getaddrinfo', return_value=address), \
                patch('services.space.urllib3.HTTPSConnectionPool') as pool:
            for status, reason in ((403, '被拒绝'), (429, '被限流'), (503, '未能读取')):
                with self.subTest(status=status):
                    pool.return_value.request.return_value = HTTPResponse(
                        status=status, body=BytesIO(), preload_content=False)
                    code, result = self.call_post('/api/space/fetch_meta', body={'url': 'example.org'})
                    self.assertEqual(code, 200, result)
                    self.assertFalse(result['fetched'])
                    self.assertIn(f'HTTP {status}', result['warning'])
                    self.assertIn(reason, result['warning'])
                    self.assertEqual(result['title'], 'example.org')

    def test_02_space_metadata_prefers_vector_when_png_is_first(self):
        html = ('<link rel="icon" sizes="32x32" href="/tiny.png">'
                '<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,invalid">'
                '<link rel="icon" href="logo.SVG?v=2">'
                '<link rel="apple-touch-icon" href="/touch-icon.png">')
        with patch('services.space._metadata_page', return_value=('https://example.org/pages/home', html)):
            code, result = self.call_post('/api/space/fetch_meta', body={'url': 'example.org'})
        self.assertEqual(code, 200, result)
        self.assertEqual(result['icon_url'], 'https://example.org/pages/logo.SVG?v=2')

    def test_02_space_metadata_does_not_follow_nonpublic_redirects(self):
        public = [(None, None, None, None, ('93.184.216.34', 443))]
        private = [(None, None, None, None, ('127.0.0.1', 443))]
        with patch('services.space.socket.getaddrinfo', side_effect=[public, private]), \
                patch('services.space.urllib3.HTTPSConnectionPool') as pool:
            pool.return_value.request.return_value = HTTPResponse(
                status=302, headers={'Location': 'https://another.example.org/'}, body=BytesIO(), preload_content=False)
            code, result = self.call_post('/api/space/fetch_meta', body={'url': 'example.org'})
            self.assertEqual(code, 200, result)
            self.assertFalse(result['fetched'])
            pool.assert_called_once()

    def test_02_space_metadata_supports_system_proxy_dns(self):
        address = [(None, None, None, None, ('198.18.0.7', 443))]
        response = HTTPResponse(status=200, body=BytesIO(b'<title>Example</title>'), preload_content=False)
        with patch('services.space.socket.getaddrinfo', return_value=address), \
                patch('services.space.urllib.request.getproxies', return_value={'https': 'http://127.0.0.1:8080'}), \
                patch('services.space.urllib.request.proxy_bypass', return_value=False), \
                patch('services.space.urllib3.ProxyManager') as proxy:
            proxy.return_value.request.return_value = response
            code, result = self.call_post('/api/space/fetch_meta', body={'url': 'example.org'})
            self.assertEqual(code, 200, result)
            self.assertTrue(result['fetched'])
            self.assertEqual(result['title'], 'Example')
            self.assertEqual(proxy.return_value.request.call_args.args, ('GET', 'https://example.org/'))

    # ---------- Music ----------


    # ---------- 门户与建页 ----------


    def test_retired_portal_changelog_and_album_endpoints_are_unregistered(self):
        for path in ('/api/modules', '/api/changelog'):
            with self.subTest(method='GET', path=path):
                self.assertEqual(self.call_get(path), (404, {'error': 'API not found'}))
        for path in ('/api/save_modules', '/api/save_changelog', '/api/add_category',
                     '/api/update_category', '/api/delete_category', '/api/reorder_category',
                     '/api/album/export_category', '/api/album/lock_category', '/api/album/unlock_category',
                     '/api/save_music', '/api/space/save_tree', '/api/space/update_tags', '/api/photos/register',
                     '/api/photos/update_tags_by_path', '/api/relay/archive-upload', '/api/admin/clean_data'):
            with self.subTest(method='POST', path=path):
                self.assertEqual(self.call_post(path), (404, {'error': 'API not found'}))


    # ---------- 密钥环 ----------

    def test_07_keyring_validation_and_overwrite_protection(self):
        """密钥环结构校验，未指定 force 时拦截更换 dek_id 的覆盖操作 (409)"""
        valid = {
            'v': 1, 'dek_id': '0123456789abcdef',
            'pw': {'salt': 'c2FsdDEyMzQ=', 'iter': 100000, 'wrap': 'enc:iv.cipher1'},
            'rc': {'salt': 'c2FsdDU2Nzg=', 'iter': 100000, 'wrap': 'enc:iv.cipher2'},
            'master_only': True, 'groups': {}, 'updated': 1700000000,
        }
        self.assertEqual(self.call_post('/api/crypto/keyring', body={'v': 1, 'dek_id': 'bad'})[0], 400)
        self.assertEqual(self.call_post('/api/crypto/keyring', body=dict(valid))[0], 200)
        conflict = dict(valid, dek_id='fedcba9876543210')
        self.assertEqual(self.call_post('/api/crypto/keyring', body=conflict)[0], 409)
        self.assertEqual(self.load_json(self.data_path('crypto-keyring.json'))['dek_id'], valid['dek_id'],
                         "409 拦截后原密钥环不得被改写")
        self.assertEqual(self.call_post('/api/crypto/keyring', body=dict(conflict, force=True))[0], 200)
        code, snapshot = self.call_get('/api/crypto/keyring')
        self.assertEqual(code, 200)
        self.assertEqual(snapshot['usage'], {})
        self.assertRegex(snapshot['revision'], r'^[0-9a-f]{64}$')
        updated = {**snapshot['keyring'], 'updated': 1700000001, '_expected': snapshot['revision']}
        self.assertEqual(self.call_post('/api/crypto/keyring', body=dict(updated))[0], 200)
        self.assertEqual(self.call_post('/api/crypto/keyring', body=dict(updated, updated=1700000002))[0], 409)
        from services import private_session
        with private_session.context():
            for path in ('/api/crypto/keyring', '/api/crypto/rotation'):
                code, result = self.call_post(path, body=dict(updated))
                self.assertEqual((code, result.get('code')), (403, 'private_admin_required'))

    # ---------- Janitor ----------

    def test_08_janitor_preserves_referenced_assets(self):
        """Janitor 完整保留被内联 Markdown 正文引用的图片"""
        self.add_node('n_keep', '保留笔记')
        kept = self.write_file(os.path.join(self.temp_photos, 'images', '_games', 'referenced_diagram.png'), b'PNG_DATA')
        self.cms('update', {'id': 'n_keep', 'data': {'content': '![图](photos/images/_games/referenced_diagram.png)'}})

        self.clean_data()
        self.assertTrue(os.path.isfile(kept), "被 Markdown 引用的图片不应被误删")
        self.assertIn('referenced_diagram.png', self.fetch_tree()['root'][0]['content'])

    def test_09_janitor_purges_orphan_attachments(self):
        """Janitor 精确物理删除未被引用的 _games 孤儿附件"""
        orphan = self.write_file(os.path.join(self.temp_photos, 'images', '_games', 'unused_paste.png'), b'ORPHAN')
        res = self.clean_data()
        self.assertFalse(os.path.exists(orphan), "未被任何 .md 引用的孤儿附件应被清理")
        self.assertGreaterEqual(res['deleted_files_count'], 1)

    def test_image_cleanup_preserves_index_when_source_image_is_missing(self):
        from services import photos
        row = {'id': 'missing', 'category': 'album', 'name': 'missing.jpg', 'path': 'photos/images/album/missing.jpg',
               'thumb': '', 'preview': '', 'hash': 'h1', 'created_at': 0, 'sort_order': 0, 'tags': '[]'}
        self.insert_gallery_row(**row)
        photos.sync_gallery_js()
        before = self.gallery_json()
        self.assertEqual(self.clean_data()['deleted_files_count'], 0)
        self.assertEqual(self.gallery_json(), before)

    def test_12_janitor_is_idempotent(self):
        """Janitor 连续执行两次：第二次不再删除任何文件或修复任何记录"""
        self.add_node('n_idem', '幂等笔记')
        self.write_file(os.path.join(self.temp_photos, 'images', '_games', 'orphan.png'), b'X')
        self.clean_data()
        res = self.clean_data()
        self.assertEqual(res['deleted_files_count'], 0, "第二次清理不应再删除文件")
        self.assertEqual(res.get('db_fixes_count', 0), 0, "第二次清理不应再修复记录")
        self.assertEqual(self.fetch_tree()['root'][0]['title'], '幂等笔记')

    def test_13_image_cleanup_quarantines_only_unreferenced_images(self):
        from services import data_safety, local_media, photos

        orphan_keys = ('photos/images/_games/unused.png', 'photos/thumbnails/_games/unused.webp',
                       'photos/previews/_games/unused.avif', 'photos/images/filmcovers/unused.png')
        for key in orphan_keys:
            self.write_file(self.root_path(key), b'unreferenced image')
        self.insert_gallery_row(id='unused-cover', name='unused.png', category='filmcovers', path=orphan_keys[-1], created_at=0, tags='[]')

        album_key = 'photos/images/album/album.png'
        self.insert_gallery_row(id='album-image', name='album.png', category='album', path=album_key, created_at=0, tags='[]')
        photos.sync_gallery_js()
        private_key = 'photos/images/_games/private.png'
        local_media.set_private([private_key])
        kept = [self.write_file(self.root_path(key), b'keep') for key in (
            album_key, private_key, 'photos/images/_games/diagram copy.png',
            'photos/previews/_games/diagram copy.avif', 'photos/images/_games/metadata.txt',
        )]
        self.add_node('diagram', '正文图')
        self.cms('update', {'id': 'diagram', 'data': {'content': '![图](<photos/previews/_games/diagram copy.avif>)'}})

        status, result = self.call_post('/api/admin/clean_unused_images')
        self.assertEqual(status, 200, result)
        self.assertEqual(result['deleted_files_count'], len(orphan_keys))
        self.assertTrue(all(os.path.isfile(path) for path in kept))
        self.assertTrue(all(not os.path.exists(self.root_path(key)) for key in orphan_keys))
        self.assertEqual(self.call_post('/api/admin/clean_unused_images')[1]['deleted_files_count'], 0)
        data_safety.restore_trash(result['quarantine_batch'])
        self.assertTrue(all(os.path.isfile(self.root_path(key)) for key in orphan_keys))

    def test_14_image_recovery_restores_all_batches_then_empties_trash(self):
        from services import data_safety, storage

        older, newer = 'a' * 32, 'b' * 32
        first = self.root_path('photos', 'images', '_games', 'first.jpg')
        second = self.root_path('photos', 'images', '_games', 'second.jpg')
        occupied = self.root_path('photos', 'images', '_games', 'occupied.jpg')
        for path in (first, occupied):
            data_safety.quarantine(self.write_file(path, b'old'), older)

        for path in (first, second):
            data_safety.quarantine(self.write_file(path, b'new'), newer)
        self.write_file(occupied, b'keep newer file')
        backup = self.write_file(self.root_path('_studio', '.local', 'backups', 'keep.bin'), b'backup')

        self.assertEqual(self.call_post('/api/admin/restore_cleaned_images'), (200, {'restored': 2, 'skipped': 1}))
        self.assertEqual(Path(first).read_bytes(), b'new')
        self.assertEqual(Path(second).read_bytes(), b'new')
        self.assertEqual(Path(occupied).read_bytes(), b'keep newer file')
        self.assertEqual(self.call_post('/api/admin/empty_trash'), (200, {'status': 'success', 'deleted_files_count': 4}))
        self.assertEqual(self.call_post('/api/admin/empty_trash'), (200, {'status': 'success', 'deleted_files_count': 0}))
        self.assertEqual(os.listdir(self.root_path('_studio', '.local', 'trash')), [])
        self.assertTrue(os.path.isfile(first))
        self.assertTrue(os.path.isfile(backup))
        self.assertEqual(self.call_post('/api/admin/restore_cleaned_images'), (200, {'restored': 0, 'skipped': 0}))

    def test_15_permanent_image_cleanup_leaves_no_recovery_copy(self):
        kept = self.write_file(self.root_path('photos', 'images', '_games', 'kept.jpg'), b'keep')
        unused = self.write_file(self.root_path('photos', 'images', '_games', 'unused.jpg'), b'unused')
        self.add_node('keep', '保留图片')
        self.cms('update', {'id': 'keep', 'data': {'content': '![图](photos/images/_games/kept.jpg)'}})

        self.assertEqual(self.call_post('/api/admin/delete_unused_images'), (200, {
            'deleted_files_count': 1, 'quarantine_batch': None,
        }))
        self.assertFalse(os.path.exists(unused))
        self.assertTrue(os.path.isfile(kept))
        self.assertEqual(self.call_post('/api/admin/restore_cleaned_images'), (200, {'restored': 0, 'skipped': 0}))
