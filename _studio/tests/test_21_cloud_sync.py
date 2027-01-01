"""Live admin relay contracts using isolated local data and an in-memory Worker namespace."""

import hashlib
import io
import json
import time
from types import SimpleNamespace
from unittest import mock
from botocore.exceptions import EndpointConnectionError

from catalog_server import CatalogHandler
from .helpers import make_test_png_bytes
from .node_runtime import MOCK_KV, NodeTestCase
from .sandbox import SandboxTestCase, named_bucket_config, routes
from .test_17_tmdb import metadata
from services import cloud_resources, cms_editor, media_jobs, music, musicdl_catalog, space
from services.media_store import get_store as configured_media_store


class Test21_CloudResources(SandboxTestCase):
    def merge(self, body, key):
        return routes.dispatch_post('/api/relay/cloud-resource', {
            '_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_' + key],
        }, body, relay_secret='fixture')

    def test_cloud_local_media_drafts_register_uploaded_files(self):
        import config
        from pathlib import Path
        from services import local_av, radio_catalog, relay_media, resource_categories

        audio_id, video_id, radio_id = 'a' * 32, 'b' * 32, 'c' * 32
        cover = make_test_png_bytes()
        files = {
            f'audios/{audio_id}.mp3': b'cloud-audio-bytes',
            f'library/audios/{audio_id}.webp': cover,
            f'videos/{video_id}.mp4': b'cloud-video-bytes',
            f'library/videos/{video_id}.webp': cover,
            f'audios/{radio_id}.mp3': b'cloud-radio-bytes',
            f'library/audios/{radio_id}.webp': cover,
        }
        with mock.patch.object(relay_media, 'active', return_value=True), \
             mock.patch.object(relay_media, 'read_media', side_effect=files.get):
            code, result = self.merge({'scope': 'music', 'id': 'local:' + audio_id, 'create': True, 'previous': None,
                'changes': {'title': '云端音频', 'artist': '歌手', 'album': '专辑',
                            'cover': f'library/audios/{audio_id}.webp', 'media': f'audios/{audio_id}.mp3'}}, 'cloud-audio')
            self.assertEqual(code, 200, result)
            track = next(row for row in musicdl_catalog.tracks()['tracks'] if row['id'] == 'local:' + audio_id)
            self.assertEqual(track['media'], f'audios/{audio_id}.mp3')
            self.assertEqual(track['cover'], f'library/audios/{audio_id}.webp')
            self.assertTrue((Path(config.PROJECT_ROOT) / track['media']).is_file())
            self.assertTrue((Path(config.PROJECT_ROOT) / local_av.cover_photo_key('audio', track['cover'])).is_file())

            video_media = f'videos/{video_id}.mp4'
            code, result = self.merge({'scope': 'video', 'id': video_media, 'create': True, 'previous': None,
                'changes': {'title': '云端视频', 'media': video_media, 'cover': '',
                            'tags': [], 'customMarkdown': '视频简介'}}, 'cloud-video')
            self.assertEqual(code, 200, result)
            video = next(row for row in music.bili_videos()['videos'] if row.get('media') == video_media)
            self.assertEqual(video.get('customMarkdown'), '视频简介')
            self.assertTrue((Path(config.PROJECT_ROOT) / video_media).is_file())

            show_id = 'podcast:local:' + radio_id
            category_id = 'd' * 32
            resource_categories.save_category('radio', {'id': category_id, 'previous': None,
                'data': {'title': '云端电台', 'items': []}})
            show = {'id': show_id, 'kind': 'podcast', 'source': 'local', 'title': '云端频道', 'author': '作者',
                    'cover': f'library/audios/{radio_id}.webp', 'url': '', 'customMarkdown': '',
                    'episodes': [{'id': radio_id, 'title': '云端单集', 'url': '',
                                  'audioUrl': f'library/audios/{radio_id}.mp3', 'duration': None, 'playable': True}],
                    'tags': []}
            code, result = self.merge({'scope': 'radio', 'id': show_id, 'create': True, 'previous': None,
                'changes': {'kind': 'podcast', 'source': 'local', 'item': show, 'categoryId': category_id}}, 'cloud-radio')
            self.assertEqual(code, 200, result)
            saved = next(row for row in radio_catalog.library()['shows'] if row['id'] == show_id)
            self.assertEqual((saved['title'], saved['episodes'][0]['title']), ('云端频道', '云端单集'))
            self.assertEqual(saved['episodes'][0]['audioUrl'], f'library/audios/{radio_id}.mp3')
            self.assertTrue((Path(config.PROJECT_ROOT) / 'audios' / f'{radio_id}.mp3').is_file())
            self.assertIn(show_id, next(row for row in resource_categories.read_categories('radio')['categories']
                                        if row['id'] == category_id)['items'])
            edit = {'scope': 'radio', 'id': show_id, 'create': False, 'previous': {'title': saved['title']},
                    'changes': {'title': '新云端频道'}}
            self.assertEqual(self.merge(edit, 'cloud-radio-channel')[0], 200)
            self.assertEqual(self.merge({**edit, 'changes': {'title': '过期频道'}}, 'cloud-radio-stale')[0], 409)
            updated = next(row for row in radio_catalog.library()['shows'] if row['id'] == show_id)
            self.assertEqual(updated, {**saved, 'title': '新云端频道'})


    def test_cloud_category_series_and_scoped_tag_updates(self):
        from services import resource_categories as categories, resource_order, cms
        import base64
        identity, other = 'c' * 32, 'b' * 32
        for number in ('1', '2'):
            created = {'scope': 'games', 'id': 'n_game' + number, 'create': True, 'previous': None,
                       'changes': {'title': '游戏' + number, 'tags': ['策略'], 'content': ''}}
            self.assertEqual(self.merge(created, 'create' + number)[0], 200)

        def apply(operation, key, payload, target=identity, expected=200):
            action = {'scope': 'games', 'id': target, 'operation': operation, 'payload': payload}
            code, result = self.merge(action, key)
            self.assertEqual(code, expected, result)
            if expected == 200:
                self.assertEqual(result, {'status': 'success'})

        def read():
            return next(row for row in categories.read_categories('games')['categories'] if row['id'] == identity)

        apply('category', 'new', {'previous': None, 'data': {'title': '收藏', 'items': ['n_game1']}})
        apply('category', 'other', {'previous': None, 'data': {'title': '其它', 'items': []}}, other)
        apply('category-order', 'sort', {'previous': [identity, other], 'order': [other, identity]}, '')
        apply('attach', 'attach', {'itemId': 'n_game2'})
        # A retired resource still referenced on disk is omitted by the published index.
        from services import storage
        index = categories._read_index()
        entry = next(row for row in index['games'] if row['id'] == identity)
        entry['items'].append('n_retired')
        entry['itemOrder'] = ['n_retired']
        storage.write_json(str(categories._index_path()), index)
        apply('item-order', 'internal', {'previous': [], 'order': ['n_game2', 'n_game1']})
        self.assertEqual(read()['itemOrder'], ['n_game2', 'n_game1'])
        self.assertEqual(resource_order.read_orders()['games'], ['n_game2', 'n_game1'])
        original = hashlib.sha256(b'["n_game2","n_game1"]').hexdigest()
        apply('order', 'order', {'previous': [], 'order': ['n_game1', 'n_game2'], 'version': original}, '')
        apply('order', 'outdated', {'previous': [], 'order': ['n_game2', 'n_game1'], 'version': original}, '', 409)
        self.assertEqual(resource_order.read_orders()['games'], ['n_game1', 'n_game2'])
        previous = read()
        apply('category', 'title', {'previous': previous, 'data': {'title': '新名称'}})
        apply('category', 'conflict', {'previous': previous, 'data': {'title': '旧版本'}}, expected=409)
        apply('category', 'text', {'previous': previous, 'data': {'content': '# 云端文本'}})
        apply('category', 'cover', {'previous': read(), 'data': {}, 'coverItemId': 'n_game1'})
        self.assertEqual(read()['title'], '新名称')
        self.assertEqual(read()['coverItemId'], 'n_game1')
        self.assertEqual(read()['content'], '# 云端文本')
        apply('category', 'image', {'previous': read(), 'data': {},
                                   'image': base64.b64encode(make_test_png_bytes()).decode(),
                                   'coverPosition': {'x': 10, 'y': 50}})
        self.assertTrue(read()['cover'].endswith('.png'))
        self.assertEqual(read()['coverPosition']['x'], 10)
        from services import category_covers
        self.assertEqual(set(category_covers.keys(read()['cover'])), category_covers.public_cover_keys())
        self.assertEqual(cloud_resources.publish_images()['completed'], 3)
        self.assertEqual(cloud_resources.publish_images()['completed'], 0)
        apply('category', 'partial', {'previous': {**read(), 'items': ['n_game1']}, 'data': {'items': []}})
        self.assertEqual(read()['items'], ['n_game2'])
        apply('tags', 'tags', {'categories': [{'name': '玩法', 'tags': ['策略类']}],
                               'changes': [{'oldName': '策略', 'newName': '策略类'}],
                               'previousCategories': cms.get_tag_catalog('games')['categories']}, '')
        self.assertEqual(cms_editor.document('games', 'n_game2')['tags'], ['策略类'])
        self.assertEqual(cms.get_tag_catalog('games')['categories'][0]['name'], '玩法')
        apply('category', 'delete', {'previous': read(), 'data': None})
        self.assertEqual([row['id'] for row in categories.read_categories('games')['categories']], [other])

    def test_upload_in_new_album_retains_identity_notes_and_membership(self):
        from services import resource_categories as categories, relay_media, photos, media_store
        from uuid import uuid4
        identity, photo_id = 'd' * 32, str(uuid4())
        path = 'photos/images/album/20261111_101010_example.png'
        album = {'scope': 'photos', 'id': identity, 'operation': 'category',
                 'payload': {'previous': None, 'data': {'title': '云端相册', 'items': []}}}
        self.assertEqual(self.merge(album, 'album')[0], 200)
        upload = {**album, 'operation': 'upload', 'payload': {'photoId': photo_id, 'path': path, 'name': '示例.png'}}
        image = relay_media.DraftImage(make_test_png_bytes(), media_store.DEFAULT_BUCKET, None)
        with (mock.patch.object(relay_media, 'read', return_value=image) as read,
              mock.patch.object(photos, 'get_exif_datetime', return_value=(time.localtime(1700000000), 1700000000)),
              mock.patch('services.photo_location._coordinates', return_value=(31, 121)),
              mock.patch('services.photo_location._lookup', return_value='上海市 · 展览馆')):
            code, result = self.merge(upload, 'upload')
            self.assertEqual(code, 200, result)
            self.assertEqual(self.merge(upload, 'upload'), (code, result))
            read.assert_called_once_with(path)
        category = categories.read_categories('photos')['categories'][0]
        self.assertEqual(category['items'], [photo_id])
        notes = {'scope': 'photos', 'id': photo_id, 'operation': 'photo-notes',
                 'payload': {'id': photo_id, 'path': path, 'tags': ['云端'], 'previousTags': [],
                             'customMarkdown': '图片正文', 'previousMarkdown': ''}}
        code, result = self.merge(notes, 'notes')
        self.assertEqual(code, 200, result)
        row = photos.read_gallery_source()['album'][0]
        self.assertEqual(row['id'], photo_id)
        self.assertEqual(row['name'], time.strftime('%Y%m%d_%H%M%S', time.localtime(1700000000)) + '.png')
        self.assertIn('云端', row['tags'])
        self.assertIn('上海市 · 展览馆', row['tags'])
        self.assertEqual(row['customMarkdown'], '图片正文')
        cover = {**album, 'payload': {'previous': category, 'data': {}, 'coverItemId': photo_id}}
        self.assertEqual(self.merge(cover, 'album-cover')[0], 200)
        self.assertEqual(categories.read_categories('photos')['categories'][0]['coverItemId'], photo_id)
        self.assertEqual(self.merge({**upload, 'id': 'f' * 32}, 'unknown')[0], 409)
        self.assertEqual(self.merge({**upload, 'operation': 'unknown'}, 'invalid')[0], 400)

        removal = {'scope': 'photos', 'id': photo_id, 'operation': 'delete-resource',
                   'payload': {'itemId': photo_id, 'uploaded': True, 'previous': {
                       'name': path.rsplit('/', 1)[-1], 'tags': ['云端'], 'customMarkdown': '图片正文'}}}
        self.assertEqual(self.merge(removal, 'photo-delete'), (200, {'status': 'success'}))
        self.assertEqual(self.merge(removal, 'photo-delete')[0], 200)
        self.assertFalse(photos.read_gallery_source().get('album'))
        category = categories.read_categories('photos')['categories'][0]
        self.assertEqual(category['items'], [])
        self.assertNotIn('coverItemId', category)

    def test_cloud_photo_duplicate_reuses_local_original_and_resolves_later_drafts(self):
        from pathlib import Path
        from uuid import uuid4
        from services import relay_media, resource_categories, resource_favorites, resource_order

        local = self.upload_png('album', 'local.png', 'blue')
        original, = self.gallery_json()['album']
        content = Path(self.root_path(local['path'])).read_bytes()
        album, photo_id = uuid4().hex, str(uuid4())
        path = f'photos/images/album/{uuid4().hex}.png'
        category = {'scope': 'photos', 'id': album, 'operation': 'category',
                    'payload': {'previous': None, 'data': {'title': '旅行', 'items': []}}}
        self.assertEqual(self.merge(category, 'create')[0], 200)
        upload = {**category, 'operation': 'upload', 'payload': {'photoId': photo_id, 'path': path, 'name': 'cloud.png'}}
        headers = {'X-Maers-Image-Size': str(len(content)), 'X-Maers-Bucket': 'default'}
        order = resource_order.read_orders()
        with mock.patch.object(relay_media, '_download', return_value=(content, headers)) as read:
            code, result = self.merge(upload, 'upload')
            self.assertEqual(code, 200, result)
            self.assertEqual(result['msg'], 'duplicate_found')
            self.assertEqual(result['_draft_media'], [path])
            self.assertEqual(self.merge(upload, 'upload'), (code, result))
            read.assert_called_once()
        self.assertEqual(self.gallery_json()['album'], [original])
        self.assertEqual(resource_order.read_orders(), order)
        self.assertFalse(Path(self.root_path(path)).exists())
        self.assertFalse(media_jobs.pending())
        current, = resource_categories.read_categories('photos')['categories']
        self.assertEqual(current['items'], [local['id']])

        notes = {'scope': 'photos', 'operation': 'photo-notes', 'id': photo_id,
                 'payload': {'id': photo_id, 'path': path, 'customMarkdown': '云端补记', 'previousMarkdown': ''}}
        self.assertEqual(self.merge(notes, 'notes')[0], 200)
        self.assertEqual(self.gallery_json()['album'], [{**original, 'customMarkdown': '云端补记'}])
        cover = {**category, 'payload': {'previous': {**current, 'items': [photo_id]}, 'data': {},
                                         'coverItemId': photo_id}}
        self.assertEqual(self.merge(cover, 'cover')[0], 200)
        self.assertEqual(resource_categories.read_categories('photos')['categories'][0]['coverItemId'], local['id'])
        order = {**category, 'operation': 'item-order', 'payload': {'previous': [], 'order': [photo_id, local['id']]}}
        self.assertEqual(self.merge(order, 'order')[0], 200)
        self.assertEqual(resource_categories.read_categories('photos')['categories'][0]['itemOrder'], [local['id']])
        favorite = {'scope': 'photos', 'operation': 'favorite', 'id': photo_id, 'payload': {'saved': True}}
        self.assertEqual(self.merge(favorite, 'favorite')[0], 200)
        self.assertEqual(resource_favorites.read()['photos'], [local['id']])
        delete = {'scope': 'photos', 'id': photo_id, 'operation': 'delete-resource',
                  'payload': {'itemId': photo_id, 'uploaded': True, 'previous': {
                      'name': Path(path).name, 'customMarkdown': '云端补记', 'tags': []}}}
        self.assertEqual(self.merge(delete, 'delete')[0], 200)
        self.assertEqual(resource_categories.read_categories('photos')['categories'][0]['items'], [])
        self.assertEqual(self.gallery_json()['album'], [{**original, 'customMarkdown': '云端补记'}])
        self.assertEqual(Path(self.root_path(local['path'])).read_bytes(), content)

    def test_cloud_photo_duplicate_repairs_missing_original_and_keeps_different_bytes(self):
        from pathlib import Path
        from uuid import uuid4
        from services import photos, relay_media, storage

        local = self.upload_png('album', 'same.png', 'blue')
        original, = self.gallery_json()['album']
        target = Path(self.root_path(local['path']))
        content = target.read_bytes()
        target.unlink()

        def merge_photo(data, key):
            path = f'photos/images/album/{uuid4().hex}.png'
            upload = {'scope': 'photos', 'id': '', 'operation': 'upload',
                      'payload': {'photoId': str(uuid4()), 'path': path, 'name': 'same.png'}}
            with mock.patch.object(relay_media, 'read', return_value=relay_media.DraftImage(data, 'default', None)):
                return self.merge(upload, key)

        self.assertEqual(merge_photo(content, 'restore')[0], 200)
        self.assertEqual(target.read_bytes(), content)
        self.assertEqual(self.gallery_json()['album'], [original])
        original.pop('hash')
        storage.write_json(photos.GALLERY_JSON_FILE, {'album': [original]})
        self.assertEqual(merge_photo(content, 'legacy')[1]['msg'], 'duplicate_found')
        self.assertEqual(self.gallery_json()['album'], [original])
        self.assertEqual(merge_photo(make_test_png_bytes('red'), 'different')[0], 200)
        self.assertEqual(len(self.gallery_json()['album']), 2)

    def test_cloud_photo_duplicate_respects_private_scope_and_rolls_back_on_receipt_failure(self):
        from pathlib import Path
        from uuid import uuid4
        from services import local_media, relay_media, resource_categories, storage

        local = self.upload_png('album', 'local.png', 'blue')
        content = Path(self.root_path(local['path'])).read_bytes()
        album = uuid4().hex
        resource_categories.save_category('photos', {'id': album, 'previous': None, 'data': {'title': '旅行', 'items': []}})
        upload = {'scope': 'photos', 'id': album, 'operation': 'upload', 'payload': {
            'photoId': str(uuid4()), 'path': f'photos/images/album/{uuid4().hex}.png', 'name': 'cloud.png'}}
        write_json = storage.write_json

        def fail_receipt(path, data):
            if str(path).endswith('.relay-receipts.json'):
                raise OSError('回执写入失败')
            return write_json(path, data)

        with mock.patch.object(relay_media, 'read', return_value=relay_media.DraftImage(content, 'default', None)):
            local_media.set_private([local['thumb']])
            self.assertEqual(self.merge(upload, 'upload')[0], 409)
            local_media.set_private([local['thumb']], False)
            with mock.patch.object(storage, 'write_json', side_effect=fail_receipt):
                self.assertEqual(self.merge(upload, 'upload')[0], 500)
            self.assertEqual(resource_categories.read_categories('photos')['categories'][0]['items'], [])
            self.assertEqual(self.merge(upload, 'upload')[1]['msg'], 'duplicate_found')
        self.assertEqual(resource_categories.read_categories('photos')['categories'][0]['items'], [local['id']])
        self.assertEqual(len(self.gallery_json()['album']), 1)

    def test_cloud_photo_rename_before_and_after_publication_uses_upload_time_and_baseline(self):
        from services import photos, relay_media, storage
        from contextlib import closing
        from datetime import datetime, timezone
        from uuid import uuid4

        photo_id = str(uuid4())
        storage_name = '20240229_121314_' + uuid4().hex + '.png'
        path = 'photos/images/album/' + storage_name
        self.assertEqual(photos._cloud_upload_time(storage_name),
                         datetime(2024, 2, 29, 12, 13, 14, tzinfo=timezone.utc).timestamp())
        upload = {'scope': 'photos', 'id': '', 'operation': 'upload', 'payload': {
            'photoId': photo_id, 'name': '手机照片.png', 'path': path}}
        query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_upload'],
                 '_relay_timestamp': ['1700000000123']}
        image = relay_media.DraftImage(make_test_png_bytes('blue'), 'default', None)
        with mock.patch.object(relay_media, 'read', return_value=image) as read:
            result = routes.dispatch_post('/api/relay/cloud-resource', query, upload, relay_secret='fixture')
            self.assertEqual(result[0], 200, result)
            self.assertEqual(self.merge(upload, 'upload'), result)
            read.assert_called_once_with(path)
        row, = self.gallery_json()['album']
        self.assertEqual(row['created_at'], 1700000000.123)
        self.assertEqual(row['name'], time.strftime('%Y%m%d_%H%M%S', time.localtime(row['created_at'])) + '.png')
        rename = {'id': photo_id, 'name': '24000229_121314.png', 'previousName': storage_name}
        notes = {'scope': 'photos', 'id': photo_id, 'operation': 'photo-notes', 'payload': {**rename, 'path': path}}
        self.assertEqual(self.merge(notes, 'rename')[0], 200)
        self.assertEqual(self.gallery_json()['album'], [{**row, 'name': rename['name']}])
        stale = {**notes, 'payload': {**notes['payload'], 'name': '20240506_111111.png'}}
        self.assertEqual(self.merge(stale, 'rename-stale')[0], 409)
        removal = {'scope': 'photos', 'id': photo_id, 'operation': 'delete-resource',
                   'payload': {'itemId': photo_id, 'uploaded': True, 'previous': {
                       'name': storage_name, 'tags': [], 'customMarkdown': ''}}}
        self.assertEqual(self.merge(removal, 'stale-delete')[0], 409)
        existing = {'scope': 'photos', 'id': photo_id, 'create': False, 'previous': {},
                    'changes': {**rename, 'previousName': rename['name'], 'name': '20241212_123456.png',
                                'tags': ['新标签'], 'previousTags': row['tags']}}
        write_json = storage.write_json

        def fail_receipt(path, data):
            if str(path).endswith('.relay-receipts.json'):
                raise OSError('回执写入失败')
            return write_json(path, data)

        with mock.patch.object(storage, 'write_json', side_effect=fail_receipt):
            self.assertEqual(self.merge(existing, 'existing')[0], 500)
        self.assertEqual(self.gallery_json()['album'], [{**row, 'name': rename['name']}])
        with closing(photos.get_db()) as db:
            self.assertEqual(db.execute('SELECT name FROM photos WHERE id=?', (photo_id,)).fetchone()['name'],
                             rename['name'])
        self.assertEqual(self.merge(existing, 'existing')[0], 200)
        self.assertEqual(photos.read_gallery_source()['album'], [
            {**row, 'name': '20241212_123456.png', 'tags': ['新标签']}])


    def test_encrypted_album_upload_and_scoped_tags(self):
        import base64
        from uuid import uuid4
        from services import crypto_keyring, private_session, relay_media, media_store, photos, resource_categories
        group, identity = 'g_' + 'f' * 32, 'd' * 32
        main = base64.b64encode(b'm' * 32).decode()
        raw = base64.b64encode(b'g' * 32).decode()
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': private_session.key_identity(main), 'pw': slot, 'rc': slot,
                'groups': {group: {'v': 1, 'name': '相册组', 'dek_id': private_session.key_identity(raw),
                                   'pw': slot, 'master_wrap': 'enc:YQ==.Yg=='}}}
        self.assertEqual(crypto_keyring.save(ring)[0], 200)
        image = relay_media.DraftImage(make_test_png_bytes(), media_store.DEFAULT_BUCKET, None)
        path, photo_id = 'photos/images/_cloud_private/' + str(uuid4()) + '.png', str(uuid4())

        def submit(operation, payload):
            draft = {'scope': 'photos', 'id': identity, 'operation': operation, 'payload': payload}
            wrapped = {'group': group, 'enc': private_session.crypt('encrypt', [draft], group)[0]}
            code, result = self.merge(wrapped, 'protected-' + operation)
            self.assertEqual(code, 200, result)
            self.assertNotIn('私密', json.dumps(result, ensure_ascii=False))

        with private_session.context():
            private_session.start({'keys': {'default': main, group: raw}})
            submit('category', {'previous': None, 'data': {'group': group, 'title': '私密相册', 'items': []}})
            with mock.patch.object(relay_media, 'read', return_value=image) as read:
                submit('upload', {'photoId': photo_id, 'path': path, 'name': '私密.png'})
                read.assert_called_once_with(path, group)
            self.assertRegex(photos.read_gallery_source()['album'][0]['name'], r'^\d{8}_\d{6}\.png$')
            code, baseline = resource_categories.category_tags('photos', identity)
            self.assertEqual(code, 200)
            tag = baseline['tags'][0]
            submit('category-tags', {'previousCategories': baseline['categories'],
                                    'tags': baseline['tags'], 'members': [photo_id],
                                    'changes': [{'oldName': tag, 'newName': '私密标签'}],
                                    'categories': [{'name': '私密分组', 'tags': ['私密标签']}]})
            self.assertIn('私密标签', photos.read_gallery_source()['album'][0]['tags'])
            clear = {'scope': 'photos', 'id': identity, 'operation': 'attach', 'payload': {'itemId': photo_id}}
            self.assertEqual(self.merge(clear, 'invalid-clear')[0], 409)
        private_session.close({})
        row = photos.read_gallery_source()['album'][0]
        keys = {row[field] for field in ('path', 'thumb', 'preview')}
        self.assertTrue(keys.isdisjoint(self.mock_s3.buckets['pub-bucket']))
        removal = {'scope': 'photos', 'id': photo_id, 'operation': 'delete-resource',
                   'payload': {'itemId': photo_id, 'previous': {'name': row['name'],
                       'tags': json.loads(row['tags']) if isinstance(row['tags'], str) else row['tags'], 'customMarkdown': ''}}}
        self.assertEqual(self.merge(removal, 'cleartext-delete')[0], 409)
        with private_session.context():
            private_session.start({'keys': {'default': main, group: raw}})
            wrapped = {'group': group, 'enc': private_session.crypt('encrypt', [removal], group)[0]}
            self.assertEqual(self.merge(wrapped, 'protected-delete'), (200, {'status': 'success'}))
        private_session.close({})
        self.assertFalse(photos.read_gallery_source().get('album'))

    def test_work_merge_preserves_local_edits_and_replays_once(self):
        base = {'scope': 'videos', 'id': 'n_cloud_work', 'create': True, 'previous': None,
                'changes': {'title': '云端作品', 'content': '云端正文', 'tags': ['电影']}}
        self.assertEqual(self.call_post('/api/relay/cloud-resource', body=base)[0], 400)
        status, created = self.merge(base, 'work-create')
        self.assertEqual(status, 200, created)
        self.assertEqual(self.merge(base, 'work-create'), (status, created))
        self.assertEqual(created['content'], '云端正文')

        existing = {**created, 'coverVersion': hashlib.sha256(b'').hexdigest()}
        self.assertEqual(cms_editor.save('videos', {
            'id': base['id'], 'create': False, 'previous': created, 'data': {'title': '电脑标题'},
        })[0], 200)
        edit = {**base, 'create': False, 'previous': existing, 'changes': {'content': '新正文'}}
        self.assertEqual(self.merge(edit, 'work-edit')[0], 200)
        conflict = {**edit, 'changes': {'title': '云端标题'}}
        self.assertEqual(self.merge(conflict, 'work-conflict')[0], 409)
        result = cms_editor.document('videos', base['id'])
        self.assertEqual((result['title'], result['content']), ('电脑标题', '新正文'))

    def test_collection_writers_accept_cloud_drafts(self):
        fixtures = {
            'music': ('netease:42', {'title': '单曲', 'artist': '', 'album': '', 'cover': '', 'tags': [], 'customMarkdown': '笔记'}),
            'video': ('n_clip', {'title': '视频', 'url': 'https://www.bilibili.com/video/BV1ab411c7mD/',
                                 'tags': ['视频'], 'customMarkdown': '简介'}),
            'space': ('n_site', {'name': '网站', 'url': 'https://example.com/', 'tags': [], 'content': '',
                                 'icon': ''}),
        }
        for scope, (identity, changes) in fixtures.items():
            status, result = self.merge({'scope': scope, 'id': identity, 'create': True, 'previous': None,
                                         'changes': changes}, scope)
            self.assertEqual(status, 200, result)
        self.assertEqual(musicdl_catalog.tracks()['tracks'][0]['customMarkdown'], '笔记')
        self.assertEqual(music.bili_videos()['videos'][0]['tags'], ['视频'])
        self.assertEqual(space.bookmarks()['root'][0]['id'], 'n_site')

    def test_cloud_music_tags_remain_the_baseline_from_collection(self):
        item = {'title': '歌曲', 'artist': '歌手', 'album': '专辑', 'cover': '', 'tags': ['流行', '欢快']}
        draft = {'scope': 'music', 'id': 'qq:sample', 'create': True, 'changes': item, 'previous': None}
        with mock.patch.object(musicdl_catalog, '_run_musicdl') as worker:
            self.assertEqual(self.merge(draft, 'music-create')[0], 200)
            worker.assert_not_called()
            edit = {**draft, 'create': False, 'changes': {'tags': ['流行']}, 'previous': {'tags': item['tags']}}
            self.assertEqual(self.merge(edit, 'music-tags')[1]['tracks'][0]['tags'], ['流行'])

    def test_cloud_radio_tags_remain_the_baseline_from_collection(self):
        from services import radio_catalog

        item = {'id': 'audiobook:ximalaya:42:51', 'title': '节目', 'url': 'https://www.ximalaya.com/album/42',
                'sourceGenres': ['科幻'], 'tags': ['科幻', '中国科幻']}
        selection = {'id': '51', 'page': 1, 'catalog': 'ximalaya'}
        draft = {'scope': 'radio', 'id': item['id'], 'create': True, 'previous': None,
                 'changes': {'kind': 'audiobook', 'source': 'ximalaya', 'item': item, 'episodeSelection': selection}}
        rows = [{'trackId': 52, 'trackName': '新首集'}, {'trackId': 51, 'trackName': '收录时的首集'}]
        with mock.patch.object(radio_catalog, '_ximalaya', return_value={'rows': rows}):
            code, show = self.merge(draft, 'radio-create')
            self.assertEqual((code, show['tags']), (200, item['tags']))
            self.assertEqual((show['id'], show['episodes'][0]['id']), (item['id'], selection['id']))
            self.assertNotIn('sourceGenres', show)
            edit = {**draft, 'create': False, 'changes': {'tags': ['科幻']}, 'previous': {'tags': item['tags']}}
            self.assertEqual(self.merge(edit, 'radio-tags')[0], 200)
            self.assertEqual(radio_catalog.library()['shows'][0]['tags'], ['科幻'])
            rename = {**edit, 'changes': {'title': '改频道'}, 'previous': {'title': show['title']}}
            self.assertEqual(self.merge(rename, 'radio-source-title')[0], 400)

    def test_cloud_radio_merge_preserves_the_selected_episode(self):
        from services import radio_catalog

        channel_id = 'podcast:ximalaya:42'
        item = {'id': f'{channel_id}:52', 'title': '节目', 'url': 'https://www.ximalaya.com/album/42', 'tags': []}
        selection = {'id': '52', 'page': 2, 'catalog': 'ximalaya'}
        draft = {'scope': 'radio', 'id': item['id'], 'create': True, 'previous': None,
                 'changes': {'kind': 'podcast', 'source': 'ximalaya', 'item': item, 'episodeSelection': selection}}
        rows = [{'trackId': 51, 'trackName': 'Part one'}, {'trackId': 52, 'trackName': 'Selected'}]
        with mock.patch.object(radio_catalog, '_ximalaya', return_value={'rows': rows}) as lookup:
            code, show = self.merge(draft, 'radio-episode')
            lookup.assert_called_once_with('episodes', id='42', page=2)
            self.assertEqual((code, show['id']), (200, draft['id']))
            self.assertEqual([episode['id'] for episode in show['episodes']], ['52'])
            new_id = f'{channel_id}:51'
            next_draft = {**draft, 'id': new_id, 'changes': {**draft['changes'], 'item': {**item, 'id': new_id},
                                                           'episodeSelection': {**selection, 'id': '51'}}}
            wrong_id = f'{channel_id}:53'
            for identity in (wrong_id, channel_id):
                wrong = {**draft, 'id': identity, 'changes': {**draft['changes'], 'item': {**item, 'id': identity}}}
                self.assertEqual(self.merge(wrong, f'radio-bad-id-{identity}')[0], 400)
            code, collected = self.merge(next_draft, 'radio-second-episode')
            self.assertEqual((code, collected['id']), (200, new_id))
            self.assertEqual([episode['id'] for episode in collected['episodes']], ['51'])
            self.assertEqual(self.merge(draft, 'radio-duplicate-episode')[0], 409)
            self.assertEqual({row['id'] for row in radio_catalog.library()['shows']}, {draft['id'], new_id})

    def test_cloud_resource_deletions_check_baselines_and_clear_categories(self):
        from services import radio_catalog, resource_categories as categories, storage

        track_id = 'netease:42'
        musicdl_catalog.save_track({'item': {'id': track_id, 'title': '单曲', 'artist': '歌手', 'album': '', 'cover': ''}})
        show = {'id': 'podcast:itunes:42:51', 'kind': 'podcast', 'source': 'itunes', 'title': '节目', 'url': 'https://example.com/radio',
                'episodes': [{'id': '51'}], 'tags': [], 'customMarkdown': '节目简介'}
        storage.write_json(str(radio_catalog._path()), {'shows': [show]})
        video_id = 'BV1ab411c7mD'
        for identity, title in ((video_id, '目标视频'), ('BV1ab411c7mE', '保留视频')):
            music._append_video({'bvid': identity, 'title': title, 'tags': []})
        website = {'name': '网站', 'url': 'https://example.com', 'tags': [], 'content': '', 'icon': ''}
        created = space.change_bookmark({'action': 'create', 'id': 'n_site', 'revision': space.bookmarks()['revision'],
                                         'data': website})
        self.assertEqual(created[0], 200, created)
        fixtures = [
            ('music', track_id, track_id, {'title': '单曲', 'artist': '歌手', 'album': '', 'tags': [], 'customMarkdown': ''}),
            ('radio', show['id'], show['id'], {'title': show['title'], 'url': show['url'],
                                             'tags': [], 'customMarkdown': show['customMarkdown']}),
            ('video', 'viewer-hash', video_id, {'title': '目标视频', 'tags': [], 'customMarkdown': ''}),
            ('space', 'n_site', 'n_site', {**website, 'url': 'https://example.com/'}),
        ]
        for scope in ('videos', 'games', 'literature'):
            identity = 'n_' + scope
            code, document = self.merge({'scope': scope, 'id': identity, 'create': True, 'previous': None,
                                         'changes': {'title': '作品', 'tags': [], 'content': '正文'}}, 'create-' + scope)
            self.assertEqual(code, 200, document)
            fixtures.append((scope, identity, identity, {'title': document['title'], 'tags': [],
                                                         'revision': document['revision']}))
        for scope, identity, member, baseline in fixtures:
            with self.subTest(scope=scope):
                code, result = categories.save_category(scope, {'id': 'a' * 32, 'previous': None,
                                                               'data': {'title': '类别', 'items': [member]}})
                self.assertEqual(code, 200, result)
                draft = {'scope': scope, 'id': identity, 'operation': 'delete-resource',
                         'payload': {'itemId': member, 'previous': baseline}}
                obsolete = {**draft, 'payload': {**draft['payload'], 'previous': {**baseline, 'tags': ['旧标签']}}}
                self.assertEqual(self.merge(obsolete, 'conflict-' + scope)[0], 409)
                self.assertIn(member, categories._available_items(scope))

                self.assertEqual(self.merge(draft, 'delete-' + scope), (200, {'status': 'success'}))
                self.assertEqual(self.merge(draft, 'delete-' + scope)[0], 200)
                self.assertNotIn(member, categories._available_items(scope))
                self.assertEqual(categories.read_categories(scope)['categories'][0]['items'], [])
        self.assertEqual([row['title'] for row in music.bili_videos()['videos']], ['保留视频'])

    def test_source_collection_drafts_keep_metadata_and_validate_scope(self):
        film = {'scope': 'videos', 'id': 'n_tmdb', 'create': True, 'previous': None,
                'changes': {'title': '选中的影片', 'tmdb': metadata()}}
        game = {'scope': 'games', 'id': 'n_steam', 'create': True, 'previous': None,
                'changes': {'title': '选中的游戏', 'catalogSource': {'provider': 'steam', 'id': '100',
                            'title': '测试游戏', 'overview': '', 'date': '2020', 'authors': [], 'cover': None,
                            'platforms': ['Windows']}}}
        for draft in (film, game):
            code, reply = self.merge(draft, draft['id'])
            self.assertEqual(code, 200, reply)
            self.assertEqual(self.merge(draft, draft['id']), (code, reply))
        from services import cms_nodes, cms
        load = cms.get_context()['load_tree']
        film_node = cms_nodes._find(load('videos'), film['id'])[2]
        game_node = cms_nodes._find(load('games'), game['id'])[2]
        self.assertEqual(film_node['tmdb']['cover']['filePath'], '/poster.jpg')
        self.assertEqual(game_node['catalogSource']['provider'], 'steam')
        previous = {'title': '测试游戏', 'tags': [], 'revision': hashlib.sha256(b'').hexdigest(),
                    'coverVersion': hashlib.sha256(b'').hexdigest()}
        edit = {**game, 'create': False, 'previous': previous,
                'changes': {'content': '云端续写', 'coverImage': 'https://example.com/cover.png'}}
        code, result = self.merge(edit, 'new-source-edit')
        self.assertEqual(code, 200, result)
        self.assertEqual(result['content'], '云端续写')
        self.assertEqual(self.merge({**game, 'scope': 'literature'}, 'wrong-scope')[0], 400)

    def test_lookup_server_exposes_only_authenticated_lookup_handlers(self):
        handler = CatalogHandler.__new__(CatalogHandler)
        handler.server = SimpleNamespace(lookup_authorization=b'Bearer worker-key')
        handler.answer = mock.Mock()
        handler.command = 'POST'
        handler.path = '/api/catalog/ytdlp/lookup'
        handler.headers = {}
        handler.do_POST()
        self.assertEqual(handler.answer.call_args.args[0], 401)
        handler.headers = {'Authorization': 'Bearer worker-key'}
        handler.path = '/api/catalog/ytdlp/save'
        handler.do_POST()
        self.assertEqual(handler.answer.call_args.args[0], 404)
        data = json.dumps({'url': 'https://www.youtube.com/watch?v=12345678901'}).encode()
        handler.headers['Content-Length'] = str(len(data))
        handler.rfile = io.BytesIO(data)
        handler.path = '/api/catalog/ytdlp/lookup'
        from services import ytdlp
        with mock.patch.object(ytdlp, 'lookup', return_value=(200, {'title': '查询结果'})) as lookup:
            handler.do_POST()
            lookup.assert_called_once_with(json.loads(data))
        handler.answer.assert_called_with(200, {'title': '查询结果'})

    def test_merged_douban_cover_waits_for_manual_image_sync(self):
        from services import douban_books, media_store, photos
        cover = 'https://img9.doubanio.com/view/subject/l/public/example.jpg'
        draft = {'scope': 'literature', 'id': 'n_douban', 'create': True, 'previous': None,
                 'changes': {'title': '选中的书籍', 'catalogSource': {'provider': 'douban', 'id': '100',
                             'title': '测试书籍', 'authors': [], 'date': '2020', 'overview': '',
                             'publisher': '', 'isbn': '', 'cover': {'src': cover, 'thumb': cover, 'width': None, 'height': None}}}}
        with (mock.patch.object(douban_books, 'cover_image', return_value=('image/png', make_test_png_bytes())),
              mock.patch.object(photos, 'DISABLE_MEDIA_SYNC', False),
              mock.patch.object(media_store.MediaStore, 'write') as upload):
            code, reply = self.merge(draft, 'douban-cover')
            self.assertEqual(code, 200, reply)
            upload.assert_not_called()
        jobs = media_jobs.pending()
        self.assertEqual(len(jobs), 3)
        self.assertTrue(all(job.get('deferred') and job['action'] == 'ensure' for job in jobs), jobs)

    def test_publish_only_merged_public_image_jobs(self):
        jobs = [
            {'key': 'photos/images/album/one.jpg', 'deferred': True, 'action': 'ensure'},
            {'key': 'photos/images/album/two.jpg', 'deferred': True, 'action': 'ensure'},
            {'key': 'photos/images/album/three.jpg', 'action': 'delete'},
        ]
        with mock.patch.object(media_jobs, 'pending', return_value=jobs), mock.patch.object(media_jobs, 'retry') as retry:
            cloud_resources.publish_images({'photos/images/album/two.jpg'})
        retry.assert_called_once_with(['photos/images/album/one.jpg'], for_publish=True)

    def test_manual_storage_reuses_cover_receipt_and_restores_missing_cover(self):
        from services import local_av, local_media, media_store

        key = 'photos/images/musiccovers/' + 'a' * 32 + '.webp'
        store = media_store.get_store()
        local_media.keep(key, b'cover')
        with (mock.patch.object(local_av, 'public_cover_keys', return_value={key}),
              mock.patch.object(self.mock_s3, 'get_object', wraps=self.mock_s3.get_object) as downloads,
              mock.patch.object(media_jobs, 'enqueue', wraps=media_jobs.enqueue) as enqueue):
            self.assertEqual(cloud_resources.publish_images()['completed'], 1)
            downloads.reset_mock()
            enqueue.reset_mock()
            self.assertEqual(cloud_resources.publish_images()['completed'], 0)
            downloads.assert_not_called()
            enqueue.assert_not_called()

            local_media.keep(key, b'new-cover')
            self.assertEqual(cloud_resources.publish_images()['completed'], 1)
            self.assertEqual(store.read('public', key), b'new-cover')
            store._delete_remote('public', key)
            self.assertEqual(cloud_resources.publish_images()['completed'], 1)
            self.assertEqual(store.read('public', key), b'new-cover')

    def test_cover_connection_error_preserves_pending_and_continues_manual_sync(self):
        from services import local_av, local_media

        cover = 'photos/images/musiccovers/' + 'a' * 32 + '.webp'
        photo = 'photos/images/travel/waiting.png'
        local_media.keep(cover, b'cover')
        local_media.keep(photo, b'photo')
        head = self.mock_s3.head_object

        def fail_cover(Bucket, Key):
            if Key == cover:
                raise EndpointConnectionError(endpoint_url='https://storage.example')
            return head(Bucket, Key)

        with mock.patch.object(local_av, 'public_cover_keys', return_value={cover}):
            self.assertEqual(cloud_resources.publish_images()['completed'], 1)
            media_jobs.enqueue('ensure', photo, deferred=True)
            with mock.patch.object(self.mock_s3, 'head_object', side_effect=fail_cover):
                code, result = self.call_post('/api/relay/publish-storage')
            self.assertEqual(code, 200, result)
            self.assertEqual(result['images'], {'state': 'pending', 'completed': 1, 'pending': 1})
            self.assertEqual(self.mock_s3.buckets['pub-bucket'][photo]['data'], b'photo')
            self.assertEqual([job['key'] for job in media_jobs.pending()], [cover])
            self.assertEqual(cloud_resources.publish_images(), {'state': 'complete', 'completed': 1, 'pending': 0})

    def test_cover_repair_uses_original_bucket_after_changing_write_bucket(self):
        from services import local_av, local_media

        def target(bucket):
            return {'provider': 'r2', 'endpoint_url': 'https://' + 'a' * 32 + '.r2.cloudflarestorage.com',
                    'bucket_name': bucket, 'access_key_id': 'fixture', 'secret_access_key': 'fixture'}

        config=named_bucket_config(target('pub-bucket'),target('priv-bucket'))
        config['bucket_groups'].update({'first':{'bucket':target('first-bucket')},'second':{'bucket':target('second-bucket')}})
        original, legacy, new = [f'photos/images/musiccovers/{letter * 32}.webp' for letter in ('a', 'b', 'c')]
        covers = {original, legacy}
        for key in (*covers, new):
            local_media.keep(key, b'cover')
        with (mock.patch('boto3.client', return_value=self.mock_s3),
              mock.patch.object(local_av, 'public_cover_keys', return_value=covers)):
            first = configured_media_store({**config, 'write_buckets': {'public_photo': 'first'}})
            first.write('public', legacy, b'cover')
            self.assertEqual(cloud_resources.publish_images(store=first)['completed'], 2)
            covers.add(new)
            second = configured_media_store({**config, 'write_buckets': {'public_photo': 'second'}})
            self.assertEqual(cloud_resources.publish_images(store=second), {'state': 'complete', 'completed': 1, 'pending': 0})

            second._delete_remote('public', original, bucket_id='first')
            second._delete_remote('public', legacy, bucket_id='default')
            # A previously queued retry may have recorded the new write bucket for an existing cover.
            previous = configured_media_store({**config, 'bucket_groups': {
                **config['bucket_groups'], 'retired': {'bucket': target('retired-bucket')}}})
            media_jobs.enqueue('ensure', original, 'retired', deferred=True, store=previous)
            self.assertEqual(cloud_resources.publish_images(store=second), {'state': 'complete', 'completed': 2, 'pending': 0})
            for key, bucket in ((original, 'first'), (legacy, 'default'), (new, 'second')):
                self.assertEqual(second.bucket_id(key), bucket)
                self.assertEqual(second.read('public', key, bucket_id=bucket), b'cover')
            self.assertEqual(set(self.mock_s3.buckets['second-bucket']), {new})

    def test_manual_storage_sync_uploads_images_and_keeps_merged_markdown_in_json(self):
        from pathlib import Path
        from services import photos, storage

        body = {'scope': 'videos', 'id': 'n_storage_work', 'create': True, 'previous': None,
                'changes': {'title': '同步影片', 'content': '合并后的正文'}}
        self.assertEqual(self.merge(body, 'storage-work')[0], 200)
        key = 'photos/images/album/storage-test.png'
        image = make_test_png_bytes()
        storage.write_bytes(photos.media_path(key), image)
        media_jobs.enqueue('ensure', key, deferred=True)
        bucket = self.mock_s3.buckets['pub-bucket']
        self.assertFalse(bucket)

        path = '/api/relay/publish-storage'
        status, result = self.call_post(path)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['images'], {'state': 'complete', 'completed': 1, 'pending': 0})
        self.assertEqual(bucket[key]['data'], image)
        self.assertEqual(set(bucket), {key})
        node = next(node for node in self.fetch_tree('videos')['root'] if node['id'] == 'n_storage_work')
        self.assertEqual(node['content'], '合并后的正文')
        status, result = self.call_post(path)
        self.assertEqual(status, 200, result)
        self.assertEqual(result, {'images': {'state': 'complete', 'completed': 0, 'pending': 0}})

    def test_storage_sync_resumes_from_durable_image_checkpoints_after_interruption(self):
        from services import local_av, local_media

        first = 'photos/images/album/first.png'
        cover = 'photos/images/musiccovers/' + 'a' * 32 + '.webp'
        interrupted = 'photos/images/album/interrupted.png'
        waiting = 'photos/images/album/waiting.png'
        unselected = 'photos/images/album/unselected.png'
        image = make_test_png_bytes()
        for key in (first, cover, interrupted, waiting, unselected):
            local_media.keep(key, image)
            media_jobs.enqueue('ensure', key, deferred=key != unselected)

        class Interrupted(BaseException):
            pass

        original = media_jobs._publish_draft

        def interrupted_upload(store, scope, key, path):
            original(store, scope, key, path)
            if key == interrupted:
                raise Interrupted()

        with mock.patch.object(local_av, 'public_cover_keys', return_value={cover}):
            with mock.patch.object(media_jobs, '_publish_draft', side_effect=interrupted_upload), self.assertRaises(Interrupted):
                cloud_resources.publish_images()

            pending = {job['key']: job for job in media_jobs.pending()}
            self.assertEqual(list(pending), [interrupted, waiting, unselected])
            self.assertEqual(media_jobs.load_cover_receipts()[cover]['sha256'], hashlib.sha256(image).hexdigest())

            with (mock.patch.object(self.mock_s3, 'head_object', wraps=self.mock_s3.head_object) as checks,
                  mock.patch.object(self.mock_s3, 'get_object', wraps=self.mock_s3.get_object) as downloads,
                  mock.patch.object(self.mock_s3, 'put_object', wraps=self.mock_s3.put_object) as uploads):
                self.assertEqual(cloud_resources.publish_images(), {'state': 'complete', 'completed': 2, 'pending': 0})
                checked_keys = [call.kwargs.get('Key') or call.args[1] for call in checks.call_args_list]
                self.assertNotIn(first, checked_keys)
                self.assertEqual([call.kwargs['Key'] for call in downloads.call_args_list], [interrupted, waiting])
                self.assertEqual([call.kwargs['Key'] for call in uploads.call_args_list], [waiting])
            self.assertEqual([job['key'] for job in media_jobs.pending()], [unselected])


class Test21_CloudWorker(NodeTestCase):
    def test_discarded_draft_history_is_bounded_and_validated(self):
        self.run_node_esm("""
const history = await import('./frontend/src/admin/discarded-draft-history.ts');
const stored = new Map();
const storage = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => { stored.set(key, value); },
};
const make = (id, time, reason = 'manual') => ({
    id, key: 'sync_request_' + id, label: '上传照片 · ' + id + '.jpg', scope: '相册', discardedAt: time, reason,
});
const failure = history.draftFailure({ status: 400, code: 'invalid_draft', message: '格式错误 secret-key enc:AAAA.BBBB' }, 'secret-key');
assert.deepEqual(failure, { status: 400, code: 'invalid_draft', message: '格式错误 [已隐藏] [已隐藏]' });
assert.equal(history.canAutoDiscard(failure), true);
assert.equal(history.canAutoDiscard(failure, { ...failure, message: '另一项错误' }), false);
assert.equal(history.canAutoDiscard(failure, { ...failure, status: 409 }), false);
const missing = { status: 503, code: 'draft_image_missing', message: '图片暂不可用' };
assert.equal(history.canDiscard(missing), true);
assert.equal(history.canAutoDiscard(missing), false);
const retry = { ...failure, code: 'relay_media_unavailable' };
assert.equal(history.canAutoDiscard(retry), false);
const truncated = { status: 400, code: 'draft_image_decode_failed', message: 'JPEG 数据被截断' };
assert.equal(history.canDiscard(truncated), true);
assert.equal(history.canAutoDiscard(truncated, truncated), false);
let records = history.appendDiscardedDraft([], make('a', 100));
records = history.appendDiscardedDraft(records, { ...make('b', 200, 'merge'), failure });
assert.deepEqual(records.map(row => row.id), ['b', 'a']);
assert.deepEqual(history.appendDiscardedDraft(records, make('a', 300)).map(row => row.id), ['a', 'b']);
history.writeDiscardedDrafts(records, storage);
assert.deepEqual(history.readDiscardedDrafts(storage), records);
const full = Array.from({ length: history.discardedDraftLimit }, (_, i) => make('r' + i, i + 1));
const capped = history.appendDiscardedDraft(full, make('latest', 999));
assert.equal(capped.length, history.discardedDraftLimit);
assert.equal(capped[0].id, 'latest');
assert.equal(capped.at(-1).id, 'r' + (history.discardedDraftLimit - 2));
const key = [...stored.keys()][0];
stored.set(key, JSON.stringify([make('old', 1), { ...make('bad', 2), reason: 'other' },
    { ...make('bad-error', 3), failure: { ...failure, message: 'a'.repeat(501) } }]));
assert.deepEqual(history.readDiscardedDrafts(storage).map(row => row.id), ['old']);
stored.set(key, '{bad json');
assert.deepEqual(history.readDiscardedDrafts(storage), []);
storage.setItem = () => { throw new Error('quota'); };
history.writeDiscardedDrafts(records, storage);
""")

    def test_photo_name_editor_uses_the_display_stem_and_calendar_rules(self):
        self.run_node_esm("""
const { photoNameParts, validPhotoNameStem } = await import('./frontend/src/lib/photo-name.ts');
const { galleryPhotoDate, photoYearRange } = await import('./frontend/src/lib/gallery-types.ts');
const stem = '20240229_235959';
for (const name of [stem + '.jpg', stem + '_' + 'a'.repeat(32) + '.jpg']) {
    assert.deepEqual(photoNameParts(name), { stem, extension: '.jpg' });
}
assert.deepEqual(photoYearRange, { min: 1900, max: 9999 });
for (const [value, date] of [
    ['19000101_000000', '1900-01-01'], ['20000229_120000', '2000-02-29'], [stem, '2024-02-29'],
    ['21000301_000000', '2100-03-01'], ['24000229_123456', '2400-02-29'], ['99991231_235959', '9999-12-31'],
]) {
    assert.equal(validPhotoNameStem(value), true, value);
    assert.equal(galleryPhotoDate(value + '.jpg', 1700000000), date);
    assert.equal(galleryPhotoDate('album_' + value + '_' + 'a'.repeat(32) + '.jpg', null), date);
}
for (const value of ['18991231_235959', '19000229_000000', '20230229_235959', '21000229_000000', '100000101_000000']) {
    assert.equal(validPhotoNameStem(value), false, value);
    assert.equal(galleryPhotoDate(value + '.jpg', null), null);
}
for (const name of ['20240229_240000', '20240229_235960', '20240229_235959.jpg', '20240229', '../123']) {
    assert.equal(validPhotoNameStem(name), false);
}
assert.equal(galleryPhotoDate('21000229_120000.jpg', 1700000000), '2023-11-14');
assert.equal(galleryPhotoDate('legacy.jpg', Date.UTC(1900, 0, 1) / 1000), '1900-01-01');
assert.equal(galleryPhotoDate('legacy.jpg', Date.UTC(10000, 0, 1) / 1000), null);
""")

    def test_neodb_empty_episode_catalog_uses_the_publisher_feed(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
const direct = { SECRET_KEY: 'browser-key' };
const bridge = { ...direct, MAERS_LOOKUP_URL: 'https://catalog.example/', MAERS_LOOKUP_KEY: 'worker-key' };
const channelUrl = 'https://neodb.social/podcast/Channel';
const requests = [];
let nativeEpisodes = [];
globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    requests.push(url.hostname);
    if (url.hostname === 'neodb.social') {
        assert.equal(url.pathname, '/api/podcast/Channel/episode/');
        return Response.json({ data: nativeEpisodes, pages: 1 });
    }
    assert.equal(url.hostname, 'catalog.example');
    assert.equal(url.pathname, '/api/catalog/radio/episodes');
    assert.equal(url.searchParams.get('url'), channelUrl);
    assert.equal(options.headers.Authorization, 'Bearer worker-key');
    const page = url.searchParams.get('page');
    if (page === '2') assert.equal(url.searchParams.get('catalog'), 'feed');
    return Response.json({ catalog: 'feed', hasMore: page === '1', episodes: [{ id: 'feed-' + page }] });
};
const lookup = (env, params = {}) => worker.fetch(new Request(
    'https://site.example/api/drafts/lookup/catalog/radio/episodes?' +
    new URLSearchParams({ source: 'neodb', url: channelUrl, page: '1', ...params }),
    { headers: { 'x-sync-key': 'browser-key' } },
), env);

assert.deepEqual(await (await lookup(direct)).json(), { episodes: [], hasMore: false, catalog: 'neodb' });
assert.deepEqual(await (await lookup(bridge)).json(), { episodes: [{ id: 'feed-1' }], hasMore: true, catalog: 'feed' });
assert.deepEqual(requests, ['neodb.social', 'neodb.social', 'catalog.example']);
assert.deepEqual(await (await lookup(bridge, { page: '2', catalog: 'feed' })).json(),
    { episodes: [{ id: 'feed-2' }], hasMore: false, catalog: 'feed' });
assert.equal(requests.at(-1), 'catalog.example');
const before = requests.length;
assert.deepEqual(await (await lookup(bridge, { catalog: 'neodb' })).json(), { episodes: [], hasMore: false, catalog: 'neodb' });
assert.deepEqual(requests.slice(before), ['neodb.social']);

nativeEpisodes = [{ uuid: 'Native01', title: 'Native episode', media_url: 'https://example.com/audio.mp3' }];
const native = await (await lookup(bridge)).json();
assert.equal(native.catalog, 'neodb');
assert.deepEqual(native.episodes.map(({ id }) => id), ['Native01']);
assert.equal(requests.at(-1), 'neodb.social');
''')

    def test_shared_storage_reads_public_and_private_objects_in_their_own_locations(self):
        self.run_node_esm(r"""
const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
const {createHash}=await import('node:crypto');
const digest=text=>createHash('sha256').update(text).digest('hex');
const account='a'.repeat(32),group='g_'+'a'.repeat(32);
const target=bucket=>({provider:'r2',endpoint_url:`https://${account}.r2.cloudflarestorage.com`,bucket_name:bucket,
    access_key_id:'fixture-id',secret_access_key:'fixture-secret'});
const env={SECRET_KEY:'sync-key',MEDIA_S3:JSON.stringify(target('single-bucket')),PUBLIC_MEDIA_READS:'true',
    MEDIA_BUCKET_GROUPS:JSON.stringify({archive:{bucket:target('archive')}})};
const cover='photos/images/album/cover.png',photo='photos/images/album/private.png';
const token='viewer-token';
const prefix='/single-bucket/private/';
const objects=new Map([[prefix+'_maers/private-tokens/'+group+'.json',JSON.stringify({hash:digest(token)})],
    ['/single-bucket/'+cover,'public cover'],[prefix+cover,'private cover'],
    [prefix+'_maers/photo-buckets/'+digest(photo)+'.json',JSON.stringify({bucketId:'archive',target:`shared:r2:${account}/archive`})],
    ['/archive/private/'+photo,'private photo']]);
for(const key of [photo,cover])objects.set(prefix+'_maers/media-groups/'+digest(key)+'.json',JSON.stringify({key,groups:[group]}));
globalThis.fetch=async(url,options)=>{
    const destination=new URL(url);assert.equal(destination.hostname,`${account}.r2.cloudflarestorage.com`);
    return objects.has(destination.pathname)?new Response(objects.get(destination.pathname)):new Response(null,{status:404});
};
const get=(path,settings=env)=>worker.fetch(new Request('https://relay.example/'+path),settings);
const query='?g='+group+'&t='+token;
assert.equal(await (await get(cover)).text(),'public cover');
assert.equal((await get(photo)).status,404);
assert.equal((await get('private/'+cover)).status,400);
assert.equal(await (await get('private/'+cover+query)).text(),'private cover');
assert.equal((await get('private/markdown/games/note.md'+query)).status,400);
assert.equal(await (await get('private/'+photo+query)).text(),'private photo');
const split={...env,MEDIA_S3:JSON.stringify({...target('main-private'),id:'private-bucket',paths:{public:'public/',private:''},
    routes:{default:{public:'public-bucket',private:'private-bucket'}}}),MEDIA_BUCKET_GROUPS:JSON.stringify({'public-bucket':{bucket:target('main-public')}})};
objects.set('/main-public/'+cover,'published cover');objects.set('/main-private/'+cover,'private split cover');
objects.set('/main-private/_maers/private-tokens/'+group+'.json',JSON.stringify({hash:digest(token)}));
objects.set('/main-private/_maers/media-groups/'+digest(cover)+'.json',JSON.stringify({key:cover,groups:[group]}));
assert.equal(await (await get(cover,split)).text(),'published cover');
assert.equal(await (await get('private/'+cover+query,split)).text(),'private split cover');
""")

    def test_lookup_routes_keep_authentication_and_the_optional_bridge(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const env = { SECRET_KEY: 'browser-key', TMDB_READ_ACCESS_TOKEN: 'tmdb-key',
    MAERS_LOOKUP_URL: 'https://catalog.example/', MAERS_LOOKUP_KEY: 'worker-key' };
const calls = [];
globalThis.fetch = async (url, options) => {
    calls.push({ url: new URL(url), options });
    return Response.json({ results: [] });
};
const call = (path, method = 'GET', body, key = 'browser-key') => worker.fetch(new Request(
    'https://site.example/api/drafts/lookup' + path, {
        method, headers: { 'x-sync-key': key, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    }), env);
assert.equal((await call('/tmdb/status')).status, 200);
assert.equal(calls.length, 0);
assert.equal((await call('/catalog/musicdl/search', 'GET', undefined, 'bad')).status, 401);
assert.equal((await call('/catalog/spotify/config', 'POST', { token: 'fixture' })).status, 404);
assert.equal((await call('/cms/node')).status, 404);
for (const route of ['musicdl/search?query=test', 'spotify/search?query=test', 'weread/details?id=123',
    'radio/search?source=ximalaya&kind=audiobook&query=test']) {
    assert.equal((await call('/catalog/' + route)).status, 200);
    const { url, options } = calls.at(-1);
    assert.equal(url.href, 'https://catalog.example/api/catalog/' + route);
    assert.equal(options.headers.Authorization, 'Bearer worker-key');
    assert.equal(options.headers['x-sync-key'], undefined);
    assert.equal(options.redirect, 'manual');
}
const video = { url: 'https://youtu.be/12345678901' };
assert.equal((await call('/catalog/ytdlp/lookup', 'POST', video)).status, 200);
assert.deepEqual(JSON.parse(new TextDecoder().decode(calls.at(-1).options.body)), video);
assert.equal(calls.at(-1).url.href, 'https://catalog.example/api/catalog/ytdlp/lookup');
const song = { item: { id: 'apple:123', title: 'Song', artist: 'Artist', album: '', cover: '' } };
assert.equal((await call('/catalog/musicdl/auto-tags', 'POST', song)).status, 200);
assert.deepEqual(JSON.parse(new TextDecoder().decode(calls.at(-1).options.body)), song);
assert.equal(calls.at(-1).url.href, 'https://catalog.example/api/catalog/musicdl/auto-tags');
assert.equal((await call('/space/fetch_meta', 'POST', { url: 'a'.repeat(8200) })).status, 413);
assert.equal((await call('/space/fetch_meta', 'POST', { url: 'http://127.0.0.1/' })).status, 400);
assert.equal((await call('/catalog/steam/search?query=test&query=repeated')).status, 400);
assert.equal(calls.length, 6);
delete env.MAERS_LOOKUP_URL;
assert.equal((await call('/catalog/musicdl/search')).status, 503);
assert.equal((await call('/catalog/radio/search?source=ximalaya&kind=audiobook&query=test')).status, 503);
''')

    def test_free_worker_queries_existing_catalogue_sources(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const env = { SECRET_KEY: 'browser-key', WEREAD_API_KEY: 'weread-test-key', PIPEWORX_API_KEY: 'igdb-test-key',
    SPOTIFY_CLIENT_ID: 'spotify-test-id', SPOTIFY_CLIENT_SECRET: 'spotify-test-secret' };
const wmdb = { doubanId: 1234567, type: 'Movie', year: '2024', duration: 6600,
    data: [{ lang: 'Cn', name: '电影', genre: '剧情／动画', poster: 'https://img.wmdb.tv/movie/poster/sample.jpg' }] };
const steamImage = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/123/header.jpg';
const steam = { steam_appid: 123, name: '游戏', short_description: 'A &amp; B', header_image: steamImage,
    release_date: { date: '2024 年 1 月 2 日' }, platforms: { windows: true } };
const igdb = { id: 3, name: 'Game', slug: 'game', platforms: ['PC'], developers: ['Studio'],
    cover_url: 'https://images.igdb.com/igdb/image/upload/t_cover_big/co0.jpg' };
const book = { bookId: '9876543210123456789', title: '书本', publishTime: 1700000000, author: '作者', isbn: '978-0-306-40615-7',
    publisher: '出版社', deepLink: 'https://weread.qq.com/book-detail?bookId=9876543210123456789' };
const neoRows = {
    'movie,tv': { uuid: 'ab123', url: '/tv/season/ab123', title: '剧集', genre: ['剧情'], length: 3600 },
    game: { uuid: 'ab123', url: '/game/ab123', title: 'NeoDB 游戏', platform: ['Windows'] },
    book: { uuid: 'ab123', url: '/book/ab123', title: 'NeoDB 书籍', author: ['作者'], pub_year: 2024, pub_month: 2 },
    podcast: { uuid: 'ab123', url: '/podcast/ab123', title: '播客', host: ['主播'], feed_url: 'https://feeds.example.com/rss',
        genre: ['Society &amp; Culture'], tags: ['2024', '中国', '历史', '文化', '主播'] },
};
const podcasts = [{ kind: 'podcast', collectionId: 42, collectionName: 'Apple 播客', artistName: '主播',
    feedUrl: 'https://feeds.example.com/podcast', trackCount: 6, primaryGenreName: 'Society & Culture',
    genres: ['Podcasts', 'Society & Culture', 'Performing Arts'] }];
const trackId = 'a'.repeat(22);
const bili = { bvid: 'BV1ab411c7mD', title: 'B站视频', desc: '简介', pic: '//i0.hdslb.com/bfs/archive/video.jpg', duration: 12, owner: { name: '测试作者' } };
let tokenCalls = 0, spotifyCalls = 0, biliApiAvailable = true;
globalThis.fetch = async (input, options) => {
    const url = new URL(input), params = url.searchParams;
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['x-sync-key'], undefined);
    switch (url.hostname) {
        case 'api.wmdb.tv':
            return Response.json(url.pathname === '/movie/api' ? wmdb : { data: [wmdb] });
        case 'store.steampowered.com':
            return Response.json(url.pathname === '/api/appdetails' ? { 123: { success: true, data: steam } }
                : { items: [{ type: 'app', id: 123, name: '游戏', tiny_image: steamImage }] });
        case 'api.steampowered.com':
            return Response.json({ response: { store_items: [{ appid: 123, assets: {
                asset_url_format: 'steam/apps/123/${FILENAME}', library_capsule: 'capsule.jpg', library_capsule_2x: 'capsule_2x.jpg', header: 'header.jpg',
            } }] } });
        case 'gateway.pipeworx.io': {
            assert.equal(options.headers.Authorization, 'Bearer igdb-test-key');
            if (url.pathname.endsWith('/igdb_game')) {
                assert.deepEqual(JSON.parse(options.body), { slug: 'game' });
                return Response.json({ found: true, game: igdb });
            }
            return Response.json({ games: [igdb] });
        }
        case 'i.weread.qq.com': {
            assert.equal(options.headers.Authorization, 'Bearer weread-test-key');
            const body = JSON.parse(options.body);
            if (body.api_name === '/book/info') {
                assert.equal(body.bookId, book.bookId);
                return Response.json(book);
            }
            return Response.json({ results: [{ books: [{ bookInfo: book }] }] });
        }
        case 'neodb.social':
            return new Response(null, { status: 503 });
        case 'film.upstairs.cn':
            if (url.pathname === '/api/catalog/search') return Response.json({ data: [neoRows[params.get('category')]] });
            if (url.pathname === '/api/podcast/ab123/episode/') return Response.json({ data: [{ uuid: 'Episode', title: 'Selected',
                media_url: 'https://feeds.example.com/episode.mp3', length: 120 }], pages: 2 });
            return Response.json(Object.values(neoRows).find(row => '/api' + row.url === url.pathname));
        case 'search.douban.com': {
            const data = { items: [{ tpl_name: 'search_subject', id: 123, title: '一本书', abstract: '作者 / 出版社 / 2024-02',
                cover_url: '//img1.doubanio.com/view/subject/s/public/book.jpg' }] };
            return new Response(`<script>window.__DATA__ = ${JSON.stringify(data)}; window.other = {};</script>`,
                { headers: { 'Content-Type': 'text/html' } });
        }
        case 'itunes.apple.com':
            if (params.get('entity') === 'podcastEpisode') return Response.json({ results: [...podcasts,
                { kind: 'podcast-episode', collectionId: 42, trackId: 87, trackName: 'Selected',
                    episodeUrl: 'https://feeds.example.com/apple.mp3', trackTimeMillis: 120000 }] });
            return Response.json({ results: params.get('country') === 'cn' && url.pathname === '/search' ? [] : podcasts });
        case 'accounts.spotify.com':
            assert.equal(options.headers.Authorization, 'Basic ' + btoa('spotify-test-id:spotify-test-secret'));
            return Response.json({ access_token: `token-${++tokenCalls}`, expires_in: 3600 });
        case 'api.spotify.com':
            spotifyCalls += 1;
            if (spotifyCalls === 1) return new Response(null, { status: 401 });
            assert.equal(options.headers.Authorization, 'Bearer token-2');
            return Response.json({ tracks: { items: [{ id: trackId, name: '音轨', artists: [{ name: '艺人' }],
                album: { name: '专辑', images: [{ url: 'https://i.scdn.co/image/' + 'a'.repeat(40) }] }, duration_ms: 199500 }],
                next: params.get('offset') === '0' ? 'next' : null } });
        case 'api.bilibili.com':
            assert.equal(params.get('bvid'), bili.bvid);
            assert.equal(options.headers.Referer, 'https://www.bilibili.com/');
            return biliApiAvailable ? Response.json({ code: 0, data: bili }) : new Response(null, { status: 412 });
        case 'www.bilibili.com':
            assert.equal(url.pathname, `/video/${bili.bvid}/`);
            return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify({ videoData: bili })};</script>`,
                { headers: { 'Content-Type': 'text/html' } });
        default: throw new Error(`Unexpected upstream ${url.hostname}${url.pathname}`);
    }
};
async function get(path, query = {}) {
    const response = await worker.fetch(new Request('https://site.example/api/drafts/lookup/catalog/' + path + '?' + new URLSearchParams(query),
        { headers: { 'x-sync-key': 'browser-key' } }), env);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
}
assert.equal((await get('wmdb/search', { query: '电影' })).results[0].mediaType, 'anime');
assert.equal((await get('wmdb/details', { id: '1234567' })).item.duration, 110);
assert.equal((await get('steam/search', { query: '游戏' })).results[0].cover.src, steamImage);
const game = await get('steam/details', { url: 'https://store.steampowered.com/app/123/Game/' });
assert.equal(game.item.date, '2024-01-02');
assert.equal(game.item.overview, 'A & B');
assert.equal(game.covers.length, 2);
assert.ok(game.item.cover.src.endsWith('capsule_2x.jpg'));
assert.equal((await get('igdb/search', { query: 'Game' })).results[0].id, '3');
assert.equal((await get('igdb/details', { url: 'https://www.igdb.com/games/game' })).item.platforms[0], 'PC');
assert.equal((await get('weread/search', { query: '书本' })).results[0].isbn, '9780306406157');
assert.equal((await get('weread/details', { id: book.bookId })).item.id, book.bookId);
assert.equal((await get('douban/search', { query: '一本书' })).results[0].date, '2024-02');
for (const [module, category] of Object.entries({ videos: 'movie,tv', games: 'game', literature: 'book' })) {
    const row = neoRows[category];
    const listing = (await get('neodb/search', { module, query: row.title })).results[0];
    const detail = (await get('neodb/details', { module, url: 'https://film.upstairs.cn' + row.url })).item;
    assert.deepEqual(listing, detail);
    assert.equal(detail.id, row.uuid);
}
const { radioTagSuggestions } = await import('./frontend/src/lib/radio-tags.ts');
const appleShow = (await get('radio/search', { source: 'itunes', query: '播客' })).results[0];
assert.equal(appleShow.id, 'podcast:itunes:42');
assert.deepEqual(radioTagSuggestions(appleShow), ['社会与文化', '表演艺术']);
assert.equal('episodeCount' in (await get('radio/search', { source: 'itunes', query: 'https://podcasts.apple.com/us/podcast/id42' })).results[0], false);
const neoShow = (await get('radio/search', { source: 'neodb', query: '播客' })).results[0];
assert.equal(neoShow.author, '主播');
assert.deepEqual(radioTagSuggestions(neoShow), ['社会与文化', '历史', '文化']);
assert.deepEqual(radioTagSuggestions({ kind: 'audiobook', sourceGenres: ['有声图书'],
    sourceTags: ['科幻', '中国科幻', '刘慈欣', '游戏', '史强', '末日', '2024'] }), ['科幻', '中国科幻', '末日']);
assert.equal((await get('radio/search', { source: 'neodb', query: 'https://film.upstairs.cn/podcast/ab123' })).results[0].feedUrl,
    neoRows.podcast.feed_url);
const appleEpisodes = await get('radio/episodes', { source: 'itunes', url: appleShow.url });
assert.equal(appleEpisodes.catalog, 'itunes');
assert.deepEqual(appleEpisodes.episodes.map(row => row.id), ['87']);
assert.equal(appleEpisodes.episodes[0].duration, 120);
const neoEpisodes = await get('radio/episodes', { source: 'neodb', url: neoShow.url });
assert.equal(neoEpisodes.catalog, 'neodb');
assert.equal(neoEpisodes.hasMore, true);
assert.deepEqual(neoEpisodes.episodes.map(row => row.id), ['Episode']);
const songs = await get('spotify/search', { query: '音轨' });
assert.equal(songs.results[0].id, 'spotify:' + trackId);
assert.equal(songs.results[0].duration, 200);
assert.deepEqual(songs.nextPages, { spotify: 2 });
assert.equal((await get('spotify/search', { query: '音轨', page: '2' })).nextPages, undefined);
assert.equal(tokenCalls, 2);
const firstBili = await get('bilibili/details', { bvid: bili.bvid });
assert.deepEqual(firstBili, {
    title: 'B站视频', cover: 'https://i0.hdslb.com/bfs/archive/video.jpg', duration: 12, description: '简介', author: '测试作者',
});
biliApiAvailable = false;
assert.deepEqual(await get('bilibili/details', { bvid: bili.bvid }), firstBili);
''')

    def test_viewer_worker_uses_existing_lyric_route_for_published_tracks(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const served = [];
const env = { ASSETS: { fetch(url) {
    assert.equal(new URL(url).pathname, '/library/musicdl-tracks.json');
    return Response.json({ tracks: [{ id: 'netease:1' }, { id: 'qq:track42' }] });
} } };
globalThis.fetch = async (value, { headers, redirect }) => {
    const url = new URL(value);
    served.push(url.hostname);
    assert.equal(redirect, 'manual');
    assert.equal(headers.Cookie, undefined);
    if (url.hostname === 'music.163.com') {
        assert.equal(url.searchParams.get('id'), '1');
        return Response.json({ code: 200, lrc: { lyric: '[ar:Test]\n[offset:100]\n[00:01.50][00:02]Line &amp; cue' } });
    }
    assert.equal(url.hostname, 'c.y.qq.com');
    assert.equal(url.searchParams.get('songmid'), 'track42');
    return Response.json({ code: 0, lyric: Buffer.from('文字测试', 'utf8').toString('base64') });
};
const read = id => worker.fetch(new Request('https://site.example/api/library/musicdl/lyrics?' + new URLSearchParams({ id })), env);
assert.equal((await read('netease:123')).status, 404);
assert.equal((await read('invalid:1')).status, 400);
assert.deepEqual(served, []);
assert.deepEqual(await (await read('netease:1')).json(), { lines: [
    { time: 1.4, text: 'Line & cue' }, { time: 1.9, text: 'Line & cue' },
] });
assert.deepEqual(await (await read('qq:track42')).json(), { lines: [{ time: null, text: '文字测试' }] });
assert.deepEqual(served, ['music.163.com', 'c.y.qq.com']);
''')

    def test_worker_video_metadata_and_website_destination_checks(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
const env = { SECRET_KEY: 'fixture' };
const seen = [];
const douyinId = '1234567890123456789';
const douyinCover = 'https://p3-sign.douyinpic.com/cover.jpeg?x-expires=2000000000&x-signature=fixture';
let shareUrl = 'https://jingxuan.douyin.com/m/video/' + douyinId;
globalThis.HTMLRewriter = class {
    handlers = {};
    on(selector, handler) {
        this.handlers[selector] = handler;
        return this;
    }
    transform(input) {
        const { meta, "link[rel]": links } = this.handlers;
        return { async arrayBuffer() {
            const text = await input.text();
            for (const match of text.matchAll(/<meta (name|property)="([^"]+)" content="([^"]*)"\s*\/?>/g)) {
                const fields = { [match[1]]: match[2], content: match[3] };
                meta?.element({ getAttribute: name => fields[name] ?? null });
            }
            for (const [, attrs] of text.matchAll(/<link ([^>]+)>/g)) {
                const fields = Object.fromEntries([...attrs.matchAll(/([a-z]+)="([^"]*)"/gi)].map(([, key, value]) => [key, value]));
                links?.element({ getAttribute: name => fields[name] ?? null });
            }
            return new ArrayBuffer(0);
        } };
    }
};
globalThis.fetch = async (value, options) => {
    const url = new URL(value);
    seen.push(url.href);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['x-sync-key'], undefined);
    if (url.hostname === 'www.youtube.com') return Response.json({ title: 'YouTube', thumbnail_url: 'https://i.ytimg.com/vi/12345678901/default.jpg' });
    if (url.hostname === 'www.googleapis.com') return Response.json({ items: [{ id: '12345678901', snippet: {
        title: '完整资料', description: '视频简介', channelTitle: '测试频道', thumbnails: { high: { url: 'https://i.ytimg.com/vi/12345678901/hqdefault.jpg' } },
    }, contentDetails: { duration: 'PT1H2M3S' } }] });
    if (url.hostname === 'v.douyin.com') return new Response(null, { status: 302, headers: { Location: 'https://www.douyin.com/video/1234567890123456789' } });
    if (url.hostname === 'open.douyin.com') return Response.json({ err_no: 0, data: { video_title: '分享标题\n作者填写的简介 #抖音' } });
    if (url.hostname === 'jingxuan.douyin.com') {
        assert.equal(url.pathname, '/m/video/' + douyinId);
        return new Response(`<meta name="og:type" content="video"/>
            <meta name="og:url" content="${shareUrl}"/>
            <meta name="og:title" content="分享标题-抖音精选"/>
            <meta name="og:image" content="${douyinCover.replaceAll('&', '&amp;')}"/>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.hostname === 'cloudflare-dns.com') {
        const record = url.searchParams.get('name') === 'private.example.com' ? '10.0.0.4' : '1.1.1.1';
        return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'A' ? [{ type: 1, data: record }] : [] });
    }
    if (url.hostname === 'redirect.example.com') return new Response(null, { status: 302, headers: { Location: 'https://private.example.com/' } });
    if (url.hostname === 'offline.example.com') return new Response(null, { status: 503 });
    if (url.hostname === 'blocked.example.com') return new Response(null, { status: 403 });
    if (url.hostname === 'icons.example.com') return new Response(
        '<link rel="icon" href="/tiny.png"><link rel="icon" type="image/svg+xml" href="/brand">',
        { headers: { 'Content-Type': 'text/html' } });
    throw new Error(`Unexpected upstream ${url.hostname}`);
};
const post = (path, url) => worker.fetch(new Request('https://sync.example/api/drafts/lookup' + path, {
    method: 'POST', headers: { 'x-sync-key': 'fixture', 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
}), env);
const video = '/catalog/ytdlp/lookup';
assert.deepEqual(await (await post(video, 'https://youtu.be/12345678901')).json(), {
    url: 'https://www.youtube.com/watch?v=12345678901', title: 'YouTube', cover: 'https://i.ytimg.com/vi/12345678901/default.jpg', duration: null,
});
env.YOUTUBE_API_KEY = 'test-youtube-token';
const youtube = await (await post(video, 'https://www.youtube.com/shorts/12345678901')).json();
assert.equal(youtube.title, '完整资料');
assert.equal(youtube.duration, 3723);
assert.equal(youtube.description, '视频简介');
assert.equal(youtube.author, '测试频道');
assert.deepEqual(await (await post(video, '分享 https://v.douyin.com/test/')).json(), {
    url: 'https://www.douyin.com/video/' + douyinId, title: '分享标题', cover: douyinCover, duration: null,
    description: '作者填写的简介 #抖音',
});
shareUrl = 'https://jingxuan.douyin.com/m/video/1234567890123456790';
const unrelated = await (await post(video, 'https://www.douyin.com/video/' + douyinId)).json();
assert.equal(unrelated.cover, '');
assert.ok(unrelated.warning);
assert.equal((await post(video, 'https://www.youtube.com/watch?v=12345678901&v=12345678902')).status, 400);
const site = '/space/fetch_meta';
assert.equal((await (await post(site, 'icons.example.com')).json()).icon_url, 'https://icons.example.com/brand');
assert.equal((await post(site, 'https://private.example.com/')).status, 400);
assert.equal((await post(site, 'redirect.example.com')).status, 400);
assert.ok(seen.every(value => new URL(value).hostname !== 'private.example.com'));
const fallback = await (await post(site, 'offline.example.com')).json();
assert.equal(fallback.fetched, false);
assert.equal(fallback.title, 'offline.example.com');
assert.match(fallback.warning, /HTTP 503/);
const blocked = await (await post(site, 'blocked.example.com')).json();
assert.equal(blocked.fetched, false);
assert.match(blocked.warning, /抓取请求被拒绝.*HTTP 403/);
''')

    def test_viewer_worker_protects_draft_actions_and_previews(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const env = {SECRET_KEY: 'fixture', MAERS_SYNC_KV: memoryKV(), ASSETS: {fetch: () => new Response('site')}};
const origin = 'https://site.example';
const call = (path, {body, authorized = true} = {}) => worker.fetch(new Request(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {...(authorized ? {'x-sync-key': 'fixture'} : {}),
        ...(body && !(body instanceof FormData) ? {'Content-Type': 'application/json'} : {})},
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
}), env);
assert.equal(await (await call('/admin.html')).text(), 'site');
assert.equal((await call('/api/pull?cursor=', {authorized: false})).status, 401);
assert.equal((await (await call('/api/ping')).json()).kv_ready, true);
const form = new FormData();
form.append('file', new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgD8AAAAASUVORK5CYII=', 'base64')], 'one.png'));
form.append('category', 'album');
const saved = await (await call('/api/drafts/upload', {body: form})).json();
assert.equal(saved.success, true);
const preview = new URL(saved.path);
assert.equal((await call(preview.pathname + preview.search, {authorized: false})).headers.get('Content-Type'), 'image/png');
assert.equal((await call(preview.pathname, {authorized: false})).status, 404);
const draft = {module:'studio-cloud', action:'save', requestId:crypto.randomUUID(), timestamp:Date.now(),
    data:{scope:'videos', id:'n_cloud_work', create:true, previous:null, changes:{title:'Film'}}};
assert.equal((await call('/api/drafts/push', {body: draft, authorized: false})).status, 401);
assert.equal((await call('/api/drafts/push', {body: draft})).status, 200);
assert.equal((await call('/api/drafts/push', {body: draft})).status, 200);
const queue = await (await call('/api/pull?cursor=')).json();
assert.equal(queue.items.length, 1);
assert.equal(queue.media[0][0], saved.relPath);
const key = 'sync_request_' + draft.requestId;
assert.equal((await call('/api/ack', {body: {keys:[key]}, authorized: false})).status, 401);
assert.equal((await call('/api/ack', {body: {keys:[key]}})).status, 200);
assert.equal((await (await call('/api/pull?cursor=')).json()).items.length, 0);
''', preamble=(MOCK_KV,))

    def test_viewer_worker_proxies_remote_images_same_origin(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const env = { ASSETS: { fetch: () => new Response('site') } };
const png = new Uint8Array([137, 80, 78, 71]);
const calls = [];
globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    switch (url.hostname) {
        case 'images.example':
            return new Response(png, { headers: { 'Content-Type': 'image/png; charset=binary' } });
        case 'redirect.example':
            return new Response(null, { status: 302, headers: { Location: 'https://images.example/final.png' } });
        case 'loop.example':
            return new Response(null, { status: 302, headers: { Location: 'https://loop.example/again.png' } });
        case 'html.example':
            return new Response('<html>', { headers: { 'Content-Type': 'text/html' } });
        case 'missing.example':
            return new Response(null, { status: 404 });
        case 'large.example':
            return new Response(null, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(10 * 1024 * 1024 + 1) } });
        case 'image.tmdb.org':
            return new Response(png, { headers: { 'Content-Type': 'image/jpeg' } });
        default:
            throw new Error('unexpected host ' + url.hostname);
    }
};
const origin = 'https://site.example';
const call = (path, method = 'GET', headers = {}) => worker.fetch(new Request(origin + path, { method, headers }), env);
const proxy = (url) => '/img?url=' + encodeURIComponent(url);
const image = await call(proxy('https://images.example/a.png'));
assert.equal(image.status, 200);
assert.equal(image.headers.get('content-type'), 'image/png');
assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
assert.equal(image.headers.get('cross-origin-resource-policy'), 'same-origin');
assert.equal(image.headers.get('cache-control'), 'public, max-age=86400');
assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [...png]);
assert.equal(calls.at(-1).url.href, 'https://images.example/a.png');
assert.equal(calls.at(-1).options.redirect, 'manual');
assert.equal(calls.at(-1).options.cf.cacheEverything, true);
assert.equal(calls.at(-1).options.headers.Accept, 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8');
const redirected = await call(proxy('https://redirect.example/start.png'));
assert.equal(redirected.status, 200);
assert.equal(calls.at(-1).url.href, 'https://images.example/final.png');
const removedProxy = await call('/tmdb-images/w500/poster.jpg');
assert.equal(await removedProxy.text(), 'site');
assert.equal(calls.at(-1).url.href, 'https://images.example/final.png');
let count = calls.length;
for (const [path, status] of [
    ['/img', 400],
    ['/img?url=', 400],
    ['/img?url=' + encodeURIComponent('http://images.example/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://localhost/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://127.0.0.1/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://10.0.0.1/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://169.254.169.254/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://[::1]/a.png'), 400],
    ['/img?url=' + encodeURIComponent('https://images.example/a.png') + '&extra=1', 400],
    ['/img?url=' + encodeURIComponent('https://images.example/a.png') + '&url=' + encodeURIComponent('https://images.example/b.png'), 400],
]) {
    assert.equal((await call(path)).status, status, path);
}
assert.equal(calls.length, count);
count = calls.length;
assert.equal((await call(proxy('https://html.example/a.png'))).status, 502);
assert.equal((await call(proxy('https://missing.example/a.png'))).status, 404);
assert.equal((await call(proxy('https://large.example/a.png'))).status, 502);
assert.equal(calls.length, count + 3);
count = calls.length;
assert.equal((await call(proxy('https://loop.example/start.png'))).status, 502);
assert.equal(calls.length, count + 4);
count = calls.length;
assert.equal((await call(proxy('https://images.example/a.png'), 'POST')).status, 405);
assert.equal((await call(proxy('https://images.example/a.png'), 'GET', { 'sec-fetch-site': 'cross-site' })).status, 403);
assert.equal(calls.length, count);
count = calls.length;
const head = await call(proxy('https://images.example/a.png'), 'HEAD');
assert.equal(head.status, 200);
assert.equal(head.headers.get('content-type'), 'image/png');
assert.equal(await head.text(), '');
assert.equal(calls.length, count + 1);
assert.equal(await (await call('/other')).text(), 'site');
''')

    def test_viewer_worker_resolves_radio_playback_on_demand(self):
        self.run_node_esm(r'''
const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
const podcastChannel = 'podcast:ximalaya:67531569';
const podcastId = (episode) => `${podcastChannel}:${episode}`;
const audiobookId = 'audiobook:ximalaya:13507836:75598151';
const shows = [
    ...['592716797', '592716798', '111', '222', '333', '444', '555', '666'].map((id) => ({
        id: podcastId(id), source: 'ximalaya', episodes: [{ id, playable: true, audioUrl: '' }],
    })),
    { id: audiobookId, source: 'ximalaya', episodes: [{ id: '75598151', playable: true, audioUrl: '' }] },
    { id: 'podcast:neodb:abc:episode-one', source: 'neodb', episodes: [{ id: 'episode-one', playable: true, audioUrl: 'https://media.example/episode.mp3' }] },
    { id: 'podcast:local:0123456789abcdef0123456789abcdef', source: 'local',
        episodes: [{ id: '0123456789abcdef0123456789abcdef', playable: true, audioUrl: 'library/audio/0123456789abcdef0123456789abcdef.m4a' }] },
];
const env = { ASSETS: { fetch: async (input) => {
    assert.equal(new URL(input).pathname, '/library/radio.json');
    return Response.json({ shows });
} } };
const calls = [];
globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.hostname === 'aod.cos.tx.xmcdn.com') {
        assert.equal(options.redirect, 'manual');
        assert.match(options.headers.get('User-Agent'), /Windows NT/);
        assert.equal(options.headers.get('Referer'), 'https://www.ximalaya.com/sound/592716797');
        assert.equal(url.pathname, '/story/a.m4a');
        const range = options.headers.get('Range');
        if (range === 'bytes=100-101') return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */4' } });
        if (range === 'bytes=0-1') return new Response(options.method === 'HEAD' ? null : new Uint8Array([1, 2]), {
            status: 206, headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '2', 'Content-Range': 'bytes 0-1/4' },
        });
        assert.equal(range, null);
        return new Response(options.method === 'HEAD' ? null : new Uint8Array([1, 2, 3, 4]), {
            headers: { 'Content-Type': 'audio/mp4', 'Content-Length': '4', 'Accept-Ranges': 'bytes' },
        });
    }
    assert.match(options.headers['xm-sign'], /^&&.*_2$/);
    if (url.hostname === 'm.ximalaya.com') {
        switch (url.pathname) {
            case '/tracks/592716797.json':
                return Response.json({ play_path_64: 'https://aod.cos.tx.xmcdn.com/story/a.m4a',
                    play_path_32: 'https://aod.cos.tx.xmcdn.com/story/b.m4a', is_paid: false });
            case '/tracks/592716798.json':
                return Response.json({ play_path_32: 'https://aod.cos.tx.xmcdn.com/story/c.m4a' });
            case '/tracks/75598151.json':
            case '/tracks/555.json':
                return Response.json({ is_paid: true, play_path_64: null });
            case '/tracks/666.json':
                return Response.json({ is_paid: false, play_path_64: null });
            case '/tracks/111.json':
                return Response.json({ play_path_64: 'https://evil.example/a.m4a' });
            case '/tracks/222.json':
                return Response.json({ play_path_64: 'http://aod.cos.tx.xmcdn.com/a.m4a' });
            case '/tracks/333.json':
            case '/tracks/444.json':
                return new Response('unavailable', { status: 503 });
            default:
                throw new Error('unexpected path ' + url.pathname);
        }
    }
    if (url.hostname === 'www.ximalaya.com' && url.pathname.startsWith('/mobile-playpage/track/v3/baseInfo/')) {
        assert.equal(url.searchParams.get('device'), 'www2');
        assert.equal(url.searchParams.get('trackQualityLevel'), '2');
        switch (url.searchParams.get('trackId')) {
            case '75598151':
                return Response.json({ ret: 0, trackInfo: { isAuthorized: true, playUrlList: [{
                    type: 'M4A_128',
                    url: 'l3eIPrV-sUKB2DN-LDayLzFigTbwkSGOVeUpiYaTU3Uu8K_qmL6mDRm3YgABAgMEBQYHCAkKCwwNDg8',
                }] } });
            case '333':
            case '444':
                return new Response('unavailable', { status: 503 });
            case '555':
            case '666':
                return Response.json({ ret: 50 });
            default:
                return Response.json({ ret: 1 });
        }
    }
    throw new Error('unexpected fetch ' + url.href);
};
const origin = 'https://site.example';
const call = (id, episode, method = 'GET', extra = {}) => worker.fetch(new Request(origin + '/api/library/radio/playback?' +
    new URLSearchParams({ id, episode, ...extra }), { method }), env);
const streamUrl = (id, episode) => origin + '/api/library/radio/playback?' + new URLSearchParams({ id, episode, stream: '1' });
let response = await call(podcastId('592716797'), '592716797');
assert.equal(response.status, 200);
const playbackUrl = streamUrl(podcastId('592716797'), '592716797');
assert.deepEqual(await response.json(), { url: playbackUrl });
assert.equal(calls.at(-1).url.href, 'https://m.ximalaya.com/tracks/592716797.json');
assert.equal(calls.at(-1).options.redirect, 'manual');
assert.equal(calls.at(-1).options.headers.Referer, 'https://www.ximalaya.com/sound/592716797');
assert.ok(calls.at(-1).options.headers['User-Agent'].includes('Chrome/128'));
assert.match(calls.at(-1).options.headers['xm-sign'], /^&&.*_2$/);
assert.equal((await call(podcastChannel, '592716798')).status, 400);
response = await call(podcastId('592716798'), '592716798');
assert.equal(response.status, 200);
assert.deepEqual(await response.json(), { url: streamUrl(podcastId('592716798'), '592716798') });
assert.equal((await call(podcastId('592716798'), '592716797')).status, 400);
response = await call(podcastId('111'), '111');
assert.equal(response.status, 404);
assert.match((await response.json()).error, /没有可用的公开音频/);
response = await call(podcastId('222'), '222');
assert.equal(response.status, 404);
response = await call(podcastId('333'), '333');
assert.equal(response.status, 502);
assert.match((await response.json()).error, /喜马拉雅/);
response = await call(podcastId('444'), '444');
assert.equal(response.status, 502);
response = await call(audiobookId, '75598151');
assert.equal(response.status, 200);
assert.deepEqual(await response.json(), { url: streamUrl(audiobookId, '75598151') });
assert.ok(calls.at(-1).url.pathname.startsWith('/mobile-playpage/track/v3/baseInfo/'));
response = await call(podcastId('555'), '555');
assert.equal(response.status, 403);
assert.match((await response.json()).error, /会员或购买/);
response = await call(podcastId('666'), '666');
assert.equal(response.status, 403);
assert.match((await response.json()).error, /登录/);
response = await call('podcast:neodb:abc:episode-one', 'episode-one');
assert.equal(response.status, 200);
assert.deepEqual(await response.json(), { url: 'https://media.example/episode.mp3' });
response = await call('podcast:local:0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef');
assert.equal(response.status, 404);
response = await worker.fetch(new Request(playbackUrl, { headers: { Range: 'bytes=0-1', 'User-Agent': 'Mobile', 'Sec-Fetch-Site': 'same-origin' } }), env);
assert.equal(response.status, 206);
assert.equal(response.headers.get('Content-Range'), 'bytes 0-1/4');
assert.equal(response.headers.get('Content-Length'), '2');
assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2]);
response = await worker.fetch(new Request(playbackUrl, { method: 'HEAD' }), env);
assert.equal(response.status, 200);
assert.equal(response.headers.get('Content-Length'), '4');
assert.equal(await response.text(), '');
response = await worker.fetch(new Request(playbackUrl, { headers: { Range: 'bytes=100-101' } }), env);
assert.equal(response.status, 416);
assert.equal(response.headers.get('Content-Range'), 'bytes */4');
response = await worker.fetch(new Request(playbackUrl), env);
assert.equal(response.status, 200);
assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 4]);
response = await call(podcastId('555'), '555', 'GET', { stream: '1' });
assert.equal(response.status, 403);
const before = calls.length;
for (const [path, status] of [
    ['/api/library/radio/playback', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3A67531569%3A592716797&episode=592716797&extra=1', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3A67531569%3A592716797&episode=592716797&episode=592716798', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3Anot-a-number&episode=592716797', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3A67531569%3A592716797&episode=592716797&page=2', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3A67531569%3A592716797&episode=592716797&stream=2', 400],
    ['/api/library/radio/playback?id=podcast%3Aximalaya%3A999%3A592716797&episode=592716797', 404],
]) {
    response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, status, path);
}
response = await worker.fetch(new Request(origin +
    '/api/library/radio/playback?id=podcast%3Aximalaya%3A67531569%3A592716797&episode=592716797', { method: 'POST' }), env);
assert.equal(response.status, 405);
response = await worker.fetch(new Request(playbackUrl, { headers: { 'Sec-Fetch-Site': 'cross-site' } }), env);
assert.equal(response.status, 403);
assert.equal(calls.length, before);
''')
