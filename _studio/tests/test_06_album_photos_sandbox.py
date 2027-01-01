# -*- coding: utf-8 -*-
"""套件 06：隔离沙盒下相册分类管理、多级图像流水线、MD5 查重、R2 直传与分类加解锁迁移"""

import base64
import os
import time
import io
import uuid
from unittest import mock
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

from .helpers import make_test_png_bytes
from .sandbox import SandboxTestCase, cms, config, photos
from services import category_covers, local_media, photo_gazetteer, photo_location, resource_categories


def _gps_photo(latitude='N', longitude='E', color='blue', minutes=12, *, cleared=False):
    from PIL import ExifTags, Image
    from PIL.TiffImagePlugin import IFDRational as R
    exif = Image.Exif()
    exif[ExifTags.IFD.GPSInfo] = {
        1: latitude, 2: (R(31), R(minutes), R(9, 2)), 3: longitude, 4: (R(121), R(30), R(0)),
    }
    if cleared:
        exif[ExifTags.IFD.GPSInfo] = {1: '\x00', 2: (R(0, 0),) * 3, 3: '\x00', 4: (R(0, 0),) * 3}
    exif[274] = 6
    with io.BytesIO() as output, Image.new('RGB', (16, 24), color) as image:
        image.save(output, 'JPEG', exif=exif)
        return output.getvalue()


class Test06_AlbumAndPhotosSandbox(SandboxTestCase):
    """在隔离沙盒中测试相册分类增删改查、多级图像生成 (Origin/AVIF/WebP)、去重与物理清理"""

    def test_legacy_cloud_photo_names_follow_the_capture_time_convention(self):
        timestamp = 1766558653
        legacy_name = '8cc86517-9f20-439d-ba16-f0d0211c1018.jpg'
        local_name = '20261224_145240_1234567812344abc8def123456789abc.jpg'
        rows = [
            {'id': 'cloud', 'name': legacy_name, 'path': f'photos/images/album/{legacy_name}',
             'created_at': timestamp, 'tags': []},
            {'id': 'local', 'name': local_name, 'path': f'photos/images/album/{local_name}',
             'created_at': timestamp, 'tags': []},
        ]
        cms.save_json(photos.GALLERY_JSON_FILE, {'album': rows})
        self.assertEqual(photos.normalize_legacy_cloud_photo_names(), 1)
        renamed = self.gallery_json()['album']
        self.assertEqual(renamed[0]['name'], time.strftime('%Y%m%d_%H%M%S', time.localtime(timestamp)) + '.jpg')
        self.assertEqual(renamed[0]['path'], f'photos/images/album/{legacy_name}')
        self.assertEqual(renamed[1]['name'], local_name)
        self.assertEqual(photos.normalize_legacy_cloud_photo_names(), 0)

    def test_photo_rename_validates_timestamp_and_baseline_without_touching_media(self):
        from services import media_jobs
        from contextlib import closing

        with mock.patch.object(photos, 'DISABLE_MEDIA_SYNC', False):
            first = self.upload_png('album', 'first.png', 'red')
            code, other = self.call_post('/upload', {'category': ['album'], 'name': ['other.png'],
                                                     'dateLabel': ['20240101_121314']},
                                         file_data=make_test_png_bytes('blue'))
            self.assertEqual(code, 200, other)
        before = self.gallery_json()['album']
        original = next(row for row in before if row['id'] == first['id'])
        keys = ('path', 'thumb', 'preview')
        files = {field: os.stat(self.root_path(first[field])).st_mtime_ns for field in keys}
        pending = media_jobs.pending()
        edit = {'id': first['id'], 'name': '20240229_235959.png', 'previousName': first['name']}
        endpoint = '/api/photos/update_tags'
        for name in ('18991231_235959.png', '19000229_000000.png', '20230229_235959.png', '21000229_000000.png',
                     '100000101_000000.png', '20240229_240000.png', '20240229_235960.png',
                     '20240229_235959.jpg', '../20240229_235959.png', '20240229_235959_1.png'):
            with self.subTest(name=name):
                self.assertEqual(self.call_post(endpoint, body={**edit, 'name': name})[0], 400)
        self.assertEqual(self.call_post(endpoint, body={**edit, 'previousName': None})[0], 400)
        duplicate = {**edit, 'name': photos.display_name(other['name']), 'tags': ['不能写入']}
        self.assertEqual(self.call_post(endpoint, body=duplicate)[0], 409)
        self.assertEqual(self.gallery_json()['album'], before)
        for stem in ('19000101_000000', '20000229_120000', '21000301_000000', '24000229_123456', '99991231_235959'):
            with self.subTest(stem=stem):
                name = stem + '.png'
                self.assertEqual(self.call_post(endpoint, body={**edit, 'name': name})[0], 200)
                edit['previousName'] = name
        self.assertEqual(self.call_post(endpoint, body=edit)[0], 200)
        self.assertEqual(self.call_post(endpoint, body=edit)[0], 200)
        stale = {**edit, 'name': '20240301_000000.png', 'tags': ['不能写入']}
        self.assertEqual(self.call_post(endpoint, body=stale)[0], 409)
        self.assertEqual(self.gallery_json()['album'], [
            {**row, 'name': edit['name']} if row == original else row for row in before
        ])
        with closing(photos.get_db()) as db:
            self.assertEqual(db.execute('SELECT name FROM photos WHERE id=?', (first['id'],)).fetchone()['name'],
                             edit['name'])
        self.assertEqual({field: os.stat(self.root_path(first[field])).st_mtime_ns for field in keys}, files)
        self.assertEqual(media_jobs.pending(), pending)
        os.remove(self.root_path(first['path']))
        restored = self.upload_png('album', 'repair.png', 'red')
        self.assertEqual(restored['name'], edit['name'])
        self.assertEqual([restored[field] for field in keys], [first[field] for field in keys])

    def test_photo_exif_dates_round_trip_at_the_supported_year_limits(self):
        from PIL import Image

        for captured, label in (('1900:01:01 00:00:00', '19000101_000000'),
                                ('9999:12:31 23:59:59', '99991231_235959')):
            with self.subTest(captured=captured), io.BytesIO() as output, Image.new('RGB', (16, 16)) as image:
                exif = Image.Exif()
                exif[36867] = captured
                image.save(output, 'JPEG', exif=exif)
                _, name, timestamp = photos.new_upload_name(output.getvalue(), '.jpg', False)
                self.assertTrue(name.startswith(label + '_'))
                self.assertEqual(photos.registered_photo_name(timestamp, name), label + '.jpg')

    def test_album_upload_uses_the_shared_photo_tags_and_respects_the_setting(self):
        from PIL import Image

        with io.BytesIO() as output, Image.new('RGB', (200, 24), 'blue') as image:
            image.paste('orange', (0, 0, 104, 24))
            image.save(output, 'PNG')
            data = output.getvalue()
        query = {'category': ['album'], 'name': ['two-colors.png']}
        code, uploaded = self.call_post('/upload', query, file_data=data)
        self.assertEqual(code, 200, uploaded)
        self.assertEqual(self.gallery_json()['album'][0]['tags'], ['中', '平', '橙', '蓝'])
        self.assertEqual(self.call_post('/api/photos/update_tags', body={'id': uploaded['id'], 'tags': ['湖边']})[0], 200)
        code, repeated = self.call_post('/upload', query, file_data=data)
        self.assertEqual((code, repeated['id']), (200, uploaded['id']))
        self.assertEqual(self.gallery_json()['album'][0]['tags'], ['湖边'])

        settings = '/api/admin/site-settings'
        view_text = {'album': {'all': '测试文案'}}
        self.assertEqual(self.call_post(settings, body={'name': '测试', 'viewText': view_text})[0], 200)
        self.assertEqual(self.call_post(settings, body={'autoTags': 'false'})[0], 400)
        self.assertEqual(self.call_post(settings, body={'autoTags': False}),
                         (200, {'name': '测试', 'viewText': view_text, 'autoTags': False}))
        self.assertIs(self.call_post(settings, body={'name': '改名'})[1]['autoTags'], False)
        self.assertEqual(self.call_post('/upload', query, file_data=make_test_png_bytes('orange'))[0], 200)
        self.assertEqual(self.gallery_json()['album'][0]['tags'], [])

    def test_registered_photo_uses_current_photo_tags_and_preserves_edits(self):
        from services import relay_media
        import routes
        path = 'photos/images/album/cloud-photo.png'
        photo_id = str(uuid.uuid4())
        payload = {'scope':'photos','operation':'upload','id':'','payload':{'path':path,'name':'cloud-photo.png','photoId':photo_id}}
        query={'_relay_source':['https://relay.example'],'_relay_key':['sync_request_'+photo_id]}
        draft=relay_media.DraftImage(make_test_png_bytes('blue'),'default',None)
        with mock.patch.object(relay_media,'read',return_value=draft) as read:
            first=routes.dispatch_post('/api/relay/cloud-resource',query,payload,relay_secret='fixture')
            self.assertEqual(first[0],200,first)
            row=self.gallery_json()['album'][0]
            self.assertIn('蓝',row['tags'])
            self.assertGreater(row['width'],0)
            self.assertEqual(self.call_post('/api/photos/update_tags',body={'id':photo_id,'tags':['湖边']})[0],200)
            self.assertEqual(routes.dispatch_post('/api/relay/cloud-resource',query,payload,relay_secret='fixture'),first)
            read.assert_called_once_with(path)
        self.assertEqual(self.gallery_json()['album'][0]['tags'],['湖边'])

    def test_16_missing_upload_repairs_existing_identity_and_tags(self):
        """丢失原图后重新上传，保留原身份、三级路径、标签与已有转换格式。"""
        from PIL import Image
        payload = make_test_png_bytes('red')
        for convert in (False, True):
            with self.subTest(convert=convert):
                category = 'repair_avif' if convert else 'repair_raw'
                query = {'category': [category], 'name': ['original.png']}
                if convert:
                    query['convert'] = ['avif']
                code, uploaded = self.call_post('/upload', query, file_data=payload)
                self.assertEqual(code, 200, uploaded)
                self.call_post('/api/photos/update_tags', body={'id': uploaded['id'], 'tags': ['保留']})
                os.remove(self.root_path(uploaded['path']))
                code, repaired = self.call_post('/upload', {'category': [category], 'name': ['ignored.jpg']},
                                               file_data=payload)
                self.assertEqual(code, 200, repaired)
                for field in ('id', 'name', 'path', 'thumb', 'preview'):
                    self.assertEqual(repaired[field], uploaded[field])
                self.assert_tiers_exist(repaired)
                self.assertEqual(len(self.gallery_json()[category]), 1)
                self.assertEqual(self.gallery_json()[category][0]['tags'], ['保留'])
                with Image.open(self.root_path(repaired['path'])) as image:
                    self.assertEqual(image.format, 'AVIF' if convert else 'PNG')


    def test_14_media_regression_mixed_formats_have_independent_derivatives(self):
        """同一拍摄时间上传混合格式，不能覆盖或连带删除另一张图的衍生文件。"""
        from PIL import Image
        jpeg = io.BytesIO()
        Image.new('RGB', (40, 40), 'blue').save(jpeg, format='JPEG')
        with mock.patch.object(photos, 'get_exif_datetime', return_value=(time.localtime(1700000000), 1700000000)):
            first = self.upload_png('album', 'first.png', 'red')
            before = {}
            for field in ('path', 'thumb', 'preview'):
                with open(self.root_path(first[field]), 'rb') as source:
                    before[field] = source.read()
            code, second = self.call_post('/upload', {'category': ['album'], 'name': ['second.jpg']},
                                          file_data=jpeg.getvalue())
        self.assertEqual(code, 200, second)
        self.assertNotEqual(first['thumb'], second['thumb'])
        self.assertNotEqual(first['preview'], second['preview'])
        for image in (first, second):
            self.assertEqual(len({os.path.splitext(os.path.basename(image[field]))[0]
                                  for field in ('path', 'thumb', 'preview')}), 1)
        self.assertEqual(self.call_post('/api/photos/delete', body={'id': second['id']})[0], 200)
        for field, expected in before.items():
            with open(self.root_path(first[field]), 'rb') as source:
                self.assertEqual(source.read(), expected)

    def test_worker_filename_collision_keeps_independent_derivatives(self):
        from PIL import Image
        from services import relay_media
        import routes
        jpeg=io.BytesIO()
        Image.new('RGB',(40,40),'blue').save(jpeg,format='JPEG')
        stem='20261106_061821_1234567812344abc8def123456789abc'
        paths=[f'photos/images/album/{stem}.{extension}' for extension in ('jpg','png')]
        for path,content in zip(paths,(jpeg.getvalue(),make_test_png_bytes('red'))):
            photo_id=str(uuid.uuid4())
            draft=relay_media.DraftImage(content,'default',None)
            payload={'scope':'photos','operation':'upload','id':'','payload':{'path':path,'name':path.split('/')[-1],'photoId':photo_id}}
            query={'_relay_source':['https://relay.example'],'_relay_key':['sync_request_'+photo_id]}
            with mock.patch.object(relay_media,'read',return_value=draft):
                result=routes.dispatch_post('/api/relay/cloud-resource',query,payload,relay_secret='fixture')
            self.assertEqual(result[0],200,result)
        by_path={row['path']:row for row in self.gallery_json()['album']}
        first,second=[by_path[path] for path in paths]
        self.assertNotEqual(first['thumb'],second['thumb'])
        self.assertNotEqual(first['preview'],second['preview'])
        from pathlib import Path
        original = [Path(self.root_path(first[key])).read_bytes() for key in ('thumb', 'preview')]
        os.remove(self.root_path(second['path']))
        restored = self.upload_png('album', 'repair.png', 'red')
        for key in ('id', 'path', 'name', 'thumb', 'preview'):
            self.assertEqual(restored[key], second[key])
        self.assertEqual([Path(self.root_path(first[key])).read_bytes() for key in ('thumb', 'preview')], original)
        self.assertEqual(self.call_post('/api/photos/delete',body={'id':first['id']})[0],200)
        self.assertTrue(os.path.isfile(self.root_path(second['thumb'])))



    def assert_tiers_exist(self, up, exist=True, keys=('path', 'thumb', 'preview')):
        for key in keys:
            path = self.root_path(up[key])
            with self.subTest(tier=key, path=up[key]):
                self.assertEqual(os.path.isfile(path), exist, f"{key} 物理文件存在性不符合预期: {up[key]}")

    # ---------- 图像流水线 ----------

    def test_04_upload_generates_three_tiers(self):
        """上传图片生成原图、WebP 缩略图、AVIF 预览图并同步 photos-data.json"""
        up = self.upload_png('album', 'scenery.png', (20, 120, 220))
        self.assertEqual(up['status'], 'success')
        self.assertTrue(up['thumb'].endswith('.webp'))
        self.assertTrue(up['preview'].endswith('.avif'))
        self.assert_tiers_exist(up)
        self.assertEqual(len(self.gallery_json().get('album', [])), 1)

    def test_05_upload_deduplication(self):
        """相同 MD5 的图片重复上传触发查重秒传，不重复入库"""
        png = (100, 200, 50)
        first = self.upload_png('album', 'dup.png', png)
        second = self.upload_png('album', 'dup_copy.png', png)
        self.assertEqual(second.get('msg'), 'duplicate_found')
        self.assertEqual(first['path'], second['path'])
        self.assertEqual(len(self.gallery_json()['album']), 1)

    def test_album_deduplicates_jpeg_with_gps_values_cleared(self):
        from pathlib import Path
        import routes
        from services import media_jobs, relay_media, resource_order

        original, mobile = _gps_photo(), _gps_photo(cleared=True)
        self.assertNotEqual(original, mobile)
        query = {'category': ['album'], 'name': ['photo.jpg']}
        with mock.patch.object(photo_location, '_lookup', return_value='拍摄地点'):
            code, local = self.call_post('/upload', query, file_data=original)
        self.assertEqual(code, 200, local)
        before, = self.gallery_json()['album']
        order = resource_order.read_orders()
        path = f'photos/images/album/{uuid.uuid4().hex}.jpg'
        body = {'scope': 'photos', 'operation': 'upload', 'id': '', 'payload': {
            'path': path, 'name': 'mobile.jpg', 'photoId': str(uuid.uuid4())}}
        relay = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_' + str(uuid.uuid4())]}
        with mock.patch.object(relay_media, 'read', return_value=relay_media.DraftImage(mobile, 'default', None)):
            code, result = routes.dispatch_post('/api/relay/cloud-resource', relay, body, relay_secret='fixture')
        self.assertEqual(code, 200, result)
        self.assertEqual(result.get('msg'), 'duplicate_found')
        self.assertEqual(self.gallery_json()['album'], [before])
        self.assertEqual(resource_order.read_orders(), order)
        self.assertEqual(Path(self.root_path(local['path'])).read_bytes(), original)
        self.assertFalse(Path(self.root_path(path)).exists())
        self.assertFalse(media_jobs.pending())

        # 相同名称、尺寸和 GPS 结构，图像内容不同仍要正常入库。
        other = _gps_photo(color='red', cleared=True)
        code, second = self.call_post('/upload', query, file_data=other)
        self.assertEqual(code, 200, second)
        self.assertNotEqual(local['id'], second['id'])
        code, repeat = self.call_post('/upload', query, file_data=_gps_photo(color='red'))
        self.assertEqual(code, 200, repeat)
        self.assertEqual(repeat['id'], second['id'])
        self.assertEqual(len(self.gallery_json()['album']), 2)

    def test_06_update_tags(self):
        """更新图片标签"""
        up = self.upload_png('album', 'tagged.png', (200, 50, 100))
        cms.save_tag_categories([{'name': '地点', 'tags': ['冰岛', '挪威']}], 'photos')
        self.assertEqual(self.call_post('/api/photos/update_tags', body={'id': up['id'], 'tags': ['冰岛']})[0], 200)

    def test_photo_markdown_is_persisted_with_tags(self):
        up = self.upload_png('album', 'games.png', 'blue')
        endpoint = '/api/photos/update_tags'
        identity = {'id': up['id']}
        markdown = '第一行\n\n**第二行**'
        edit = {**identity, 'tags': ['旅行'], 'previousTags': self.gallery_json()['album'][0]['tags'],
                'customMarkdown': markdown, 'previousMarkdown': ''}
        self.assertEqual(self.call_post(endpoint, body=edit)[0], 200)
        self.assertEqual(self.call_post(endpoint, body=edit)[0], 200)

        # 单独修改标签时保留已经保存的照片想法。
        self.assertEqual(self.call_post(endpoint, body={**identity, 'tags': ['地点']})[0], 200)
        stale = {**edit, 'tags': ['旧标签'], 'previousTags': ['地点'], 'customMarkdown': '过期修改'}
        self.assertEqual(self.call_post(endpoint, body=stale)[0], 409)
        row = self.gallery_json()['album'][0]
        self.assertEqual(row['tags'], ['地点'])
        self.assertEqual(row['customMarkdown'], markdown)

        clear = {**identity, 'tags': ['地点'], 'customMarkdown': '', 'previousMarkdown': markdown}
        self.assertEqual(self.call_post(endpoint, body=clear)[0], 200)
        self.assertNotIn('customMarkdown', self.gallery_json()['album'][0])

    def test_shared_tag_renames_update_only_gallery_members(self):
        groups = [{'name': '地点', 'tags': ['旧名', '移除']}]
        cms.save_tag_categories(groups, 'photos')
        images = [self.upload_png('album', 'a.png', 'blue'), self.upload_png('album', 'b.png', 'green')]
        protected = self.upload_png('album', 'protected.png', 'red')
        attachment = self.upload_png('_games', 'diagram.png', 'yellow')
        for image in (*images, protected, attachment):
            photos.update_tags(image['id'], ['旧名', '移除', '新名'])
        local_media.set_private([protected['path']])
        endpoint = '/api/cms/tag_catalog'
        query = {'module': ['photos']}
        initial = self.call_get(endpoint, query)[1]
        self.assertEqual(initial['categories'], groups)
        catalog = {'categories': [{'name': '地点', 'tags': ['新名']}]}
        self.assertEqual(self.call_post(endpoint, query, {**catalog, 'changes': [
            {'oldName': '旧名', 'newName': '新名'}, {'oldName': '移除', 'newName': None},
        ]}), (200, catalog))
        self.assertEqual(self.call_get(endpoint, query), (200, catalog))
        rows = {row['id']: row for entries in self.gallery_json().values() for row in entries}
        for image in images:
            self.assertEqual(rows[image['id']]['tags'], ['新名'])
        for image in (protected, attachment):
            self.assertEqual(rows[image['id']]['tags'], ['旧名', '移除', '新名'])

    def test_shared_tag_group_order_is_persisted_in_one_catalog(self):
        query = {'module': ['photos']}
        endpoint = '/api/cms/tag_catalog'
        original = [{'name': '色温', 'tags': ['暖色', '未使用']}, {'name': '自然', 'tags': ['山地']}]
        cms.save_tag_categories(original, 'photos')
        self.assertEqual(self.call_get(endpoint, query)[1]['categories'], original)
        requested = {'categories': [{'name': '自然', 'tags': ['山地', '暖色']},
                                    {'name': '新分类', 'tags': []}, {'name': '色温', 'tags': ['未使用']}]}
        self.assertEqual(self.call_post(endpoint, query, requested), (200, requested))
        self.assertEqual(self.load_json(self.data_path('tags', 'photos-album-tag-categories.json')),
                         requested['categories'])

    def test_shared_photo_tag_change_rolls_back_when_catalog_write_fails(self):
        photo = self.upload_png('album', 'a.png', 'green')
        photos.update_tags(photo['id'], ['旧名'])
        original = [{'name': '地点', 'tags': ['旧名']}]
        cms.save_tag_categories(original, 'photos')
        before = self.gallery_json()
        write_json = cms.storage.write_json

        def fail_catalog(path, value):
            if os.path.basename(path) == 'photos-album-tag-categories.json':
                raise OSError('disk error')
            write_json(path, value)

        with mock.patch.object(cms.storage, 'write_json', side_effect=fail_catalog):
            code, result = self.call_post('/api/cms/tag_catalog', {'module': ['photos']}, {
                'categories': [{'name': '行程', 'tags': ['新名']}],
                'changes': [{'oldName': '旧名', 'newName': '新名'}],
            })
        self.assertEqual(code, 500, result)
        self.assertEqual(self.gallery_json(), before)
        self.assertEqual(cms.get_tag_categories('photos'), original)

    def test_resource_order_uses_shared_photo_ids(self):
        first = self.upload_png('album', 'p1.png', (10, 10, 10))
        second = self.upload_png('album', 'p2.png', (20, 20, 20))
        original = [second['id'], first['id']]
        route = '/api/catalog/resource-order'
        self.assertEqual(self.call_get(route)[1]['orders']['photos'], original)
        order = list(reversed(original))
        self.assertEqual(self.call_post(route, body={'scope': 'photos', 'previous': original, 'order': order}),
                         (200, {'order': order}))
        self.assertEqual(self.call_get(route)[1]['orders']['photos'], order)
        self.assertEqual([row['id'] for row in self.gallery_json()['album']], original)

    def test_08_delete_removes_physical_files(self):
        """删除图片同步物理删除原图、缩略图与预览图"""
        up = self.upload_png('album', 'del.png', (80, 80, 80))
        self.assertEqual(self.call_post('/api/photos/delete', body={'id': up['id']})[0], 200)
        self.assert_tiers_exist(up, exist=False)
        self.assertEqual(self.gallery_json().get('album', []), [])

    def test_09_cms_cover_upload_via_photos_pipeline(self):
        """CMS 模块封面 (literaturecovers) 复用图像流水线生成缩略图"""
        up = self.upload_png('literaturecovers', 'book.png', (150, 90, 40))
        self.assertTrue(up['thumb'].startswith('photos/thumbnails/literaturecovers/'))
        self.assert_tiers_exist(up, keys=('thumb',))


    # ---------- EXIF 拍摄地点 ----------
    def test_gps_amap_converts_original_before_tagging_and_preserves_edits(self):
        query = {'category': ['album'], 'name': ['photo.jpg'], 'convert': ['avif']}
        data = _gps_photo()
        converted = {'status': '1', 'locations': '121.5041234,31.1987654'}
        reverse = {'status': '1', 'regeocode': {
            'addressComponent': {'country': '中国', 'province': '上海市', 'city': [], 'district': '浦东新区'},
            'aois': [{'name': '园区', 'distance': '0', 'area': '10000'},
                     {'name': '附近餐厅', 'distance': '8', 'area': '100'},
                     {'name': '展览馆', 'distance': 0, 'area': '3000'}],
        }}
        with (mock.patch.dict(os.environ, {'AMAP_WEB_SERVICE_KEY': 'a' * 32}),
              mock.patch.object(photo_location.catalog_http, 'read_json', side_effect=[converted, reverse]) as request):
            code, uploaded = self.call_post('/upload', query, file_data=data)
            self.assertEqual(code, 200, uploaded)
            self.assertEqual(self.gallery_json()['album'][0]['tags'], ['暗', '冷', '蓝', '上海市 · 展览馆'])
            self.assertEqual(self.call_post('/api/photos/update_tags', body={'id': uploaded['id'], 'tags': ['自选']})[0], 200)
            self.assertEqual(self.call_post('/upload', query, file_data=data)[1]['id'], uploaded['id'])
            self.assertEqual(self.gallery_json()['album'][0]['tags'], ['自选'])
        convert, lookup = [urlsplit(call.args[0]) for call in request.call_args_list]
        self.assertEqual(parse_qs(convert.query)['coordsys'], ['gps'])
        self.assertEqual(parse_qs(convert.query)['locations'], ['121.500000,31.201250'])
        self.assertEqual(parse_qs(lookup.query)['location'], ['121.504123,31.198765'])
        self.assertEqual(parse_qs(lookup.query)['extensions'], ['all'])

    def test_gps_nominatim_keeps_signs_caches_and_skips_private_public_requests(self):
        result = {'address': {'city': '示例市', 'road': '公园路', 'house_number': '8'},
                  'category': 'tourism', 'name': '博物馆', 'lat': '-31.20125', 'lon': '-121.5'}
        query = {'category': ['album'], 'name': ['photo.jpg']}
        with (mock.patch.dict(os.environ, {'MAERS_NOMINATIM_URL': photo_location._PUBLIC_OSM,
                                           'AMAP_WEB_SERVICE_KEY': 'a' * 32}),
              mock.patch.object(photo_location, '_next_osm_request', 0),
              mock.patch.object(photo_location.catalog_http, 'read_json', return_value=result) as request):
            for color in ('blue', 'red'):
                code, response = self.call_post('/upload', query, file_data=_gps_photo('S', 'W', color))
                self.assertEqual(code, 200, response)
                self.assertEqual(self.gallery_json()['album'][0]['tags'][-1], '示例市 · 博物馆')
            self.assertIsNone(photo_location._nominatim(31, 121, private=True))
            request.assert_called_once()
            req = request.call_args.args[0]
            self.assertIn('MAERS', req.get_header('User-agent'))
            params = parse_qs(urlsplit(req.full_url).query)
            self.assertEqual((params['lat'], params['lon'], params['zoom']), (['-31.201250'], ['-121.500000'], ['18']))
            self.assertNotIn('key', params)
        self.assertEqual(photo_location._osm_label(result, -31.21, -121.5), '示例市 · 公园路')

    def test_gps_missing_invalid_disabled_and_network_failure_do_not_block_upload(self):
        query = {'category': ['album'], 'name': ['photo.jpg']}
        with (mock.patch.dict(os.environ, {'AMAP_WEB_SERVICE_KEY': 'a' * 32,
                                           'MAERS_NOMINATIM_URL': photo_location._PUBLIC_OSM}),
              mock.patch.object(photo_location, '_next_osm_request', 0),
              mock.patch.object(photo_location.catalog_http, 'read_json', side_effect=TimeoutError) as request):
            for data in (make_test_png_bytes(), _gps_photo(minutes=61), _gps_photo(latitude='?')):
                self.assertEqual(self.call_post('/upload', query, file_data=data)[0], 200)
            self.assertEqual(self.call_post('/upload', {'category': ['covers']}, file_data=_gps_photo())[0], 200)
            request.assert_not_called()
            self.assertEqual(self.call_post('/upload', query, file_data=_gps_photo())[0], 200)
            self.assertEqual(self.gallery_json()['album'][0]['tags'], ['暗', '冷', '蓝'])
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': False})[0], 200)
            self.assertEqual(self.call_post('/upload', query, file_data=_gps_photo(color='red'))[0], 200)
            self.assertEqual(self.gallery_json()['album'][0]['tags'], [])
            self.assertEqual(request.call_count, 2)

    def test_gps_upload_uses_geonames_table_when_both_services_fail(self):
        def archive(extract, entry):
            content = io.BytesIO()
            with ZipFile(content, 'w') as zipped:
                zipped.writestr(f'{extract}.txt', '\t'.join([*entry, *([''] * 10)]) + '\n')
            content.seek(0)
            return content

        with mock.patch.object(photo_gazetteer, 'urlopen', side_effect=[
            archive('cities500', ['1', 'Example Town', '', '', '31.21', '121.5', 'P', 'PPL', 'CN']),
            archive('CN', ['2', 'Museum', '', '展览馆', '31.20125', '121.5', 'S', 'MUS', 'CN']),
        ]):
            self.assertEqual(photo_gazetteer.rebuild()[0], 2)

        query = {'category': ['album'], 'name': ['photo.jpg']}
        with (mock.patch.dict(os.environ, {'AMAP_WEB_SERVICE_KEY': 'a' * 32,
                                           'MAERS_NOMINATIM_URL': photo_location._PUBLIC_OSM}),
              mock.patch.object(photo_location, '_next_osm_request', 0),
              mock.patch.object(photo_location.catalog_http, 'read_json', side_effect=TimeoutError) as request):
            code, response = self.call_post('/upload', query, file_data=_gps_photo())
            self.assertEqual(code, 200, response)
            self.assertEqual(self.gallery_json()['album'][0]['tags'][-1], '展览馆附近')
            self.assertEqual(request.call_count, 2)
        self.assertEqual(photo_gazetteer.lookup(31.21, 121.5), 'Example Town')
        self.assertIsNone(photo_gazetteer.lookup(31.5, 121.5))
        stalled = mock.Mock()
        stalled.result.side_effect = TimeoutError
        self.assertEqual(photo_location.finish_lookup(((31.21, 121.5), stalled)), 'Example Town')
        stalled.cancel.assert_called_once()

    def test_gps_nearby_business_is_not_a_reliable_venue(self):
        result = {'address': {'city': '巴黎', 'road': 'Avenue Anatole France', 'house_number': '5'},
                  'osm_type': 'node', 'category': 'amenity', 'name': 'Comptoir Gustave',
                  'lat': '48.8582276', 'lon': '2.2944994'}
        self.assertEqual(photo_location._osm_label(result, 48.85826, 2.2945), '巴黎 · 5 Avenue Anatole France')

    def test_gps_nominatim_uses_original_point_when_amap_has_no_coverage(self):
        with (mock.patch.dict(os.environ, {'AMAP_WEB_SERVICE_KEY': 'a' * 32}),
              mock.patch.object(photo_location.catalog_http, 'read_json', side_effect=[
                  {'status': '1', 'locations': '126.980000,37.565000'},
                  {'status': '1', 'regeocode': {'addressComponent': {'country': '韩国', 'province': []}}},
              ]),
              mock.patch.object(photo_location, '_nominatim', return_value='首尔 · 市政厅') as osm):
            self.assertEqual(photo_location._lookup(37.566, 126.978, False), '首尔 · 市政厅')
            osm.assert_called_once_with(37.566, 126.978, False)

    def test_gps_nominatim_spaces_requests_and_skips_during_backoff(self):
        from urllib.error import HTTPError
        limited = HTTPError('https://example.org/reverse', 429, 'Too Many Requests', {'Retry-After': '120'}, None)
        with (mock.patch.dict(os.environ, {'MAERS_NOMINATIM_URL': photo_location._PUBLIC_OSM}),
              mock.patch.object(photo_location, '_next_osm_request', 0),
              mock.patch.object(photo_location, 'time') as clock,
              mock.patch.object(photo_location.catalog_http, 'read_json',
                                side_effect=[{'address': {'city': '伦敦'}}, limited]) as request):
            clock.monotonic.side_effect = [10, 10, 10.1, 11.1, 11.1, 80]
            self.assertEqual(photo_location._nominatim(51.5, 0.1, False), '伦敦')
            with self.assertRaises(HTTPError):
                photo_location._nominatim(51.6, 0.1, False)
            clock.sleep.assert_called_once()
            self.assertAlmostEqual(clock.sleep.call_args.args[0], 1)
            self.assertIsNone(photo_location._nominatim(51.7, 0.1, False))
            self.assertEqual(request.call_count, 2)

    def test_gps_amap_connection_config_and_probe(self):
        route = '/api/catalog/amap'
        key = 'test-amap-credential'
        with (mock.patch.dict(os.environ, {'AMAP_WEB_SERVICE_KEY': ''}),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]),
              mock.patch.object(photo_location, '_amap', return_value='北京市 · 天安门') as probe):
            self.assertFalse(self.call_get(route + '/status')[1]['configured'])
            self.assertEqual(self.call_post(route + '/config', body={'token': key}),
                             (200, {'configured': True, 'localConfigured': True, 'source': 'local'}))
            code, result = self.call_post(route + '/test', body={})
            self.assertEqual(code, 200, result)
            self.assertEqual(probe.call_args.args[-1], key)
            probe.side_effect = ValueError(key)
            code, result = self.call_post(route + '/test', body={})
            self.assertEqual(code, 502)
            self.assertNotIn(key, str(result))
            self.assertFalse(self.call_post(route + '/config', body={'remove': True})[1]['configured'])
