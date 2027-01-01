"""数据架构回归：真源优先、缓存重建、并发串行化、失败回滚与独立工作目录。"""

import json
import os
import sqlite3
import threading
import unittest
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest import mock

from .helpers import make_test_png_bytes
from .sandbox import MockS3Client, SandboxTestCase, cms, photos, config, named_bucket_config
from services import local_media
from services import data_safety, storage, media_store
from services.media_store import get_store as configured_media_store


class Test11_StorageArchitecture(SandboxTestCase):

    def test_storage_bucket_save_verifies_access_and_preserves_previous_credentials_on_failure(self):
        route = '/api/storage/config'
        bucket = {'provider': 'b2', 'endpoint_url': 'https://s3.us-west-004.backblazeb2.com',
                  'bucket_name': 'test-bucket', 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        request = {'id': 'default', 'create': False, 'bucket': bucket}
        config_path = self.root_path('_studio/tools/media_config.json')
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            code, result = self.call_post('/api/storage/test', body=request)
            self.assertEqual(code, 200, result)
            self.assertTrue(result['bucketVerified'])
            self.assertFalse(Path(config_path).exists())
            self.assertEqual(self.mock_s3.buckets['test-bucket'], {})
            code, result = self.call_post(route, body=request)
            self.assertEqual(code, 200, result)
            self.assertTrue(result['bucketVerified'])
            self.assertEqual(self.mock_s3.buckets['test-bucket'], {})
            saved = self.load_json(config_path)
            updated = {**request, 'bucket': {**bucket, 'secret_access_key': 'replacement-secret'}}
            with mock.patch.object(self.mock_s3, 'get_object', side_effect=OSError('read failed')):
                code, result = self.call_post(route, body=updated)
                self.assertEqual(code, 400, result)
                self.assertIn('读取验证失败', result['error'])
            self.assertEqual(self.load_json(config_path), saved)
            self.assertEqual(self.mock_s3.buckets['test-bucket'], {})
            code, result = self.call_post(route, body={**request, 'checkBucket': True})
            self.assertEqual(code, 200, result)
            self.assertTrue(result['bucketVerified'])

    def test_access_addresses_can_be_tested_without_saving(self):
        from services import media_settings
        site = {'MEDIA_PUBLIC_BASE': 'https://photo.example', 'MEDIA_AUDIO_PUBLIC_BASE': 'https://audio.example',
                'MEDIA_VIDEO_PUBLIC_BASE': 'https://video.example', 'MEDIA_PRIVATE_BASE': 'https://private.example'}
        before = self.call_get('/api/storage/config')[1]['site']
        with (mock.patch.object(media_settings, '_check_public_photo_address', return_value='readable') as photo,
              mock.patch.object(media_settings, '_check_public_av_address', side_effect=['no-sample', 'unreadable']) as av,
              mock.patch.object(media_settings, '_check_private_address', return_value='reachable') as private):
            code, result = self.call_post('/api/storage/test', body={'site': site})
            self.assertEqual(code, 200, result)
            self.assertEqual(result, {'publicPhotoCheck': 'readable', 'publicAudioCheck': 'no-sample',
                                      'publicVideoCheck': 'unreadable', 'privateAddressCheck': 'reachable'})
            photo.assert_called_once_with(site['MEDIA_PUBLIC_BASE'])
            self.assertEqual(av.call_args_list, [mock.call(site['MEDIA_AUDIO_PUBLIC_BASE'], 'audio'),
                                                 mock.call(site['MEDIA_VIDEO_PUBLIC_BASE'], 'video')])
            private.assert_called_once_with(site['MEDIA_PRIVATE_BASE'])
        self.assertEqual(self.call_get('/api/storage/config')[1]['site'], before)

    def test_storage_bucket_order_persists_independently_of_write_locations(self):
        route = '/api/storage/config'
        bucket = {'provider': 'r2', 'endpoint_url': f'https://{"a" * 32}.r2.cloudflarestorage.com',
                  'bucket_name': 'main-bucket', 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            self.assertEqual(self.call_post(route, body={'id': 'default', 'create': False, 'bucket': bucket})[0], 200)
            self.assertEqual(self.call_post(route, body={'create': True, 'bucket': {**bucket, 'bucket_name': 'archive'}})[0], 200)
            before = self.call_get(route)[1]
            order = ['archive', 'default']
            code, result = self.call_post('/api/storage/group/order', body={'previous': ['default', 'archive'], 'order': order})
            self.assertEqual(code, 200, result)
            self.assertEqual([row['id'] for row in self.call_get(route)[1]['groups']], order)
            self.assertEqual(result['writeBuckets'], before['writeBuckets'])
            self.assertEqual(self.call_post('/api/storage/group/order', body={'previous': order, 'order': ['default']})[0], 409)
            self.assertEqual(self.call_post(route, body={'create': True, 'bucket': {**bucket, 'bucket_name': 'third-bucket'}})[0], 200)
            self.assertEqual([row['id'] for row in self.call_get(route)[1]['groups']], [*order, 'third-bucket'])

    def test_rendered_photo_uploads_keep_their_content_type(self):
        store = media_store.get_store()
        with mock.patch.object(media_store.mimetypes, 'guess_type', return_value=(None, None)):
            for format in ('webp', 'avif'):
                with self.subTest(format=format):
                    key = f'photos/previews/album/photo.{format}'
                    store.write('public', key, b'photo')
                    self.assertEqual(self.mock_s3.buckets['pub-bucket'][key]['content_type'], f'image/{format}')

    def test_single_bucket_config_preserves_logical_locations_in_cloud_backup(self):
        endpoint = f'https://{"a" * 32}.r2.cloudflarestorage.com'
        bucket = {'provider': 'r2', 'endpoint_url': endpoint, 'bucket_name': 'all-media',
                  'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        site = {'MEDIA_PUBLIC_BASE': 'https://relay.example'}
        setup = {'id': 'default', 'create': False, 'bucket': bucket, 'site': site}
        archive = {**bucket, 'bucket_name': 'media-archive'}
        route = '/api/storage/config'
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            code, result = self.call_post(route, body=setup)
            self.assertEqual(code, 200, result)
            self.assertTrue(result['groups'][0]['bucket']['savedCredentials'])
            self.assertNotIn('fixture-', json.dumps(self.call_get(route)[1]))
            code, result = self.call_post('/api/storage/worker-setting', body={'name': 'MEDIA_S3'})
            self.assertEqual(code, 200, result)
            self.assertEqual(json.loads(result['value']), bucket)
            duplicate = {**setup, 'id': 'archive', 'create': True}
            self.assertEqual(self.call_post(route, body=duplicate)[0], 400)
            self.assertEqual(self.call_post(route, body={**duplicate, 'bucket': archive})[0], 200)
            self.assertEqual(self.call_post(route, body={**setup, 'public': bucket, 'private': archive})[0], 400)

            store = configured_media_store()
            key = 'photos/images/album/file.png'
            store.write('public', key, b'visible')
            store.write('private', key, b'protected')
            self.assertEqual(self.mock_s3.buckets['all-media']['private/' + key]['data'], b'protected')
            self.assertEqual(self.mock_s3.buckets['all-media'][key]['data'], b'visible')

            photo = 'photos/images/travel/photo.png'
            store.claim_bucket(photo, 'archive')
            store.write('private', photo, b'private photo')
            self.assertEqual(store.bucket_target('archive'), f'shared:r2:{"a" * 32}/media-archive')
            self.assertIn('private/' + photo, self.mock_s3.buckets['media-archive'])
            self.assertIn('private/' + media_store._route_key(photo), self.mock_s3.buckets['all-media'])
            self.assertFalse(store.exists('public', photo))

            snapshot = data_safety.create_backup('cloud')
            store.delete('private', key)
            self.assertFalse(store.exists('private', key))
            self.assertTrue(store.exists('public', key))
            data_safety.restore_backup(snapshot['id'])
            self.assertEqual(store.read('private', key), b'protected')

    def test_bucket_group_names_and_removal_preserve_storage_targets(self):
        def target(bucket):
            return {'provider': 'r2', 'endpoint_url': f'https://{"a" * 32}.r2.cloudflarestorage.com',
                    'bucket_name': bucket, 'access_key_id': 'id', 'secret_access_key': 'secret'}

        settings = {'bucket': target('pub-bucket'), 'bucket_groups': {'archive': {'bucket': target('public-extra')}}}
        path = Path(self.root_path('_studio/tools/media_config.json'))
        storage.write_json(path, settings)
        endpoint = '/api/storage/group'
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            for identity, name in [('default', '主存储'), ('archive', '归档')]:
                code, result = self.call_post(endpoint, body={'id': identity, 'action': 'rename', 'name': name})
                self.assertEqual(code, 200, result)
                self.assertEqual(next(row['name'] for row in result['groups'] if row['id'] == identity), name)
            stored = self.load_json(path)
            self.assertEqual(stored['bucket_groups'], settings['bucket_groups'])
            self.assertEqual(stored['bucket'], settings['bucket'])
            self.assertEqual(self.call_post(endpoint, body={'id': 'default', 'action': 'delete'})[0], 400)
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'rename', 'name': ' '})[0], 400)

            storage.write_json(path, {**stored, 'write_buckets': {'public_photo': 'archive'}})
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'delete'})[0], 400)
            storage.write_json(path, stored)
            self.mock_s3.put_object(Bucket='public-extra', Key='photos/images/x/a.png', Body=b'photo')
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'delete'})[0], 400)
            self.mock_s3.delete_object(Bucket='public-extra', Key='photos/images/x/a.png')
            route = media_store._route_key('photos/images/x/a.png')
            self.mock_s3.put_object(Bucket='pub-bucket', Key='private/' + route, Body=json.dumps({'bucketId': 'archive'}).encode())
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'delete'})[0], 400)
            self.mock_s3.delete_object(Bucket='pub-bucket', Key='private/' + route)
            jobs = Path(self.root_path('_studio/.local/media-outbox.json'))
            storage.write_json(jobs, [{'bucketId': 'archive'}])
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'delete'})[0], 400)
            storage.write_json(jobs, [])
            self.assertEqual(self.call_post(endpoint, body={'id': 'archive', 'action': 'delete'})[0], 200)
            self.assertEqual(self.load_json(path)['bucket_groups'], {})
            self.assertEqual(self.load_json(path)['bucket_group_names'], {'default': '主存储'})

    def test_storage_settings_save_groups_and_keep_credentials_out_of_reads(self):
        """本机设置支持从空配置新增桶组，旧桶和密钥在编辑时保留。"""
        config_path = Path(self.root_path('_studio/tools/media_config.json'))
        storage.write_json(self.root_path('_studio/tools/publish_config.json'), {})
        path = '/api/storage/config'
        self.assertEqual(self.call_get(path)[1]['groups'], [{'id': 'default', 'name': 'default'}])

        def target(name, account='a'):
            return {'provider': 'r2', 'endpoint_url': f'https://{account * 32}.r2.cloudflarestorage.com',
                    'bucket_name': name, 'access_key_id': f'key-{account}', 'secret_access_key': f'secret-{name}'}

        default = {'id': 'default', 'create': False, 'bucket': target('main-media')}
        added = {'id': 'archive', 'create': True, 'bucket': target('archive-media', 'b')}
        site = {'MEDIA_PUBLIC_BASE': 'https://images.example.com',
                'MEDIA_AUDIO_PUBLIC_BASE': 'https://audio.example.com/files/',
                'MEDIA_VIDEO_PUBLIC_BASE': 'https://video.example.com'}
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            self.assertEqual(self.call_post(path, body=added)[0], 400)
            self.assertFalse(config_path.exists())
            code, result = self.call_post(path, body=default)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['site'], {'MEDIA_PUBLIC_BASE': ''})
            code, result = self.call_post(path, body={**default, 'site': {
                'MEDIA_AUDIO_PUBLIC_BASE': site['MEDIA_AUDIO_PUBLIC_BASE']}})
            self.assertEqual(code, 200, result)
            self.assertEqual(result['site'].get('MEDIA_AUDIO_PUBLIC_BASE'), site['MEDIA_AUDIO_PUBLIC_BASE'])
            self.assertFalse(result['site'].get('MEDIA_VIDEO_PUBLIC_BASE'))
            self.assertEqual(self.call_post(path, body={**default, 'site': site})[0], 200)
            oversized = {**added, 'bucket': {**added['bucket'], 'secret_access_key': 's' * 5_000}}
            code, result = self.call_post(path, body=oversized)
            self.assertEqual(code, 400, result)
            self.assertIn('5 KB', result['error'])
            self.assertEqual([row['id'] for row in self.call_get(path)[1]['groups']], ['default'])
            code, result = self.call_post(path, body=added)
            self.assertEqual(code, 200, result)
            self.assertEqual([row['id'] for row in result['groups']], ['default', 'archive'])
            self.assertEqual(result['site'], site)
            self.assertNotIn('secret-', json.dumps(result))
            self.assertNotIn('key-a', json.dumps(result))
            self.assertEqual(self.call_post(path, body=added)[0], 400)
            empty = dict.fromkeys(site, '')
            code, result = self.call_post(path, body={**default, 'site': empty})
            self.assertEqual(code, 200, result)
            self.assertEqual(result['site'], empty)
            self.assertEqual(self.call_post(path, body={**default, 'site': {'MEDIA_VIDEO_PUBLIC_BASE': 'http://video.example.com'}})[0], 400)
            self.assertEqual(self.call_get(path)[1]['site'], empty)

            edit = {**added, 'create': False}
            destinations = {'public_photo': 'default', 'private_photo': 'archive',
                            'public_audio': 'archive', 'private_audio': 'archive',
                            'public_video': 'default', 'private_video': 'archive'}
            edit['writeBuckets'] = destinations
            edit['bucket'] = {**edit['bucket'], 'access_key_id': '', 'secret_access_key': ''}
            self.assertEqual(self.call_post(path, body=edit)[0], 200)
            self.assertEqual([row['id'] for row in self.call_get(path)[1]['groups']], ['default', 'archive'])
            stored = self.load_json(config_path)
            self.assertEqual(stored['write_buckets'], destinations)
            self.assertEqual(stored['bucket_groups']['archive']['bucket'], added['bucket'])
            self.assertEqual(stored['bucket'], default['bucket'])
            wrong = {**edit, 'bucket': {**edit['bucket'], 'bucket_name': 'another-bucket'}}
            self.assertEqual(self.call_post(path, body=wrong)[0], 400)
            self.assertEqual(self.call_post(path, body={**edit, 'metadataBucket': 'archive'})[0], 400)
            self.assertEqual(self.load_json(config_path), stored)
            self.assertNotIn('metadataBucket', self.call_get(path)[1])
            self.assertNotIn('metadata_bucket', stored)
            self.assertEqual(self.call_get(path)[1]['writeBuckets'], destinations)
            code, result = self.call_post('/api/storage/worker-setting', body={'name': 'MEDIA_BUCKET_GROUPS'})
            self.assertEqual(code, 200, result)
            self.assertEqual(json.loads(result['value']), stored['bucket_groups'])
            self.assertEqual(self.call_get(path)[1]['workerBucketGroups'],
                             {'bytes': len(result['value'].encode('utf-8')), 'limit': 5_000})
            code, result = self.call_post(path, body={**edit, 'bucket': {
                **edit['bucket'], 'secret_access_key': 's' * 5_000}})
            self.assertEqual(code, 400, result)
            self.assertIn('5 KB', result['error'])
            self.assertEqual(self.load_json(config_path), stored)
            code, result = self.call_post('/api/storage/worker-setting', body={'name': 'MEDIA_PHOTO_BUCKETS'})
            self.assertEqual(code, 200, result)
            self.assertEqual(json.loads(result['value']), {'public': 'default', 'private': 'archive'})

    def test_blank_photo_publish_address_uses_b2_or_the_connected_worker(self):
        from services import media_settings
        path = '/api/storage/config'
        photo = self.upload_png('album', 'visible.png', 'blue')
        endpoint = 'https://s3.us-west-004.backblazeb2.com'
        base = {'provider': 'b2', 'endpoint_url': endpoint, 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        request = {'id': 'default', 'create': False, 'bucket': {**base, 'bucket_name': 'pub-bucket'},
                   'site': {'MEDIA_PUBLIC_BASE': '', 'MEDIA_PRIVATE_BASE': 'https://worker.example'}}
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3),
              mock.patch.object(media_settings, 'readable_public_url', return_value=True) as readable):
            code, result = self.call_post(path, body=request)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['site']['MEDIA_PUBLIC_BASE'], '')
            readable.assert_called_once_with(f"{endpoint}/pub-bucket/{photo['thumb']}")
            self.assertEqual(self.load_json(self.root_path('_studio/tools/publish_config.json'))[media_settings.PHOTO_DEFAULT_BASE],
                             f'{endpoint}/pub-bucket')
            readable.return_value = False
            self.assertEqual(self.call_post(path, body=request)[0], 200)
            self.assertEqual(self.load_json(self.root_path('_studio/tools/publish_config.json'))[media_settings.PHOTO_DEFAULT_BASE],
                             'https://worker.example')

    def test_public_photo_address_is_checked_after_saving(self):
        from services import media_settings
        route = '/api/storage/config'
        bucket = {'provider': 'r2', 'endpoint_url': f'https://{"a" * 32}.r2.cloudflarestorage.com',
                  'bucket_name': 'photos', 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        site = {'MEDIA_PUBLIC_BASE': 'https://images.example'}
        request = {'create': False, 'id': 'default', 'bucket': bucket, 'site': site, 'checkPublicPhoto': True}
        samples = [('photos/thumbnails/album/pending.webp', 'default'), ('photos/thumbnails/album/my photo.webp', 'default')]
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3),
              mock.patch.object(media_settings, '_public_photo_samples', return_value=samples),
              mock.patch('services.media_jobs.pending', return_value=[{'key': samples[0][0]}]),
              mock.patch.object(media_settings, 'urlopen') as urlopen):
            response = urlopen.return_value.__enter__.return_value
            response.status = 200
            response.headers = {'Content-Type': 'text/html'}
            code, result = self.call_post(route, body=request)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['publicPhotoCheck'], 'unreadable')
            self.assertEqual(self.call_get(route)[1]['site'], site)
            target = urlopen.call_args.args[0]
            self.assertEqual(target.get_method(), 'HEAD')
            self.assertEqual(target.full_url, 'https://images.example/photos/thumbnails/album/my%20photo.webp')
            self.assertTrue(target.get_header('User-agent').startswith('Mozilla/5.0'))
            self.assertIn('image/webp', target.get_header('Accept'))
            response.headers = {'Content-Type': 'image/webp'}
            self.assertEqual(self.call_post(route, body=request)[1]['publicPhotoCheck'], 'readable')

    def test_public_audio_and_video_addresses_are_checked_after_saving(self):
        from services import av_storage, media_settings
        route = '/api/storage/config'
        bucket = {'provider': 'r2', 'endpoint_url': f'https://{"a" * 32}.r2.cloudflarestorage.com',
                  'bucket_name': 'media', 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        site = {'MEDIA_AUDIO_PUBLIC_BASE': 'https://audio.example/files', 'MEDIA_VIDEO_PUBLIC_BASE': 'https://video.example'}
        request = {'create': False, 'id': 'default', 'bucket': bucket, 'site': site,
                   'checkPublicAudio': True, 'checkPublicVideo': True}
        audio_key, video_key = f'av/public/audios/{"a" * 32}.mp3', f'av/public/videos/{"b" * 32}.mp4'
        index = {f'audios/{"c" * 32}.mp3': {'scope': 'private', 'key': f'av/encrypted/{"c" * 32}.bin'},
                 f'audios/{"a" * 32}.mp3': {'scope': 'public', 'key': audio_key, 'storedSize': 100},
                 f'videos/{"d" * 32}.mp4': {'scope': 'private', 'key': f'av/encrypted/{"d" * 32}.bin'}}
        storage.write_json(self.data_path(av_storage.INDEX), index)
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3),
              mock.patch.object(media_settings, 'urlopen') as urlopen):
            response = urlopen.return_value.__enter__.return_value
            response.status = 200
            response.headers = {'Content-Length': '100'}
            code, result = self.call_post(route, body=request)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['publicAudioCheck'], 'readable')
            self.assertEqual(result['publicVideoCheck'], 'no-sample')
            self.assertEqual([call.args[0].full_url for call in urlopen.call_args_list],
                             [f'{site["MEDIA_AUDIO_PUBLIC_BASE"]}/{audio_key}'])

            index[f'videos/{"b" * 32}.mp4'] = {'scope': 'public', 'key': video_key, 'storedSize': 200}
            storage.write_json(self.data_path(av_storage.INDEX), index)
            urlopen.reset_mock()
            code, result = self.call_post(route, body=request)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['publicAudioCheck'], 'readable')
            self.assertEqual(result['publicVideoCheck'], 'unreadable')
            self.assertEqual([call.args[0].full_url for call in urlopen.call_args_list],
                             [f'{site["MEDIA_AUDIO_PUBLIC_BASE"]}/{audio_key}', f'{site["MEDIA_VIDEO_PUBLIC_BASE"]}/{video_key}'])
            self.assertEqual(self.call_get(route)[1]['site'], {'MEDIA_PUBLIC_BASE': '', **site})

    def test_private_media_address_is_saved_for_publication(self):
        endpoint = f'https://{"a" * 32}.r2.cloudflarestorage.com'
        bucket = {'provider': 'r2', 'endpoint_url': endpoint, 'bucket_name': 'photos',
                  'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}
        route = '/api/storage/config'
        field = 'MEDIA_PRIVATE_BASE'
        site = {'MEDIA_PUBLIC_BASE': 'https://images.example', field: 'https://sync.example'}
        request = {'create': False, 'id': 'default', 'bucket': bucket, 'site': site}
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            code, result = self.call_post(route, body=request)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['site'], site)
            for value in ('http://sync.example', 'https://sync.example/media'):
                self.assertEqual(self.call_post(route, body={**request,'site':{field:value}})[0],400)
            self.assertEqual(self.call_get(route)[1]['site'], site)
        self.assertEqual(self.load_json(self.root_path('_studio/tools/publish_config.json')), site)

    def test_storage_credentials_rotate_without_repointing_default(self):
        endpoint = 'https://s3.us-west-004.backblazeb2.com'
        common = {'provider': 'b2', 'endpoint_url': endpoint, 'access_key_id': 'old-id',
                  'secret_access_key': 'old-secret'}
        initial = named_bucket_config({**common,'bucket_name':'old-public'}, {**common,'bucket_name':'old-private'})
        storage.write_json(self.root_path('_studio/tools/media_config.json'), initial)
        storage.write_json(self.root_path('_studio/tools/publish_config.json'), {'MEDIA_PUBLIC_BASE':'https://relay.example'})
        path = '/api/storage/config'
        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            original = configured_media_store().identity()
            private = next(row for row in self.call_get(path)[1]['groups'] if row['id'] == 'private-store')
            request = {'id':private['id'],'create':False,'bucket':{**private['bucket'],'access_key_id':'new-id'}}
            self.assertEqual(self.call_post(path,body=request)[0],400)
            request['bucket']['secret_access_key']='new-secret'
            self.assertEqual(self.call_post(path,body=request)[0],200)
            self.assertEqual(configured_media_store().identity(),original)
            saved = media_store.load_config()
            self.assertEqual(saved['bucket_groups']['public-store']['bucket']['secret_access_key'],'old-secret')
            self.assertEqual(saved['bucket']['secret_access_key'],'new-secret')

    def test_named_default_buckets_preserve_routes_and_worker_settings(self):
        from services import media_settings
        common = {'provider':'b2','endpoint_url':'https://s3.us-west-004.backblazeb2.com',
                  'access_key_id':'fixture-id','secret_access_key':'fixture-secret'}
        settings = named_bucket_config({**common,'bucket_name':'pub-bucket'},{**common,'bucket_name':'priv-bucket'},
                                       public_id='pub-bucket',private_id='priv-bucket')
        storage.write_json(self.root_path('_studio/tools/media_config.json'), settings)
        key = 'photos/images/album/photo.png'
        with (mock.patch.object(media_store,'get_store',configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            store=configured_media_store()
            for scope in ('public','private'):
                store.write(scope,key,scope.encode())
            self.assertEqual(json.loads(media_settings.worker_setting('MEDIA_S3'))['routes'],settings['bucket_routes'])
            self.assertEqual(set(data_safety._cloud_keys(store,data_safety._bucket_targets(store))),
                {('default','public',key),('default','private',key)})
            self.assertEqual(data_safety._restore_bucket_targets(store,data_safety._bucket_targets(store)),
                             data_safety._bucket_targets(store))
            config=self.call_get('/api/storage/config')[1]
            private=next(row for row in config['groups'] if row['id']=='priv-bucket')
            request={'id':private['id'],'create':False,'bucket':{**private['bucket'],'secret_access_key':'replacement-secret'},
                     'writeBuckets':{'public_audio':'priv-bucket'}}
            self.assertEqual(self.call_post('/api/storage/config',body=request)[0],200)
            saved=configured_media_store()
            self.assertEqual(saved._private_settings['secret_access_key'],'replacement-secret')
            self.assertEqual(saved._group('priv-bucket')._remote_prefix('public'),'public/')
            self.assertEqual(saved.read('public',key),b'public')
            self.assertEqual(saved.read('private',key),b'private')

    def test_new_storage_bucket_uses_its_name_and_can_be_selected_in_the_same_save(self):
        path = '/api/storage/config'

        def target(name, account):
            return {'provider': 'r2', 'endpoint_url': f'https://{account * 32}.r2.cloudflarestorage.com',
                    'bucket_name': name, 'access_key_id': 'fixture-id', 'secret_access_key': 'fixture-secret'}

        with (mock.patch.object(media_store, 'get_store', configured_media_store),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            code, result = self.call_post(path, body={'id': 'default', 'create': False, 'bucket': target('main-bucket', 'a')})
            self.assertEqual(code, 200, result)
            code, result = self.call_post(path, body={'create': True, 'bucket': target('my-video', 'b'),
                                                     'writeBuckets': {'public_video': '@new', 'private_video': '@new'}})
            self.assertEqual(code, 200, result)
            self.assertEqual(result['savedBucketId'], 'my-video')
            self.assertEqual(result['writeBuckets']['public_video'], 'my-video')
            self.assertEqual(result['writeBuckets']['private_video'], 'my-video')
            self.assertEqual(configured_media_store().write_buckets['public_video'], 'my-video')
            code, result = self.call_post(path, body={'create': True, 'bucket': target('my-video', 'c')})
            self.assertEqual(code, 200, result)
            self.assertEqual(result['savedBucketId'], 'my-video-2')
            self.assertEqual([row['bucket']['bucket_name'] for row in result['groups']], ['main-bucket', 'my-video', 'my-video'])

    def test_split_media_accounts_route_images_and_policies_by_scope(self):
        public = {'provider':'r2','endpoint_url':f"https://{'a'*32}.r2.cloudflarestorage.com",
                  'bucket_name':'pub-bucket','access_key_id':'public-id','secret_access_key':'public-secret'}
        private = {'provider':'b2','endpoint_url':'https://s3.us-west-004.backblazeb2.com',
                   'bucket_name':'priv-bucket','access_key_id':'private-id','secret_access_key':'private-secret'}
        private_client=MockS3Client()
        with mock.patch('boto3.client',side_effect=[self.mock_s3,private_client]) as connect:
            store=configured_media_store(named_bucket_config(public,private))
        self.assertEqual([(call.kwargs['region_name'],call.kwargs['aws_access_key_id']) for call in connect.call_args_list],
                         [('auto','public-id'),('us-west-004','private-id')])
        key='photos/images/album/photo.png'
        policy='_maers/private-tokens/g_'+'a'*32+'.json'
        store.write('public',key,b'public')
        store.write('private',key,b'private')
        store.write_policy(policy,b'token')
        self.assertEqual(store.read('public',key),b'public')
        self.assertEqual(store.read_private(key),b'private')
        self.assertEqual(set(store.keys('private',include_policies=True)),{key,policy})
        self.assertFalse(self.mock_s3.buckets['priv-bucket'])
        self.assertFalse(private_client.buckets['pub-bucket'])
        with (mock.patch.object(private_client,'get_paginator') as versions,
              mock.patch.object(private_client,'delete_object') as delete):
            versions.return_value.paginate.return_value=[{'Versions':[{'Key':key,'VersionId':'old'}]}]
            store.delete('private',key)
        versions.assert_called_once_with('list_object_versions')
        delete.assert_called_once_with(Bucket='priv-bucket',Key=key,VersionId='old')
        self.assertTrue(store.exists('public',key))

    def test_current_storage_targets_reject_duplicate_physical_buckets(self):
        endpoint=f"https://{'a'*32}.r2.cloudflarestorage.com"
        public={'provider':'r2','endpoint_url':endpoint,'bucket_name':'pub-bucket','access_key_id':'id','secret_access_key':'secret'}
        private={**public,'bucket_name':'priv-bucket','access_key_id':'other'}
        with mock.patch('boto3.client',return_value=self.mock_s3):
            store=configured_media_store(named_bucket_config(public,private))
            cross=configured_media_store(named_bucket_config(public,{**private,'endpoint_url':f"https://{'b'*32}.r2.cloudflarestorage.com"}))
            self.assertNotEqual(store.identity(),cross.identity())
            alias={**public,'endpoint_url':endpoint.replace('.r2.','.eu.r2.')}
            with self.assertRaisesRegex(ValueError,'已添加过这个桶'):
                configured_media_store(named_bucket_config(public,alias))
            with self.assertRaises(ValueError):
                configured_media_store({'public':public,'private':private})

    def test_local_photo_paths_reject_escape_and_preserve_same_location(self):
        key = 'photos/images/travel/photo.png'
        self.assertEqual(local_media.path(key), Path(self.root_path(key)))
        for invalid in ('photos/images/../photo.png', 'photos/images/travel/../../secret.png',
                        'photos/images/travel/photo.png/extra', 'photos/images/travel/CON.png'):
            with self.subTest(key=invalid), self.assertRaises(ValueError):
                local_media.path(invalid)

    def test_b2_delete_removes_exact_object_versions_without_hiding_or_touching_neighbours(self):
        """转私密或删除时永久移除 B2 当前及旧版本，同名前缀的另一张图片不受影响。"""
        client = mock.Mock()
        key = 'photos/images/travel/photo.png'
        client.get_paginator.return_value.paginate.return_value = [{
            'Versions': [{'Key': key, 'VersionId': 'new'}, {'Key': key, 'VersionId': 'old'},
                         {'Key': key + '.backup', 'VersionId': 'unrelated'}],
            'DeleteMarkers': [{'Key': key, 'VersionId': 'hidden'}]}]
        store = media_store.MediaStore(client, 'public', 'private', {'provider': 'b2'})
        store.delete('public', key)
        self.assertEqual(client.delete_object.call_args_list, [
            mock.call(Bucket='public', Key=key, VersionId=version) for version in ('new', 'old', 'hidden')])
        client.delete_object.reset_mock()
        client.get_paginator.return_value.paginate.return_value = [{}]
        store.delete('public', key)
        client.delete_object.assert_not_called()

    def test_failed_gallery_cache_rebuild_closes_connection_and_keeps_old_cache(self):
        """校验失败不能替换完整缓存，并应关闭临时数据库、删除残留文件。"""
        self.upload_png('album', 'kept.png', 'blue')
        original_cache = Path(config.GALLERY_DB).read_bytes()
        source = self.gallery_json()
        source['album'].append({'id': 'invalid', 'name': 'bad.png', 'path': '../outside.png'})
        storage.write_json(photos.GALLERY_JSON_FILE, source)
        connect = sqlite3.connect
        connections = []
        def track_connection(path):
            connection = connect(path)
            connections.append(connection)
            return connection
        with mock.patch.object(sqlite3, 'connect', side_effect=track_connection), self.assertRaises(ValueError):
            photos.rebuild_cache()
        self.assertEqual(Path(config.GALLERY_DB).read_bytes(), original_cache)
        self.assertEqual(len(connections), 1)
        with self.assertRaises(sqlite3.ProgrammingError):
            connections[0].execute('SELECT 1')
        self.assertEqual(list(Path(self.temp_data).glob('.gallery-cache-*')), [])

    def write_file(self, path, content):
        storage.write_bytes(path, content if isinstance(content, bytes) else content.encode('utf-8'))
        return path

    def test_cms_reads_external_json_before_editing(self):
        self.add_node('n1', '原始标题')
        self.assertEqual(self.fetch_tree()['root'][0]['title'], '原始标题')
        path = self.data_path('games-tree.json')
        tree = self.load_json(path)
        tree['root'][0]['tags'] = ['外部更新']
        storage.write_json(path, tree)
        self.assertEqual(self.cms('update', {'id': 'n1', 'data': {'title': '新标题'}})[0], 200)
        self.assertEqual(self.fetch_tree()['root'][0]['tags'], ['外部更新'])


    def test_work_source_updates_title_cover_and_deletions(self):
        self.add_node('n1','第一篇')
        self.add_node('n2','第二篇')
        self.cms('update',{'id':'n1','data':{'title':'新标题','content':'正文','coverImage':'photos/images/_games/x.png'}})
        self.cms('delete',{'id':'n2'})
        cms.validate_sources()
        self.assertEqual(self.fetch_tree()['root'],[{'id':'n1','type':'note','title':'新标题','tags':[],
                         'content':'正文','coverImage':'photos/images/_games/x.png','customBodySaved':True}])

    def test_03b_inline_cms_document_roundtrip(self):
        query = {'module': ['videos']}
        code, created = self.call_post('/api/cms/document', query, {
            'id': 'inline', 'create': True, 'previous': None,
            'data': {'title': '内联作品', 'content': '# 标题\n\n正文'},
        })
        self.assertEqual(code, 200, created)
        self.assertEqual(created['content'], '# 标题\n\n正文')
        code, saved = self.call_post('/api/cms/document', query, {
            'id': 'inline', 'create': False,
            'data': {'content': '# 新标题\n\n新正文'},
            'previous': {key: created[key] for key in ('title', 'tags', 'coverImage', 'revision')},
        })
        self.assertEqual(code, 200, saved)
        self.assertEqual(saved['content'], '# 新标题\n\n新正文')
        node = self.fetch_tree('videos')['root'][0]
        self.assertEqual((node['title'], node['content']), ('内联作品', '# 新标题\n\n新正文'))

    def test_04_gallery_rebuild_preserves_source_and_metadata(self):
        self.upload_png('album', 'a.png', 'red')
        source = self.gallery_json()
        for corrupt in (False, True):
            os.remove(config.GALLERY_DB)
            if corrupt:
                self.write_file(config.GALLERY_DB, b'broken')
            photos.rebuild_cache()
            with closing(sqlite3.connect(config.GALLERY_DB)) as connection:
                rows = connection.execute('SELECT id,path,created_at FROM photos').fetchall()
            self.assertEqual(rows, [(source['album'][0]['id'], source['album'][0]['path'],
                                     source['album'][0]['created_at'])])
            self.assertEqual(self.gallery_json(), source)

    def test_startup_repairs_stale_or_corrupt_gallery_cache(self):
        source = Path(photos.GALLERY_JSON_FILE)
        storage.write_json(source, {'album': [
            {'id': 'one', 'name': 'a.png', 'path': 'photos/images/album/a.png', 'tags': ['old']},
        ]})
        photos.prepare_gallery()
        original = source.stat()
        source.write_bytes(source.read_bytes().replace(b'old', b'new'))
        os.utime(source, ns=(original.st_atime_ns, original.st_mtime_ns))
        photos.prepare_gallery()
        with closing(photos.get_db()) as db, db:
            self.assertEqual(json.loads(db.execute('SELECT tags FROM photos').fetchone()[0]), ['new'])
            db.execute("UPDATE photos SET tags='[]'")
        photos.prepare_gallery()
        with closing(photos.get_db()) as db:
            self.assertEqual(json.loads(db.execute('SELECT tags FROM photos').fetchone()[0]), ['new'])
        Path(config.GALLERY_DB).write_bytes(b'broken')
        photos.prepare_gallery()
        with closing(photos.get_db()) as db:
            self.assertEqual(json.loads(db.execute('SELECT tags FROM photos').fetchone()[0]), ['new'])

    def test_05_parallel_cms_updates_keep_every_change(self):
        for index in range(10):
            self.add_node(f'n{index}', f'文档{index}')
        def update(index):
            return self.cms('update', {'id': f'n{index}', 'data': {'tags': [f'tag{index}']}})[0]
        with ThreadPoolExecutor(max_workers=6) as pool:
            self.assertEqual(list(pool.map(update, range(10))), [200] * 10)
        nodes = {node['id']: node for node in self.fetch_tree()['root']}
        for index in range(10):
            self.assertEqual(nodes[f'n{index}']['tags'], [f'tag{index}'])

    def test_07_json_publish_failure_rolls_back_inline_body(self):
        self.add_node('n1', '原文件')
        self.cms('update', {'id': 'n1', 'data': {'content': '原正文'}})
        original = self.fetch_tree()
        replace = os.replace
        failed = False
        def fail_once(source, target):
            nonlocal failed
            if target.endswith('games-tree.json') and not failed:
                failed = True
                raise OSError('simulated disk error')
            return replace(source, target)
        with mock.patch.object(storage.os, 'replace', side_effect=fail_once):
            code, _ = self.cms('update', {'id': 'n1', 'data': {'title': '新文件', 'content': '新正文'}})
        self.assertEqual(code, 500)
        self.assertEqual(self.fetch_tree(), original)
        self.assertEqual(self.fetch_tree()['root'][0]['content'], '原正文')

    def test_08_atomic_replace_failure_preserves_previous_snapshot(self):
        path = self.data_path('snapshot.json')
        storage.write_json(path, {'old': True})
        with mock.patch.object(storage.os, 'replace', side_effect=OSError('no space')):
            with self.assertRaises(OSError):
                storage.write_json(path, {'new': True})
        self.assertEqual(self.load_json(path), {'old': True})
        self.assertFalse(any(name.startswith('.maers-') for name in os.listdir(self.temp_data)))

    def test_09_invalid_snapshot_shapes_never_replace_data(self):
        cases = [('/api/admin/site-settings', {'name': 42}, self.data_path('site-settings.json')),
                 ('/api/space/bookmarks', {'root': 'bad'}, config.SPACE_DATA)]
        for endpoint, body, path in cases:
            with self.subTest(endpoint=endpoint, body=body):
                storage.write_json(path, {'sentinel': True})
                self.assertEqual(self.call_post(endpoint, body=body)[0], 400)
                self.assertEqual(self.load_json(path), {'sentinel': True})

    def test_10_unknown_routes_methods_and_action_shapes(self):
        self.assertEqual(self.call_get('/api/does_not_exist')[0], 404)
        self.assertEqual(self.call_post('/api/cms/fetch')[0], 405)
        for action, body in [('add', {}), ('update', {'id': 'n', 'data': []}),
                             ('reorder', {'ids': [1]}), ('unknown', {})]:
            self.assertEqual(self.call_post('/api/cms/node', {'module': ['games'], 'action': [action]}, body)[0], 400)

    def test_11_arbitrary_working_directory_is_safe(self):
        elsewhere = os.path.join(self.temp_root, 'unrelated')
        os.mkdir(elsewhere)
        previous = os.getcwd()
        try:
            os.chdir(elsewhere)
            self.add_node('n1', '绝对路径')
            self.upload_png('album', 'a.png', 'blue')
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'name': '测试'})[0], 200)
            self.assertEqual(self.call_get('/api/catalog/bilibili/videos')[0], 200)
            self.assertTrue(os.path.isfile(self.data_path('site-settings.json')))
            self.assertEqual(self.fetch_tree()['root'][0]['content'], '')
            self.assertEqual(os.listdir(elsewhere), [])
        finally:
            os.chdir(previous)

    def test_janitor_reads_inline_source_references(self):
        self.add_node('n1', '有引用的正文')
        self.assertEqual(self.call_post('/api/admin/clean_unused_images', body={})[0], 200)
        self.assertEqual(self.fetch_tree()['root'][0]['title'], '有引用的正文')

    def test_13_corrupted_source_aborts_cleanup(self):
        path = self.write_file(self.root_path('photos', 'images', '_games', 'must-keep.png'), '正文')
        self.write_file(self.data_path('games-tree.json'), '{broken')
        self.assertNotEqual(self.call_post('/api/admin/clean_unused_images', body={})[0], 200)
        self.assertTrue(os.path.exists(path))

    def test_15_corrupt_sources_are_not_overwritten(self):
        valid_keyring = {'v': 1, 'dek_id': '0123456789abcdef',
                         'pw': {'salt': 'c2FsdA==', 'iter': 10000, 'wrap': 'enc:a'},
                         'rc': {'salt': 'c2FsdA==', 'iter': 10000, 'wrap': 'enc:b'}, 'master_only': True, 'groups': {}}
        cases = [('space-tree.json', '/api/space/bookmarks', {'id': 'old', 'revision': '0' * 64, 'action': 'delete'}),
                 ('crypto-keyring.json', '/api/crypto/keyring', valid_keyring)]
        for filename, endpoint, body in cases:
            with self.subTest(filename=filename):
                path = self.write_file(self.data_path(filename), '{broken')
                self.assertNotEqual(self.call_post(endpoint, body=body)[0], 200)
                self.assertEqual(Path(path).read_text(encoding='utf-8'), '{broken')

    def test_16_tag_category_failure_rolls_back_source_changes(self):
        """CMS 标签分类发布失败，节点标签与分类文件一起回滚。"""
        self.add_node('n1', '标签回滚')
        self.cms('update', {'id': 'n1', 'data': {'tags': ['old']}})
        self._assert_tag_category_rollback('games', self.fetch_tree)

    def test_photo_tag_category_failure_rolls_back_gallery(self):
        """图库标签分类发布失败，图片标签与分类文件一起回滚。"""
        image = self.upload_png('album', 'a.png', 'green')
        photos.update_tags(image['id'], ['old'])
        self._assert_tag_category_rollback('photos', self.gallery_json)

    def _assert_tag_category_rollback(self, module, read_source):
        cms.save_tag_categories([{'name': '分类', 'tags': ['old']}], module)
        before = read_source()
        with mock.patch.object(cms.cms_tags, 'save_categories', side_effect=OSError('disk error')):
            with self.assertRaises(OSError):
                cms.save_tag_catalog(module, {
                    'categories': [{'name': '分类', 'tags': ['new']}],
                    'changes': [{'oldName': 'old', 'newName': 'new'}],
                })
        self.assertEqual(before, read_source())
        self.assertEqual(cms.get_tag_categories(module)[0]['tags'], ['old'])

    def test_media_paths_reject_traversal_and_poisoned_gallery_rows(self):
        target=self.write_file(self.root_path('outside.bin'),b'keep')
        for field in ('name','category'):
            for value in ('../outside.bin','..\\outside.bin','C:\\outside.bin','/outside.bin','..','NUL'):
                with self.subTest(field=field,value=value),self.assertRaises(ValueError):
                    photos.register_photo({'category':'album','path':'photos/images/album/safe.jpg','name':'safe.jpg',field:value})
        self.assertEqual(self.call_post('/upload',{'category':['../escape']},file_data=b'image')[0],400)
        poisoned={'id':'bad','name':'bad','path':'photos/images/album/../../../outside.bin'}
        storage.write_json(self.data_path('photos-data.json'),{'album':[poisoned]})
        with self.assertRaises(ValueError):
            photos.rebuild_cache()
        self.assertEqual(Path(target).read_bytes(),b'keep')

    def test_23_delete_publish_failure_restores_all_files_and_source(self):
        image = self.upload_png('album', 'keep.png', 'blue')
        before = self.gallery_json()
        keys = [image[field] for field in ('path', 'thumb', 'preview')]
        with mock.patch.object(photos, 'sync_gallery_js', side_effect=OSError('publish failed')):
            self.assertEqual(self.call_post('/api/photos/delete', body={'id': image['id']})[0], 500)
        self.assertEqual(self.gallery_json(), before)
        self.assertTrue(all(os.path.isfile(self.root_path(key)) for key in keys))
        with closing(photos.get_db()) as connection:
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM photos').fetchone()[0], 1)
        remove = storage.remove
        def fail_second(path):
            if path.endswith('.webp'):
                raise OSError('remove failed')
            remove(path)
        with mock.patch.object(storage, 'remove', side_effect=fail_second):
            self.assertEqual(self.call_post('/api/photos/delete', body={'id': image['id']})[0], 500)
        self.assertTrue(all(os.path.isfile(self.root_path(key)) for key in keys))
        self.assertEqual(self.gallery_json(), before)
        photos.DISABLE_MEDIA_SYNC = False
        with mock.patch('threading.Thread') as thread, mock.patch.object(photos, 'sync_gallery_js', side_effect=OSError('full')):
            self.assertEqual(self.call_post('/api/photos/delete', body={'id': image['id']})[0], 500)
            thread.assert_not_called()

    def test_26_shared_cover_survives_note_delete_and_cover_removal(self):
        from services import janitor
        image = self.upload_png('_games', 'shared.png', 'red')
        for node_id in ('first', 'second'):
            self.add_node(node_id, node_id)
            self.assertEqual(self.cms('update', {'id': node_id, 'data': {'coverImage': image['path']}})[0], 200)
        self.assertEqual(self.cms('delete', {'id': 'first'})[0], 200)
        janitor.clean_unused_images()
        for field in ('path', 'thumb', 'preview'):
            self.assertTrue(os.path.isfile(self.root_path(image[field])))
        self.add_node('third', 'third')
        self.cms('update', {'id': 'third', 'data': {'coverImage': image['path']}})
        self.assertEqual(self.cms('update', {'id': 'second', 'data': {'coverImage': None}})[0], 200)
        janitor.clean_unused_images()
        self.assertTrue(os.path.isfile(self.root_path(image['thumb'])))
        self.cms('update', {'id': 'third', 'data': {'coverImage': None}})
        janitor.clean_unused_images()
        self.assertFalse(os.path.exists(self.root_path(image['thumb'])))

    def test_29_janitor_keeps_encoded_relative_and_cdn_media_references(self):
        from services import janitor
        from urllib.parse import quote
        image = self.upload_png('_games', 'encoded.png', 'blue')
        self.add_node('encoded', '编码引用')
        for reference in (image['path'].replace('_games', '%5Fgames'),
                          '../' + image['path'] + '?v=1#image',
                          'https://pubimg.example.com/' + image['thumb'].replace('_games', '%5Fgames')):
            self.cms('update', {'id': 'encoded', 'data': {'content': f'![x]({reference})'}})
            janitor.clean_unused_images()
            self.assertTrue(os.path.isfile(self.root_path(image['path'])), reference)
            self.assertTrue(os.path.isfile(self.root_path(image['thumb'])), reference)
        named = self.write_file(self.root_path('photos/images/_games/图片 空格.png'), b'image')
        self.cms('update', {'id': 'encoded', 'data': {'content': f'![x]({quote("photos/images/_games/图片 空格.png")})'}})
        janitor.clean_unused_images()
        self.assertTrue(os.path.isfile(named))
        literal = self.write_file(self.root_path('photos/images/_games/literal%20.png'), b'literal percent')
        self.cms('update', {'id': 'encoded', 'data': {'content': '![x](photos/images/_games/literal%2520.png)'}})
        janitor.clean_unused_images()
        self.assertTrue(os.path.isfile(literal), 'URL 只能解码一次')


    def test_cloud_registration_failure_keeps_relay_unacknowledged_and_retries(self):
        import io
        import routes
        from urllib.error import HTTPError
        from urllib.parse import parse_qs, urlsplit
        from services import relay_media
        path='photos/images/album/retry.png'
        photo_id='12345678-1234-4234-8234-123456789abc'
        body={'scope':'photos','operation':'upload','id':'','payload':{'path':path,'photoId':photo_id,'name':'retry.png'}}
        query={'_relay_source':['https://relay.example'],'_relay_key':['cloud-retry']}
        image=make_test_png_bytes('red')
        ready=False
        def download(request,timeout):
            parsed=urlsplit(request.full_url)
            self.assertEqual((parsed.scheme,parsed.netloc,parsed.path),('https','relay.example','/api/drafts/media'))
            self.assertEqual(parse_qs(parsed.query),{'path':[path]})
            self.assertEqual(request.get_header('X-sync-key'),'test-access')
            if not ready:
                raise HTTPError(request.full_url,404,'Not Found',{},io.BytesIO(b'{"code":"draft_image_missing"}'))
            response=io.BytesIO(image)
            response.headers={'X-Maers-Image-Size':str(len(image)),'X-Maers-Bucket':'default'}
            return response
        with mock.patch.object(relay_media,'build_opener') as opener:
            opener.return_value.open.side_effect=download
            merge=lambda:routes.dispatch_post('/api/relay/cloud-resource',query,body,relay_secret='test-access')
            self.assertEqual(merge(), (503, {'code': 'draft_image_missing', 'error': relay_media.MISSING}))
            self.assertFalse(os.path.exists(self.data_path('.relay-receipts.json')))
            self.assertEqual(self.gallery_json(),{})
            ready=True
            code,result=merge()
            self.assertEqual(code,200,result)
            self.assertEqual(merge(),(code,result))
        self.assertEqual(result['_draft_media'],[path])
        row=self.gallery_json()['album'][0]
        self.assertEqual(row['id'],photo_id)
        self.assertTrue(os.path.isfile(self.root_path(row['thumb'])))
        self.assertNotIn('test-access',Path(self.data_path('.relay-receipts.json')).read_text(encoding='utf-8'))
        self.assertNotIn(path,self.mock_s3.buckets['pub-bucket'])

    def test_registration_derivative_failure_restores_files_and_can_retry(self):
        import routes
        from services import media_jobs,relay_media
        key='photos/images/album/local.png'
        local_bytes=make_test_png_bytes('red')
        original=self.write_file(self.root_path(key),local_bytes)
        body={'scope':'photos','operation':'upload','id':'','payload':{'name':'local.png','path':key,
              'photoId':'12345678-1234-4234-8234-123456789abc'}}
        query={'_relay_source':['https://relay.example'],'_relay_key':['derive-retry']}
        write_bytes=storage.write_bytes
        def fail_preview(path,data):
            if str(path).endswith('.avif'):raise OSError('preview disk error')
            return write_bytes(path,data)
        staged=relay_media.DraftImage(make_test_png_bytes('blue'),'default',None)
        with mock.patch.object(relay_media,'read',return_value=staged):
            merge=lambda:routes.dispatch_post('/api/relay/cloud-resource',query,body,relay_secret='test-access')
            with mock.patch.object(storage,'write_bytes',side_effect=fail_preview):
                self.assertEqual(merge()[0],500)
            self.assertEqual(Path(original).read_bytes(),local_bytes)
            self.assertFalse(os.path.exists(self.data_path('.relay-receipts.json')))
            self.assertFalse(media_jobs.pending())
            self.assertEqual(merge()[0],200)
        self.assertNotIn(key,self.mock_s3.buckets['pub-bucket'])
        self.assertEqual(media_jobs.retry(for_publish=True)['completed'],3)
        self.assertEqual(self.mock_s3.buckets['pub-bucket'][key]['data'],staged.data)

    def test_cleanup_preserves_inline_text_with_special_characters(self):
        from services import janitor
        titles=['C#入门','URL%20编码','百分号%23与#井号']
        for index,title in enumerate(titles):
            self.add_node(f'special-{index}',title)
            self.cms('update',{'id':f'special-{index}','data':{'content':f'正文 {title}'}})
        before=self.fetch_tree()
        orphan=self.write_file(self.root_path('photos','images','_games','未引用.png'),b'orphan')
        for _ in range(2):
            janitor.clean_unused_images()
            self.assertEqual(self.fetch_tree(),before)
        self.assertFalse(os.path.exists(orphan))

    def test_36_janitor_keeps_literal_gallery_paths_in_all_three_tiers(self):
        from services import janitor
        rows = []
        originals = {}
        for index, name in enumerate(('literal%20', 'C#相片', '图片%23', 'literal%2520')):
            row = {'id': f'literal-{index}', 'name': name + '.png',
                   'path': f'photos/images/album/{name}.png',
                   'thumb': f'photos/thumbnails/album/{name}.webp',
                   'preview': f'photos/previews/album/{name}.avif'}
            rows.append(row)
            for field in ('path', 'thumb', 'preview'):
                key = row[field]
                originals[key] = key.encode('utf-8')
                self.write_file(self.root_path(key), originals[key])
        storage.write_json(self.data_path('photos-data.json'), {'album': rows})
        orphan = self.write_file(self.root_path('photos/images/album/unreferenced.png'), b'orphan')
        for _ in range(2):
            janitor.clean_unused_images()
            self.assertEqual([row['path'] for row in self.gallery_json()['album']], [row['path'] for row in rows])
            for key, expected in originals.items():
                self.assertEqual(Path(self.root_path(key)).read_bytes(), expected)
        self.assertFalse(os.path.exists(orphan))

    def test_37_janitor_distinguishes_literal_cover_paths_from_encoded_body_urls(self):
        from services import janitor
        cover = self.write_file(self.root_path('photos/images/_games/封面#literal%20.png'), b'cover')
        body_image = self.write_file(self.root_path('photos/images/_games/body%20.png'), b'body')
        orphan = self.write_file(self.root_path('photos/images/_games/body .png'), b'orphan')
        self.add_node('special', '封面与链接')
        self.cms('update', {'id': 'special', 'data': {
            'coverImage': 'photos/images/_games/封面#literal%20.png',
            'content': '![正文](photos/images/%5Fgames/body%2520.png?v=1#preview)'}})
        janitor.clean_unused_images()
        self.assertTrue(os.path.isfile(cover))
        self.assertTrue(os.path.isfile(body_image))
        self.assertFalse(os.path.exists(orphan))

    def test_38_janitor_keeps_config_file_keys_and_decodes_explicit_remote_urls(self):
        from services import janitor
        paths = ['photos/images/_games/music#literal%20.png',
                 'photos/images/_games/space#literal%20.png',
                 'photos/images/_games/remote literal.png']
        for key in paths:
            self.write_file(self.root_path(key), b'config image')
        storage.write_json(config.MUSIC_DATA, [{'cover': paths[0],
            'remote': 'https://pubimg.example.com/photos/images/%5Fgames/remote%20literal.png?v=1#preview'}])
        storage.write_json(config.SPACE_DATA, {'root': [{'id': 'icon', 'type': 'link', 'name': '网站',
            'url': 'https://example.org', 'content': '', 'tags': [], 'icon': paths[1]}]})
        for _ in range(2):
            janitor.clean_unused_images()
            self.assertTrue(all(os.path.isfile(self.root_path(key)) for key in paths))
