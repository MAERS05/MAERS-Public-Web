"""音视来源、授权和收录回归。"""

import base64
import json
import os
import subprocess
from email.message import Message
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from PIL import Image

from server import Handler
from services import catalog_http, janitor, local_av, music, music_api, musicdl_catalog, resource_categories, work_catalog, ytdlp
from services import spotify_catalog
from services import av_storage, crypto_keyring, media_settings, media_store, private_session, storage
from .node_runtime import NodeTestCase
from .sandbox import SandboxTestCase


class Test19_Audiovisual(SandboxTestCase, NodeTestCase):
    def test_local_media_uploads_join_the_existing_libraries(self):
        def upload(metadata, content, token='test-session', cover=b''):
            if cover:
                metadata = {**metadata, 'coverSize': len(cover)}
            body = json.dumps(metadata, ensure_ascii=False).encode() + b'\n' + cover + content
            handler = object.__new__(Handler)
            handler.server = SimpleNamespace(session_token='test-session', allowed_origins={'http://localhost'})
            handler.path = local_av.UPLOAD_PATH
            handler.headers = Message()
            for key, value in {'Origin': 'http://localhost', 'X-MAERS-Token': token,
                               'Content-Type': 'application/octet-stream', 'Content-Length': str(len(body))}.items():
                handler.headers[key] = value
            handler.rfile = BytesIO(body)
            handler._send_json = mock.Mock()
            handler.do_POST()
            return handler._send_json.call_args.args

        audio = {'kind': 'audio', 'id': 'a' * 32, 'extension': 'wav', 'title': '我的歌', 'artist': '歌手', 'album': '专辑'}
        video = {'kind': 'video', 'id': 'b' * 32, 'extension': 'mp4', 'title': '我的视频', 'description': '视频简介\n第二行'}
        radio_category = 'c' * 32
        radio = {'kind': 'radio', 'id': 'd' * 32, 'extension': 'wav', 'title': '我的单集', 'author': '作者', 'channel': '我的频道',
                 'categoryId': radio_category}
        audio_path = f"audios/{audio['id']}.wav"
        video_path = f"videos/{video['id']}.mp4"
        radio_path = f"audios/{radio['id']}.wav"
        audio_id = 'local:' + audio['id']
        radio_id = 'podcast:local:' + radio['id']
        with Image.new('RGB', (1200, 600), 'navy') as image:
            buffer = BytesIO()
            image.save(buffer, 'PNG')
            cover = buffer.getvalue()
        content = b'example-media'
        self.assertEqual(upload(audio, content, token='')[0], 403)
        self.assertFalse((Path(self.temp_root) / audio_path).exists())
        self.assertEqual(upload({**radio, 'channel': '频' * 301}, content)[0], 400)
        self.assertFalse((Path(self.temp_root) / radio_path).exists())
        self.assertEqual(resource_categories.save_category('radio', {
            'id': radio_category, 'previous': None, 'data': {'title': '自建节目测试', 'items': []},
        })[0], 200)
        with mock.patch.object(local_av, 'CHUNK_SIZE', 4):
            self.assertEqual(upload(audio, content, cover=cover), (200, {'id': audio_id}))
            self.assertEqual(upload(audio, content, cover=cover), (200, {'id': audio_id}))
            self.assertEqual(upload(video, content, cover=cover), (200, {'id': video_path}))
            self.assertEqual(upload(radio, content, cover=cover), (200, {'id': radio_id}))
            self.assertEqual(upload(radio, content, cover=cover), (200, {'id': radio_id}))
        root = Path(self.temp_root)
        cleaner = janitor.MaersJanitor()
        cleaner.collect_from_audiovisual()
        covers = set()
        for key, folder in ((audio_path, 'musiccovers'), (video_path, 'videocovers'), (radio_path, 'radiocovers')):
            media = root / key
            self.assertEqual(media.read_bytes(), content)
            self.assertFalse(media.with_suffix('.webp').exists())
            for size, format, dimensions in (('images', 'WEBP', (960, 480)), ('previews', 'AVIF', (960, 480)),
                                             ('thumbnails', 'WEBP', (600, 300))):
                cover_key = f'photos/{size}/{folder}/{media.stem}.{format.lower()}'
                covers.add(cover_key)
                with Image.open(root / cover_key) as image:
                    self.assertEqual((image.format, image.size), (format, dimensions))
                self.assertIn(cover_key, cleaner.used_files)

        track, = self.call_get('/api/catalog/musicdl/tracks')[1]['tracks']
        self.assertEqual((track['id'], track['artist'], track['album'], track['media']), (audio_id, '歌手', '专辑', audio_path))
        self.assertEqual(track['cover'], 'library/' + audio_path.replace('.wav', '.webp'))
        self.assertEqual(self.call_get('/api/library/musicdl/playback', {'id': [audio_id]}), (200, {'url': 'library/' + audio_path}))
        row, = self.call_get('/api/catalog/bilibili/videos')[1]['videos']
        self.assertEqual((row['media'], row['title'], row['customMarkdown'], row['tags']), (video_path, '我的视频', video['description'], []))
        self.assertEqual(row['cover'], 'library/' + video_path.replace('.mp4', '.webp'))
        self.assertNotIn('description', row)
        show, = self.call_get('/api/catalog/radio/shows')[1]['shows']
        self.assertEqual((show['id'], show['source'], show['title'], show['author']),
                         (radio_id, 'local', radio['channel'], radio['author']))
        self.assertEqual(show['cover'], 'library/' + radio_path.replace('.wav', '.webp'))
        episode, = show['episodes']
        self.assertEqual(episode['title'], radio['title'])
        self.assertEqual(self.call_get('/api/library/radio/playback', {'id': [radio_id], 'episode': [episode['id']]}),
                         (200, {'url': 'library/' + radio_path}))
        edit_path = '/api/catalog/radio/shows/update'
        rename = {'id': radio_id, 'title': '  新频道  ', 'previousTitle': radio['channel']}
        self.assertEqual(self.call_post(edit_path, body=rename)[0], 200)
        self.assertEqual(self.call_post(edit_path, body=rename)[0], 200)
        self.assertEqual(self.call_post(edit_path, body={**rename, 'title': '旧修改'})[0], 409)
        self.assertEqual(self.call_get('/api/catalog/radio/shows')[1]['shows'], [{**show, 'title': '新频道'}])
        self.assertEqual(self.call_post('/api/catalog/radio/shows/refresh', body={'id': radio_id})[0], 404)
        categories = self.call_get('/api/catalog/resource-categories', {'scope': ['radio']})[1]['categories']
        self.assertEqual(categories[0]['items'], [radio_id])
        for scope, identity in (('music', audio_id), ('video', video_path)):
            category_id = 'c' * 32
            self.assertEqual(resource_categories.save_category(scope, {
                'id': category_id, 'previous': None, 'data': {'title': '自建测试', 'items': []},
            })[0], 200)
            self.assertEqual(resource_categories.add_item(scope, category_id, identity)['category']['items'], [identity])

        bucket = self.mock_s3.buckets['pub-bucket']
        self.assertFalse(bucket)
        read_categories = resource_categories.read_categories

        def with_locked_radio(scope):
            result = read_categories(scope)
            if scope == 'radio':
                result['categories'][0]['group'] = 'g_' + 'e' * 32
            return result

        with mock.patch.object(resource_categories, 'read_categories', side_effect=with_locked_radio):
            status, result = self.call_post('/api/relay/publish-storage')
            self.assertEqual(status, 200, result)
        self.assertEqual(set(bucket), {key for key in covers if '/radiocovers/' not in key})
        status, result = self.call_post('/api/relay/publish-storage')
        self.assertEqual(status, 200, result)
        self.assertEqual(set(bucket), covers)
        with mock.patch.object(self.mock_s3, 'put_object', wraps=self.mock_s3.put_object) as put:
            self.assertEqual(self.call_post('/api/relay/publish-storage')[0], 200)
            put.assert_not_called()

        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const { readFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const library = librarySource(root);
            const assets = new Map();
            library.generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            const dir = join(root, 'published');
            library.writeBundle({ dir });
            for (const [index, folder, coverFolder, identity] of [
              ['musicdl-tracks', 'audios', 'musiccovers', 'a'], ['music', 'videos', 'videocovers', 'b'],
            ]) {
              const cover = 'library/' + folder + '/' + identity.repeat(32) + '.webp';
              assert.equal(assets.get('library/' + index + '.json').tracks[0].cover, cover);
              const original = join(root, 'photos', 'images', coverFolder, identity.repeat(32) + '.webp');
              assert.deepEqual(readFileSync(join(dir, cover)), readFileSync(original));
            }
            const [program] = assets.get('library/radio.json').shows;
            const radioFile = 'audios/' + 'd'.repeat(32) + '.wav';
            assert.equal(program.title, '新频道');
            assert.equal(program.episodes[0].title, '我的单集');
            assert.equal(program.episodes[0].audioUrl, 'library/' + radioFile);
            assert.equal(program.cover, 'library/' + radioFile.replace('.wav', '.webp'));
            assert.deepEqual(readFileSync(join(dir, program.cover)),
              readFileSync(join(root, 'photos', 'images', 'radiocovers', 'd'.repeat(32) + '.webp')));
            assert.deepEqual(readFileSync(join(dir, program.episodes[0].audioUrl)), readFileSync(join(root, radioFile)));
            """, node_args=('--experimental-strip-types',))

    def test_manual_storage_moves_self_hosted_av_and_streams_encrypted_ranges(self):
        def upload(fields, content):
            body = json.dumps(fields).encode() + b'\n' + content
            local_av.receive(BytesIO(body), len(body))

        worker = 'https://sync.example'
        private_base = 'https://protected.example'
        audio, video, radio = ('a' * 32, 'b' * 32, 'c' * 32)
        audio_path, video_path, radio_path = f'audios/{audio}.wav', f'videos/{video}.mp4', f'audios/{radio}.wav'
        audio_id, radio_id, category = 'local:' + audio, 'podcast:local:' + radio, 'd' * 32
        source = (b'example-audio-range' * 123400)
        upload({'kind': 'audio', 'id': audio, 'title': 'Audio', 'extension': 'wav', 'artist': '', 'album': ''}, source)
        upload({'kind': 'video', 'id': video, 'title': 'Video', 'extension': 'mp4', 'description': ''}, b'video-source')
        resource_categories.save_category('radio', {'id': category, 'previous': None, 'data': {'title': 'Radio', 'items': []}})
        upload({'kind': 'radio', 'id': radio, 'title': 'Radio', 'extension': 'wav', 'author': '',
                'categoryId': category}, b'radio-source')
        group = 'g_' + 'e' * 32
        master = base64.b64encode(b'm' * 32).decode()
        member = base64.b64encode(b'g' * 32).decode()
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': private_session.key_identity(master), 'pw': slot, 'rc': slot,
                'groups': {group: {'v': 1, 'name': '测试组', 'dek_id': private_session.key_identity(member),
                                   'pw': slot, 'master_wrap': 'enc:YQ==.Yg=='}}}
        self.assertEqual(crypto_keyring.save(ring)[0], 200)

        store = media_store.MediaStore(self.mock_s3, 'pub-bucket', 'priv-bucket')
        store.bucket_groups = {'sound': {'bucket': {'provider': 'r2',
                               'endpoint_url': f'https://{"a" * 32}.r2.cloudflarestorage.com', 'bucket_name': 'audio-bucket'}}}
        store.write_buckets.update(public_audio='sound', private_audio='sound')
        index_path = Path(self.data_path(av_storage.INDEX))
        audio_base, video_base = 'https://audio.example/files', 'https://video.example'
        audio_direct = 'https://s3.us-west-004.backblazeb2.com/audio-bucket'
        publish_config = self.root_path('_studio/tools/publish_config.json')
        sync = '/api/relay/publish-storage'
        with (mock.patch.object(media_store, 'get_store', return_value=store),
              mock.patch.object(media_store, '_s3_client', return_value=self.mock_s3),
              mock.patch.object(media_settings, 'b2_public_base', side_effect=lambda _store, bucket: audio_direct if bucket == 'sound' else ''),
              mock.patch.object(media_settings, 'readable_public_url', return_value=True),
              mock.patch.object(av_storage, '_check_playback') as verify_playback):
            self.assertFalse(index_path.exists())
            status, result = self.call_post(sync, body={'worker': worker})
            self.assertEqual(status, 200, result)
            self.assertEqual(result['media']['completed'], {'audio': 2, 'video': 1}, result)
            automatic = self.load_json(index_path)
            self.assertEqual(automatic[audio_path]['url'], f"{audio_direct}/{automatic[audio_path]['key']}")
            self.assertEqual(automatic[video_path]['url'], f"{worker}/{automatic[video_path]['key']}")
            storage.write_json(publish_config,
                               {'MEDIA_AUDIO_PUBLIC_BASE': audio_base + '/', 'MEDIA_VIDEO_PUBLIC_BASE': video_base})
            status, result = self.call_post(sync, body={'worker': worker})
            self.assertEqual(status, 200, result)
            self.assertEqual(result['media']['completed'], {'audio': 0, 'video': 0}, result)
            original = self.load_json(index_path)
            for name, base in ((audio_path, audio_base), (radio_path, audio_base), (video_path, video_base)):
                record = original[name]
                self.assertEqual(record['url'], f"{base}/{record['key']}")
                verify_playback.assert_any_call(record['url'], record['storedSize'], custom=True)
            sound = self.mock_s3.buckets['audio-bucket']
            self.assertEqual(sound[original[audio_path]['key']]['data'], source)
            self.assertEqual(sound[original[radio_path]['key']]['data'], b'radio-source')
            self.assertIn(original[video_path]['key'], self.mock_s3.buckets['pub-bucket'])

            with private_session.context():
                private_session.start({'keys': {'default': master, group: member}})
                for scope, identity in (('music', audio_id), ('video', video_path)):
                    status, result = resource_categories.save_category(scope, {'id': category, 'previous': None,
                        'data': {'title': 'Protected', 'items': [identity], 'group': group}})
                    self.assertEqual(status, 200, result)
            private_session.close({})
            storage.write_json(publish_config, {**self.load_json(publish_config), 'MEDIA_PRIVATE_BASE': private_base})
            old_public = original[audio_path]['key']
            self.assertIn(old_public, sound)

            delete = self.mock_s3.delete_object
            def fail_once(Bucket, Key):
                if Key == old_public:
                    raise OSError('fixture cleanup failure')
                return delete(Bucket, Key)
            with mock.patch.object(self.mock_s3, 'delete_object', side_effect=fail_once):
                result = self.call_post(sync, body={'worker': worker})[1]
                self.assertEqual(result['media']['pending'], {'audio': 1, 'video': 0}, result)
            saved = self.load_json(index_path)
            self.assertIn(old_public, sound)
            self.assertTrue(saved[audio_path]['cleanup'])
            with mock.patch.object(self.mock_s3, 'upload_file', wraps=self.mock_s3.upload_file) as upload_file:
                result = self.call_post(sync, body={'worker': worker})[1]
                self.assertEqual(result['media']['completed'], {'audio': 1, 'video': 0}, result)
                upload_file.assert_not_called()
            self.assertNotIn(old_public, sound)
            self.assertNotIn(original[video_path]['key'], self.mock_s3.buckets['pub-bucket'])

            missing = self.load_json(index_path)[audio_path]
            store._delete_remote('private', missing['key'], bucket_id='sound')
            status, result = self.call_post(sync, body={'worker': worker})
            self.assertEqual(status, 200, result)
            self.assertEqual(result['media']['completed'], {'audio': 1, 'video': 0}, result)
            repaired = self.load_json(index_path)[audio_path]
            self.assertEqual(repaired['key'], missing['key'])
            self.assertNotEqual(repaired['wrapped'], missing['wrapped'])
            self.assertIn('private/' + repaired['key'], sound)

        saved = self.load_json(index_path)
        for path in (audio_path, video_path):
            self.assertEqual(saved[path]['url'], f"{private_base}/{saved[path]['key']}")
            verify_playback.assert_any_call(saved[path]['url'], saved[path]['storedSize'])
        self.assertEqual(saved[radio_path]['url'], original[radio_path]['url'])
        entry = saved[audio_path]
        encrypted = sound['private/' + entry['key']]['data']
        self.assertEqual(len(encrypted), len(source) + 2 * 28)
        self.assertNotIn(source[:100], encrypted)
        self.assertIn(saved[video_path]['key'], self.mock_s3.buckets['priv-bucket'])
        blob = self.root_path('packed.bin')
        Path(blob).write_bytes(encrypted)
        fixture = dict(root=self.temp_root, blob=blob, audio=audio_path, radio=radio_path, video=video_path,
                       entry=entry, member=member, category=category, radioUrl=saved[radio_path]['url'],
                       radioKey=saved[radio_path]['key'], automaticRadioUrl=saved[radio_path]['automaticUrl'])
        self.run_node_esm('const fixture = ' + json.dumps(fixture) + ';\n' + r"""
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const { decryptRecord, importDataKey } = await import('./_studio/tools/crypto-records.mjs');
            const { readFileSync, writeFileSync, existsSync } = await import('node:fs');
            const { join } = await import('node:path');
            const library = librarySource(fixture.root);
            const assets = new Map();
            library.generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            assert.deepEqual(assets.get('library/musicdl-tracks.json').tracks, []);
            assert.deepEqual(assets.get('library/music.json').tracks, []);
            assert.equal(assets.get('library/radio.json').shows[0].episodes[0].playbackUrl, fixture.radioUrl);
            const dir = join(fixture.root, 'published');
            library.writeBundle({ dir });
            for (const local of [fixture.audio, fixture.radio, fixture.video]) assert.equal(existsSync(join(dir, 'library', local)), false);
            const group = await importDataKey(Buffer.from(fixture.member, 'base64'));
             const openCategory = async (scope) => {
               const envelope = assets.get('category-protected/' + scope + '/' + fixture.category + '.json');
               const { pkcs8 } = await decryptRecord(envelope.privateKey, group);
               const rsa = await crypto.subtle.importKey('pkcs8', Buffer.from(pkcs8, 'base64'), {name:'RSA-OAEP', hash:'SHA-256'}, false, ['decrypt']);
               const categoryKey = await crypto.subtle.decrypt('RSA-OAEP', rsa, Buffer.from(envelope.contentKey, 'base64'));
               return { data: await decryptRecord(envelope.ciphertext, await importDataKey(categoryKey)), rsa };
             };
             const { data, rsa } = await openCategory('music');
            const { wrappedKey, ...asset } = data.cloudAssets['library/' + fixture.audio];
            assert.equal(asset.url, fixture.entry.url);
            assert.equal(Object.keys(data.assets).length, 0);
            const grant = Buffer.from(await crypto.subtle.decrypt('RSA-OAEP', rsa, Buffer.from(wrappedKey, 'base64')));
            asset.key = grant.subarray(0, 32).toString('base64');
            asset.token = grant.subarray(32).toString('hex');
            const { createHash } = await import('node:crypto');
            const tokenHash = createHash('sha256').update(asset.token).digest('hex');

            const packed = readFileSync(fixture.blob);
            const raw = readFileSync(join(fixture.root, fixture.audio));
            const chunkSize = 2 * 1024 * 1024;
            const worker = (await import('./_studio/worker/cloudflare-worker-sync.js')).default;
            const target = bucket_name => ({ provider:'r2', endpoint_url:'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com',
                bucket_name, access_key_id:'sample', secret_access_key:'sample' });
            const env = { MEDIA_S3:JSON.stringify({...target('priv-bucket'), id:'private-bucket', paths:{public:'public/',private:''},
                            routes:{default:{public:'public-bucket',private:'private-bucket'}}}),
                          MEDIA_BUCKET_GROUPS:JSON.stringify({'public-bucket':{bucket:target('pub-bucket')},sound:{bucket:target('audio-bucket')}}) };
            let reads = 0;
            globalThis.fetch = async (input, init) => {
              const url = new URL(input);
               if (url.origin === new URL(asset.url).origin) return worker.fetch(new Request(url, init), env);
              if (url.pathname.startsWith('/priv-bucket/_maers/av-buckets/')) {
                const route = fixture.entry;
                return Response.json({key:route.key, bucketId:route.bucketId, target:route.target, tokenHash});
              }
              assert.equal(url.pathname, '/audio-bucket/private/' + fixture.entry.key);
              if (init.method === 'HEAD') return new Response(null, {headers:{'Content-Length':packed.length}});
              const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers.get('Range'));
              const start = +match[1], end = +match[2];
              reads++;
              return new Response(packed.subarray(start, end + 1), {status:206,
                headers:{'Content-Range':`bytes ${start}-${end}/${packed.length}`}});
            };
            assert.equal((await fetch(asset.url)).status, 403);
            const head = await fetch(asset.url, {method:'HEAD'});
            assert.equal(head.headers.get('X-MAERS-Object-Length'), String(packed.length));
            const handlers = {};
            globalThis.self = { registration:{scope:'https://site.example/'}, location:{origin:'https://site.example'},
              clients:{get: async () => ({postMessage: (message, [port]) => port.postMessage({asset, chunkSize})})},
              addEventListener: (name, handler) => { handlers[name] = handler; } };
            await import('./frontend/public/category-media-sw.js');
            let playback;
            const start = chunkSize - 7, end = chunkSize + 19;
            const request = new Request('https://site.example/category-media/' + asset.path.split('/').at(-1),
              {headers:{Range:`bytes=${start}-${end}`}});
            handlers.fetch({request, clientId:'viewer', respondWith: (value) => { playback = value; }});
            const response = await playback;
            assert.equal(response.status, 206);
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), raw.subarray(start, end + 1));
            assert.equal(reads, 1);
            const audioBase = 'https://new-audio.example';
             const privateBase = 'https://new-protected.example';
            writeFileSync(join(fixture.root, '_studio/tools/publish_config.json'),
               JSON.stringify({MEDIA_AUDIO_PUBLIC_BASE:audioBase, MEDIA_VIDEO_PUBLIC_BASE:'https://video.example', MEDIA_PRIVATE_BASE:privateBase}));
            library.generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            assert.equal(assets.get('library/radio.json').shows[0].episodes[0].playbackUrl, audioBase + '/' + fixture.radioKey);
             for (const [scope, path] of [['music', fixture.audio], ['video', fixture.video]]) {
               const { data } = await openCategory(scope);
               assert.equal(new URL(data.cloudAssets['library/' + path].url).origin, privateBase);
             }
            writeFileSync(join(fixture.root, '_studio/tools/publish_config.json'), '{}');
            library.generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            assert.equal(assets.get('library/radio.json').shows[0].episodes[0].playbackUrl, fixture.automaticRadioUrl);
            """, node_args=('--experimental-strip-types',))

        locked, = resource_categories.read_categories('music')['categories']
        status, result = resource_categories.save_category('music', {'id': category, 'previous': locked,
                                                                       'data': {'group': None}})
        self.assertEqual(status, 200, result)
        with mock.patch.object(media_store, 'get_store', return_value=store), mock.patch.object(av_storage, '_check_playback'):
            result = self.call_post(sync, body={'worker': worker})[1]
            self.assertEqual(result['media']['completed'], {'audio': 1, 'video': 0}, result)
        reopened = self.load_json(index_path)[audio_path]
        self.assertEqual(sound[reopened['key']]['data'], source)
        self.assertNotIn('private/' + entry['key'], sound)

    def test_local_media_upload_rolls_back_failed_or_incomplete_files(self):
        identity = 'd' * 32
        data = {'kind': 'video', 'id': identity, 'extension': 'mp4', 'title': '视频', 'description': ''}
        body = json.dumps(data).encode() + b'\ncontent'
        directory = Path(self.temp_root) / 'videos'
        with self.assertRaisesRegex(ValueError, '上传文件不完整'):
            local_av.receive(BytesIO(body), len(body) + 1)
        self.assertEqual(list(directory.iterdir()), [])
        with mock.patch.object(music, 'save_local_video', side_effect=OSError('write failed')):
            with self.assertRaisesRegex(OSError, 'write failed'):
                local_av.receive(BytesIO(body), len(body))
        invalid_cover = b'not an image'
        with_cover = json.dumps({**data, 'coverSize': len(invalid_cover)}).encode() + b'\n' + invalid_cover + b'content'
        with self.assertRaisesRegex(ValueError, '无法保存封面'):
            local_av.receive(BytesIO(with_cover), len(with_cover))
        self.assertEqual(list(directory.iterdir()), [])
        self.assertEqual(music.bili_videos()['videos'], [])

        radio = {'kind': 'radio', 'id': identity, 'extension': 'wav', 'title': '节目', 'author': '', 'categoryId': 'a' * 32}
        body = json.dumps(radio).encode() + b'\ncontent'
        with self.assertRaisesRegex(ValueError, '类别已删除'):
            local_av.receive(BytesIO(body), len(body))
        self.assertEqual(list((Path(self.temp_root) / 'audios').iterdir()), [])
        self.assertEqual(self.call_get('/api/catalog/radio/shows')[1]['shows'], [])

    def test_musicdl_track_tags_and_group_edits_preserve_collection_and_scope(self):
        tracks_path = '/api/catalog/musicdl/tracks'
        tags_path = '/api/catalog/musicdl/track-tags'
        catalog_path = '/api/cms/tag_catalog'
        track = {'id': 'netease:123', 'title': '单曲', 'artist': '歌手', 'album': '', 'cover': ''}
        markdown = '# 单曲笔记\n\n**试听感受**'
        self.assertEqual(self.call_post(tracks_path, body={'item': track}), (200, {'tracks': [track]}))
        edit = {'id': track['id'], 'tags': ['摇滚', '轻音乐', '待删'], 'previousTags': [],
                'customMarkdown': markdown, 'previousMarkdown': ''}
        status, updated = self.call_post(tags_path, body=edit)
        self.assertEqual(status, 200)
        self.assertEqual(updated['tracks'], [{**track, 'tags': edit['tags'], 'customMarkdown': markdown}])
        self.assertEqual(self.call_post(tags_path, body=edit), (200, updated))
        self.assertEqual(self.call_post(tags_path, body={**edit, 'previousTags': edit['tags'], 'customMarkdown': '过期正文'})[0], 409)
        self.assertEqual(self.call_post(tags_path, body={**edit, 'tags': ['过期修改']})[0], 409)
        self.assertEqual(self.call_post(tags_path, body={**edit, 'tags': ['轻音乐', '轻音乐']})[0], 400)
        self.assertEqual(self.call_post(tracks_path, body={'item': track}), (200, updated))

        group = {'name': '风格', 'tags': ['轻音乐']}
        changes = [{'oldName': '摇滚', 'newName': '轻音乐'}, {'oldName': '待删', 'newName': None}]
        scope = {'module': ['musicdl']}
        body = {'categories': [group], 'changes': changes}
        self.assertEqual(self.call_post(catalog_path, scope, body)[0], 200)
        self.assertEqual(self.call_get(catalog_path, scope)[1]['categories'], [group])
        self.assertEqual(self.call_get(catalog_path, {'module': ['bilibili']})[1]['categories'], [])
        self.assertEqual(self.call_get(tracks_path)[1]['tracks'], [{**track, 'tags': ['轻音乐'], 'customMarkdown': markdown}])
        clear = {'id': track['id'], 'tags': ['轻音乐'], 'previousTags': ['轻音乐'],
                 'customMarkdown': '', 'previousMarkdown': markdown}
        self.assertEqual(self.call_post(tags_path, body=clear)[1]['tracks'][0]['customMarkdown'], '')

    def test_musicdl_auto_tags_apply_only_to_new_collections_when_enabled(self):
        route = '/api/catalog/musicdl/tracks'
        item = {'id': 'netease:123', 'title': '晴天', 'artist': '周杰伦', 'album': '叶惠美',
                'cover': '', 'duration': 270, 'tags': ['收藏']}
        with mock.patch.object(musicdl_catalog, '_run_musicdl', return_value=['华语流行', '舒缓', '收藏']) as worker:
            self.assertEqual(self.call_post('/api/catalog/musicdl/auto-tags', body={'item': item}),
                             (200, {'tags': ['华语流行', '舒缓', '收藏']}))
            self.assertEqual(self.call_get(route), (200, {'tracks': []}))
            worker.reset_mock()
            result = self.call_post(route, body={'item': item})
            self.assertEqual(result, (200, {'tracks': [{**item, 'tags': ['收藏', '华语流行', '舒缓']}]}))
            payload, action = worker.call_args.args
            self.assertEqual(action, 'music-tags')
            self.assertEqual(json.loads(payload), {key: item[key] for key in ('id', 'title', 'artist', 'album', 'duration')})
            self.assertEqual(self.call_post('/api/catalog/musicdl/track-tags', body={
                'id': item['id'], 'tags': [], 'previousTags': ['收藏', '华语流行', '舒缓'],
            })[0], 200)
            self.assertEqual(self.call_post(route, body={'item': item}), (200, {'tracks': [{**item, 'tags': []}]}))
            worker.assert_called_once()
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': False})[0], 200)
            self.assertEqual(self.call_post(route, body={'item': {**item, 'id': 'qq:sample'}})[0], 200)
            worker.assert_called_once()
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': True})[0], 200)
            worker.side_effect = catalog_http.CatalogError(504, '查询超时')
            failure = {**item, 'id': 'apple:123'}
            self.assertEqual(self.call_post(route, body={'item': failure})[1]['tracks'][0], failure)

    def test_musicdl_auto_tags_use_matching_recording_and_clear_audio_features(self):
        from tools import search_musicdl

        track = {'title': 'Test Song', 'artist': 'Artist', 'album': 'Original', 'duration': 200}
        original = {'name': 'Test Song', 'artistName': 'Artist', 'albumName': 'Original',
                    'durationInMillis': 200000, 'isrc': 'USAAA1201234', 'genreNames': ['Mandopop', 'Music', 'Pop']}
        unrelated = [dict(original, artistName='Cover Artist'), dict(original, name='Test Song (Live)'),
                     dict(original, durationInMillis=220000)]
        rows = [{'attributes': fields} for fields in unrelated + [original]]
        self.assertEqual(search_musicdl.match_apple_song(track, rows), original)
        self.assertIsNone(search_musicdl.match_apple_song(track, rows[:-1]))
        self.assertIsNone(search_musicdl.match_apple_song(track, rows + [{'attributes': dict(original, isrc='USBBB1201234')}]))
        self.assertEqual(search_musicdl.apple_genre_tags(original), ['华语流行', '流行'])
        self.assertEqual(search_musicdl.apple_genre_tags({'genreNames': ['国语流行', '音乐', '国际流行']}), ['华语流行', '流行'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.9, 'energy': 0.85, 'tempo': 125, 'loudness': -7}),
                         ['活力', '热烈', '强烈'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.2, 'energy': 0.2, 'tempo': 80, 'loudness': -15}),
                         ['悲伤', '舒缓', '柔和'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.2, 'energy': 0.5}), ['忧伤'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.2, 'energy': 0.65, 'tempo': 120, 'loudness': -8}),
                         ['活力', '紧张', '强烈'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.5, 'energy': 0.2}), ['平静'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.8, 'energy': 0.2}), ['轻松'])
        self.assertEqual(search_musicdl.mood_tags({'valence': 0.45, 'energy': 0.55}), [])
        self.assertEqual(search_musicdl.mood_tags({'danceability': 0.99}), [])
        self.assertEqual(search_musicdl.mood_tags({'valence': None, 'energy': 3}), [])
        with mock.patch('requests.get') as get:
            get.return_value.__enter__.return_value.json.return_value = {'content': [
                {'isrc': original['isrc'], 'valence': 0.9, 'energy': 0.4},
                {'isrc': original['isrc'], 'valence': 0.9, 'energy': 0.5},
                {'isrc': 'USBBB1201234', 'valence': 0.1, 'energy': 0.1},
            ]}
            self.assertEqual(search_musicdl.recco_tags(original['isrc']), ['欢快'])
            self.assertEqual(get.call_args.kwargs['params'], {'ids': original['isrc']})

    def test_musicdl_lookup_and_collection_keep_source_identity(self):
        route = '/api/catalog/musicdl'
        apple_audio = {'apple:1586662253': 'https://aod.itunes.apple.com/itunes-assets/HLSMusic126/example/master.m3u8'}
        spotify_id = '3n3Ppam7vgaVa1iaRUc9Lp'
        raw = {'netease': [{'id': 123, 'name': '第一首 &amp; 歌', 'ar': [{'name': '歌手'}],
                            'dt': 195200, 'al': {'name': '专辑', 'picUrl': 'http://p1.music.126.net/example=/123.jpg'}},
                           {'id': 123, 'name': '同一首'}],
               'qq': [{'mid': 'sample', 'title': '第二首', 'singer': [{'name': '另一位'}],
                       'album': {'title': '第二张专辑', 'mid': 'album1'}, 'download_url': 'https://example.com/track.mp3'}],
               'apple': [{'id': '1586662253', 'type': 'songs', 'attributes': {
                   'name': 'Apple 曲目', 'artistName': '歌手', 'albumName': '专辑',
                   'editorialNotes': {'standard': '<b>编辑推荐</b><br/>A &amp; B'},
                   'artwork': {'url': 'https://is1-ssl.mzstatic.com/image/thumb/Music126/example/{w}x{h}bb.jpg'},
                   'previews': [{'url': 'https://audio-ssl.itunes.apple.com/AudioPreview/example.m4a'}]}}],
               'spotify': [{'item': {'data': {'name': 'Spotify 曲目', 'uri': 'spotify:track:' + spotify_id,
                                              'artists': {'items': [{'profile': {'name': '另一位'}}]}}}}],
               'fullAudioUrls': apple_audio}
        spotify_items = [{'id': spotify_id, 'name': '官方 Spotify 曲目', 'artists': [{'name': '另一位'}]}]
        with (mock.patch.dict(os.environ, {'NETEASE_COOKIE': ''}),
              mock.patch.object(Path, 'is_file', return_value=True),
              mock.patch.object(spotify_catalog, 'search', return_value=(spotify_items, False)) as spotify_search,
              mock.patch.object(musicdl_catalog.subprocess, 'run', return_value=mock.Mock(stdout=json.dumps(raw))) as run):
            self.assertEqual(self.call_get(route + '/search', {'query': ['重复', '参数']})[0], 400)
            status, result = self.call_get(route + '/search', {'query': [' 搜索歌手 ']})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(run.call_args.kwargs['input']), {'query': '搜索歌手', 'cookie': ''})
            spotify_search.assert_not_called()
            status, official = self.call_get('/api/catalog/spotify/search', {'query': [' 搜索歌手 ']})
            self.assertEqual(status, 200)
            spotify_search.assert_called_once_with('搜索歌手', 1)
            run.assert_called_once()
            status, spotify_page = self.call_get(route + '/search', {'query': ['搜索歌手'], 'source': ['spotify'], 'page': ['2']})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(run.call_args.kwargs['input']),
                             {'query': '搜索歌手', 'cookie': '', 'source': 'spotify', 'page': 2})
        self.assertEqual(result['unavailable'], [])
        self.assertEqual(result['fullAudioUrls'], apple_audio)
        first, second, apple, spotify = result['results']
        self.assertEqual(first, {'id': 'netease:123', 'title': '第一首 & 歌', 'artist': '歌手',
                                 'album': '专辑', 'cover': 'https://p1.music.126.net/example=/123.jpg', 'duration': 195})
        self.assertEqual(second, {'id': 'qq:sample', 'title': '第二首', 'artist': '另一位', 'album': '第二张专辑',
                                  'cover': 'https://y.gtimg.cn/music/photo_new/T002R800x800M000album1.jpg'})
        self.assertEqual(apple, {'id': 'apple:1586662253', 'title': 'Apple 曲目', 'artist': '歌手', 'album': '专辑',
                                 'cover': 'https://is1-ssl.mzstatic.com/image/thumb/Music126/example/600x600bb.jpg',
                                 'description': '编辑推荐\nA & B'})
        self.assertEqual(spotify, {'id': 'spotify:' + spotify_id, 'title': 'Spotify 曲目',
                                   'artist': '另一位', 'album': '', 'cover': ''})
        self.assertEqual(spotify_page['results'], [spotify])
        official_track = {**spotify, 'title': '官方 Spotify 曲目'}
        self.assertEqual(official['results'], [official_track])
        self.assertEqual(self.call_get(route + '/tracks'), (200, {'tracks': []}))
        self.assertEqual(self.call_post(route + '/tracks', body={'item': {**first, 'cover': second['cover']}})[0], 400)
        for _ in range(2):
            self.assertEqual(self.call_post(route + '/tracks', body={'item': first}), (200, {'tracks': [first]}))
        self.assertEqual(self.call_get(route + '/tracks'), (200, {'tracks': [first]}))
        self.assertEqual(self.call_post(route + '/tracks', body={'id': first['id'], 'remove': True}), (200, {'tracks': []}))
        for item in (spotify, official_track):
            self.assertEqual(self.call_post(route + '/tracks', body={'item': item}), (200, {'tracks': [item]}))

    def test_musicdl_search_loads_the_next_page_for_one_source(self):
        route = '/api/catalog/musicdl/search'
        query = {'query': ['歌曲']}
        first_page = {'qq': [{'mid': f'track{index}', 'title': f'歌曲 {index}', 'interval': 125}
                             for index in range(13)], 'netease': [], 'apple': [], 'spotify': [],
                      'hasMore': {'qq': True}}
        with (mock.patch.object(musicdl_catalog.netease_settings, 'token', return_value='') as token,
              mock.patch.object(musicdl_catalog, '_run_musicdl', return_value=first_page) as worker):
            status, first = self.call_get(route, query)
            self.assertEqual(status, 200)
            self.assertEqual(len(first['results']), 12)
            self.assertEqual(first['results'][0]['duration'], 125)
            self.assertEqual(first['nextPages'], {'qq': 2})
            self.assertEqual(first['unavailable'], [])
            token.assert_called_once()

            worker.return_value = {'qq': [{'mid': 'track12', 'title': '下一首'}],
                                   'netease': [{'id': 123, 'name': '其他来源'}]}
            next_query = {**query, 'source': ['qq'], 'page': ['2']}
            status, second = self.call_get(route, next_query)
            self.assertEqual(status, 200)
            self.assertEqual([item['id'] for item in second['results']], ['qq:track12'])
            self.assertEqual(second['unavailable'], [])
            self.assertNotIn('nextPages', second)
            self.assertEqual(json.loads(worker.call_args.args[0]),
                             {'query': '歌曲', 'cookie': '', 'source': 'qq', 'page': 2})
            token.assert_called_once()

            worker.return_value = {'netease': []}
            self.assertEqual(self.call_get(route, next_query)[0], 502)
            worker.reset_mock()
            self.assertEqual(self.call_get(route, {**query, 'page': ['2']})[0], 400)
            self.assertEqual(self.call_get(route, {**next_query, 'page': ['0']})[0], 400)
            self.assertEqual(self.call_get(route, {**next_query, 'source': ['unknown']})[0], 400)
            worker.assert_not_called()

    def test_netease_cookie_save_probe_and_music_lookup(self):
        route = '/api/catalog/netease'
        cookie = 'MUSIC_U=test-account-session; __csrf=test-csrf'
        body = {'token': f'Cookie: {cookie}; unrelated=ignored'}
        saved = {'configured': True, 'source': 'local', 'localConfigured': True}
        empty = {'configured': False, 'source': None, 'localConfigured': False}
        with (mock.patch.dict(os.environ, {'NETEASE_COOKIE': ''}),
              mock.patch.object(spotify_catalog.settings, 'token', return_value=''),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]),
              mock.patch.object(musicdl_catalog, '_run_musicdl', return_value=True) as worker):
            self.assertEqual(self.call_get(route + '/status'), (200, empty))
            self.assertEqual(self.call_post(route + '/test')[0], 400)
            self.assertEqual(self.call_post(route + '/test', body=body)[0], 200)
            worker.assert_called_once_with(cookie, 'netease-test')
            self.assertEqual(self.call_post(route + '/config', body=body), (200, saved))
            self.assertEqual(self.call_get(route + '/status'), (200, saved))
            self.assertEqual(self.call_post(route + '/config', body={'token': cookie + '\r\nX-Test: value'})[0], 400)
            self.assertEqual(self.call_post(route + '/config', body={'token': '__csrf=test-csrf'})[0], 400)

            worker.return_value = False
            self.assertEqual(self.call_post(route + '/test')[0], 401)
            self.assertEqual(worker.call_args.args, (cookie, 'netease-test'))
            worker.return_value = None
            self.assertEqual(self.call_post(route + '/test')[0], 502)

            worker.return_value = {'netease': [], 'qq': [], 'apple': [], 'spotify': []}
            search_route = '/api/catalog/musicdl/search'
            query = {'query': ['示例歌曲']}
            self.assertEqual(self.call_get(search_route, query), (200, {'results': [], 'unavailable': []}))
            status, unavailable = self.call_get('/api/catalog/spotify/search', query)
            self.assertEqual(status, 503)
            self.assertIn('配置 Spotify', unavailable['error'])
            payload, action = worker.call_args.args
            self.assertEqual(action, 'search')
            self.assertEqual(json.loads(payload), {'query': '示例歌曲', 'cookie': cookie})

            track = {'id': 'netease:123', 'title': '会员曲目', 'artist': '歌手', 'album': '', 'cover': ''}
            self.assertEqual(self.call_post('/api/catalog/musicdl/tracks', body={'item': track})[0], 200)
            playback = '/api/library/musicdl/playback'
            request = {'id': [track['id']], 'quality': ['lossless']}
            worker.return_value = {'url': 'http://m701.music.126.net/sample.mp3', 'quality': 'high'}
            self.assertEqual(self.call_get(playback, request)[0], 404)
            payload, action = worker.call_args.args
            self.assertEqual(action, 'music-playback')
            self.assertEqual(json.loads(payload), {'source': 'netease', 'id': '123', 'quality': 'lossless', 'cookie': cookie})
            self.assertEqual(self.call_get(playback, {**request, 'quality': ['high']}),
                             (200, {'url': 'https://m701.music.126.net/sample.mp3', 'quality': 'high'}))
            url = 'https://m701.music.126.net/sample.flac'
            worker.return_value = {'url': url, 'quality': 'lossless'}
            self.assertEqual(self.call_get(playback, request), (200, {'url': url, 'quality': 'lossless'}))
            worker.return_value = {}
            self.assertEqual(self.call_get(playback, request)[0], 404)

            self.assertEqual(self.call_post(route + '/config', body={'remove': True}), (200, empty))
            worker.return_value = {'netease': [], 'qq': [], 'apple': [], 'spotify': []}
            self.assertEqual(self.call_get(search_route, query)[0], 200)
            self.assertEqual(json.loads(worker.call_args.args[0])['cookie'], '')

    def test_qq_cookie_settings_and_lossless_playback(self):
        route = '/api/catalog/qq'
        ids = 'qq:exampleMid'
        token = 'Cookie: qqmusic_uin=o00012345; qm_keyst=fake-qq-key; unrelated=ignored'
        cookie = 'qqmusic_uin=o00012345; qm_keyst=fake-qq-key; musicid=12345; musickey=fake-qq-key; tmeLoginType=2'
        track = {'id': ids, 'title': '会员曲目', 'artist': '歌手', 'album': '', 'cover': ''}
        with (mock.patch.dict(os.environ, {'QQMUSIC_COOKIE': ''}),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]),
              mock.patch.object(musicdl_catalog, '_run_musicdl', return_value=True) as worker):
            self.assertEqual(self.call_post(route + '/config', body={'token': 'uin=12345'})[0], 400)
            self.assertEqual(self.call_post(route + '/config', body={'token': token + '\r\nExtra: invalid'})[0], 400)
            self.assertEqual(self.call_post(route + '/config', body={'token': token}),
                             (200, {'configured': True, 'source': 'local', 'localConfigured': True}))
            self.assertEqual(self.call_post(route + '/test', body={})[0], 200)
            worker.assert_called_once_with(cookie, 'qq-test')
            self.assertEqual(self.call_post('/api/catalog/musicdl/tracks', body={'item': track})[0], 200)
            playback = '/api/library/musicdl/playback'
            request = {'id': [ids], 'quality': ['lossless']}
            url = 'https://isure.stream.qqmusic.qq.com/F000exampleMid.flac?vkey=example'
            worker.return_value = {'url': url, 'quality': 'lossless'}
            self.assertEqual(self.call_get(playback, request), (200, {'url': url, 'quality': 'lossless'}))
            payload, action = worker.call_args.args
            self.assertEqual(action, 'music-playback')
            self.assertEqual(json.loads(payload), {'source': 'qq', 'id': 'exampleMid', 'quality': 'lossless', 'cookie': cookie})
            worker.return_value = {'url': 'https://isure.stream.qqmusic.qq.com/M800exampleMid.mp3?vkey=example', 'quality': 'high'}
            self.assertEqual(self.call_get(playback, request)[0], 404)
            worker.reset_mock()
            self.assertEqual(self.call_get(playback, {**request, 'quality': ['lossless', 'unknown']})[0], 400)
            self.assertEqual(self.call_get(playback, {**request, 'id': ['qq:uncollected']})[0], 404)
            worker.assert_not_called()

    def test_musicdl_playback_only_resolves_collected_tracks(self):
        route = '/api/library/musicdl/playback'
        catalog = '/api/catalog/musicdl/tracks'
        track = {'id': 'netease:123', 'title': '公开单曲', 'artist': '歌手', 'album': '', 'cover': ''}
        qq = {**track, 'id': 'qq:sourceid'}
        with mock.patch.object(musicdl_catalog, '_netease_audio', return_value='http://m701.music.126.net/public/sample.mp3') as netease:
            self.assertEqual(self.call_get(route, {'id': ['netease:123']})[0], 404)
            self.assertEqual(self.call_get(route, {'id': ['https://example.com/audio.mp3']})[0], 400)
            netease.assert_not_called()
            self.assertEqual(self.call_post(catalog, body={'item': track})[0], 200)
            self.assertEqual(self.call_get(route, {'id': ['netease:123']}),
                             (200, {'url': 'https://m701.music.126.net/public/sample.mp3'}))
            netease.assert_called_once_with('123')
            netease.return_value = 'https://m701.music.126.net.evil.example/player.mp3'
            self.assertEqual(self.call_get(route, {'id': ['netease:123']})[0], 404)
        self.assertEqual(self.call_post(catalog, body={'item': qq})[0], 200)
        with mock.patch.object(musicdl_catalog, '_run_musicdl', return_value='https://isure.stream.qqmusic.qq.com/sample.mp3?vkey=example') as run:
            self.assertEqual(self.call_get(route, {'id': ['qq:sourceid']}),
                             (200, {'url': 'https://isure.stream.qqmusic.qq.com/sample.mp3?vkey=example'}))
            run.assert_called_once_with('sourceid', 'qq-playback')
            run.return_value = ''
            self.assertEqual(self.call_get(route, {'id': ['qq:sourceid']})[0], 404)

    def test_neodb_music_catalog_is_unavailable(self):
        route = '/api/catalog/neodb'
        scope = {'module': ['music']}
        with mock.patch.object(work_catalog, '_request') as transport:
            self.assertEqual(self.call_get(route + '/albums')[0], 404)
            self.assertEqual(self.call_post(route + '/albums', body={'id': 'OldAlbum', 'remove': True})[0], 404)
            self.assertEqual(self.call_get(route + '/search', {**scope, 'query': ['艺人']})[0], 400)
            self.assertEqual(self.call_get(route + '/details', {**scope, 'url': ['https://neodb.social/album/OldAlbum']})[0], 400)
            self.assertEqual(self.call_post(route + '/test', body={'module': 'music'})[0], 400)
            transport.assert_not_called()

    def test_douyin_short_link_save_and_edit_tags(self):
        route = '/api/catalog/ytdlp'
        direct = 'https://www.douyin.com/video/1234567890123456789'
        cover = 'https://p3.douyinpic.com/example.jpg'
        share = ytdlp.DOUYIN_SHARE + '1234567890123456789'
        response = {'err_no': 0, 'data': {'video_title': '示例 & 视频\n作者填写的简介 #抖音'}}
        html = (f'<meta name="og:type" content="video"/><meta name="og:url" content="{share}"/>'
                '<meta name="og:title" content="示例 &amp; 视频-抖音精选"/>')
        with (mock.patch.object(ytdlp, '_resolve_short', return_value=direct) as resolve,
              mock.patch.object(catalog_http, 'read_json', return_value=response) as public,
              mock.patch.object(ytdlp, 'build_opener') as opener,
              mock.patch.object(ytdlp, '_embedded_metadata', return_value=(cover, '测试作者')) as embedded,
              mock.patch.object(ytdlp, '_run') as run):
            opener.return_value.open.return_value = BytesIO(html.encode('utf-8'))
            status, draft = self.call_post(route + '/lookup', body={'url': '打开抖音看看 https://v.douyin.com/sample/视频分享'})
            self.assertEqual(status, 200)
            self.assertEqual(draft, {'url': direct, 'title': '示例 & 视频', 'duration': None, 'cover': cover, 'author': '测试作者',
                                     'description': '作者填写的简介 #抖音'})
            resolve.assert_called_once_with('https://v.douyin.com/sample/')
            public.assert_called_once_with(ytdlp.IFRAME_API + '?video_id=1234567890123456789', dict)
            self.assertEqual(opener.return_value.open.call_args.args[0].full_url, share)
            embedded.assert_called_once_with(direct)
            run.assert_not_called()
        self.assertEqual(self.call_post(route + '/save', body=draft), (200, {'saved': True}))
        self.assertEqual(self.call_post(route + '/save', body={**draft, 'url': direct + '?share_token=example'}),
                         (200, {'saved': False}))

        list_route = '/api/catalog/bilibili/videos'
        _, snapshot = self.call_get(list_route)
        video = next(item for item in snapshot['videos'] if item.get('url') == direct)
        self.assertEqual(video['tags'], ['抖音', '测试作者'])
        self.assertEqual((video['title'], video['customMarkdown']), (draft['title'], draft['description']))
        status, edited = self.call_post(list_route, body={'id': video['id'], 'revision': snapshot['revision'], 'tags': ['随拍']})
        self.assertEqual(status, 200)
        self.assertEqual(next(item['tags'] for item in edited['videos'] if item.get('url') == direct), ['随拍'])

    def test_douyin_missing_metadata_allows_manual_collection(self):
        route = '/api/catalog/ytdlp'
        url = 'https://www.douyin.com/video/1234567890123456789'
        with (mock.patch.object(ytdlp, '_run') as run,
              mock.patch.object(ytdlp, '_embedded_metadata') as embedded,
              mock.patch.object(ytdlp, '_douyin_share_title', return_value=''),
              mock.patch.object(catalog_http, 'read_json', side_effect=OSError)):
            self.assertEqual(self.call_post(route + '/lookup', body={'url': 'https://www.douyin.com.example/video/1234567890123456789'})[0], 400)
            status, draft = self.call_post(route + '/lookup', body={'url': url})
        run.assert_not_called()
        embedded.assert_not_called()
        self.assertEqual(status, 200)
        self.assertIn('手动收录', draft.pop('warning'))
        self.assertEqual(draft, {'url': url, 'title': '', 'cover': '', 'duration': None})
        self.assertEqual(self.call_post(route + '/save', body=draft)[0], 400)
        self.assertEqual(self.call_post(route + '/save', body={**draft, 'title': '自填标题', 'cover': 'https://example.com/cover.jpg'})[0], 400)
        self.assertEqual(self.call_post(route + '/save', body={**draft, 'title': '自填标题'}), (200, {'saved': True}))

    def test_douyin_reads_public_title_when_cover_is_unavailable(self):
        url = 'https://www.douyin.com/video/1234567890123456789'
        response = {'err_no': 0, 'data': {'video_title': '公开标题\n作者填写的简介'}}
        with (mock.patch.object(ytdlp, '_run') as run,
              mock.patch.object(ytdlp, '_douyin_share_title', return_value=''),
              mock.patch.object(ytdlp, '_embedded_metadata', return_value=('', '测试作者')),
              mock.patch.object(catalog_http, 'read_json', return_value=response)):
            status, draft = self.call_post('/api/catalog/ytdlp/lookup', body={'url': url})
        run.assert_not_called()
        self.assertEqual((status, draft['title'], draft['cover']), (200, '公开标题', ''))
        self.assertEqual(draft['description'], '作者填写的简介')
        self.assertEqual(draft['author'], '测试作者')
        self.assertIn('封面', draft['warning'])

    def test_douyin_cover_and_author_are_independent_optional_fields(self):
        url = 'https://www.douyin.com/video/1234567890123456789'
        cover = 'https://p3.douyinpic.com/example.jpg'
        with (mock.patch.object(ytdlp, '_browser_path', return_value='chrome'),
              mock.patch.object(ytdlp.shutil, 'which', return_value='node'),
              mock.patch.object(ytdlp.subprocess, 'run') as run):
            for metadata, expected in [
                ({'cover': cover, 'author': ' 测试作者 '}, (cover, '测试作者')),
                ({'cover': cover, 'author': ''}, (cover, '')),
                ({'cover': 'https://example.com/cover.jpg', 'author': '测试作者'}, ('', '测试作者')),
                ({'author': []}, ('', '')),
            ]:
                run.return_value = subprocess.CompletedProcess([], 0, stdout=json.dumps(metadata), stderr='')
                self.assertEqual(ytdlp._embedded_metadata(url), expected)
            run.return_value = subprocess.CompletedProcess([], 0, stdout='unavailable', stderr='')
            self.assertEqual(ytdlp._embedded_metadata(url), ('', ''))

        with (mock.patch.object(ytdlp, '_douyin_caption', return_value='公开标题'),
              mock.patch.object(ytdlp, '_douyin_share_title', return_value=''),
              mock.patch.object(ytdlp, '_embedded_metadata', return_value=(cover, ''))):
            status, draft = self.call_post('/api/catalog/ytdlp/lookup', body={'url': url})
            self.assertEqual(status, 200)
            self.assertNotIn('author', draft)
            self.assertEqual(self.call_post('/api/catalog/ytdlp/save', body=draft), (200, {'saved': True}))
        self.assertEqual(self.load_json(self.data_path('music-data.json'))[-1]['tags'], ['抖音'])

    def test_youtube_shorts_lookup_and_save_share_one_video_id(self):
        route = '/api/catalog/ytdlp'
        video_id = 'aB_cdEfGh12'
        url = ytdlp.YOUTUBE_WATCH + video_id
        shorts = f'https://www.youtube.com/shorts/{video_id}?si=example'
        cover = f'https://i.ytimg.com/vi/{video_id}/hqdefault.jpg'
        info = {'id': video_id, 'title': '普通视频和 Shorts 共用视频 ID', 'thumbnail': cover, 'duration': 42, 'uploader': ' 测试频道 ',
                'description': '  视频作者的简介\n第二行  '}
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(info), stderr='')
        with mock.patch.object(ytdlp, '_run', return_value=result) as run:
            self.assertEqual(self.call_post(route + '/lookup', body={'url': 'https://www.youtube.com/playlist?list=example'})[0], 400)
            self.assertEqual(self.call_post(route + '/lookup', body={'url': f'https://www.youtube.com.example/shorts/{video_id}'})[0], 400)
            status, draft = self.call_post(route + '/lookup', body={'url': shorts})
        self.assertEqual((status, draft), (200, {'url': url, 'title': info['title'], 'cover': cover, 'duration': 42, 'author': '测试频道',
                                                'description': '视频作者的简介\n第二行'}))
        self.assertEqual(run.call_args.args[0][-2:], ['--', url])
        self.assertIn('youtube', run.call_args.args[0])
        self.assertIn('%(.{id,title,thumbnail,duration,description,uploader,channel})j', run.call_args.args[0])

        other_cover = 'https://i.ytimg.com/vi/ZXYqA261zCI/hqdefault.jpg'
        self.assertEqual(self.call_post(route + '/save', body={**draft, 'cover': other_cover})[0], 400)
        self.assertEqual(self.call_post(route + '/save', body=draft), (200, {'saved': True}))
        self.assertEqual(self.call_post(route + '/save', body={**draft, 'url': f'https://youtu.be/{video_id}?t=5'}),
                         (200, {'saved': False}))
        _, catalog = self.call_get('/api/catalog/bilibili/videos')
        self.assertEqual([(item['url'], item['cover'], item['tags']) for item in catalog['videos']],
                         [(url, cover, ['YouTube', '测试频道'])])
        self.assertEqual(catalog['videos'][0]['customMarkdown'], draft['description'])
        self.assertNotIn('description', catalog['videos'][0])

    def test_youtube_oembed_supplies_public_title_and_cover(self):
        video_id = 'aB_cdEfGh12'
        url = ytdlp.YOUTUBE_WATCH + video_id
        cover = f'https://i.ytimg.com/vi/{video_id}/hqdefault.jpg'
        with (mock.patch.object(ytdlp, '_run', return_value=subprocess.CompletedProcess([], 1, stdout='', stderr='Unavailable')),
              mock.patch.object(catalog_http, 'read_json', return_value={'title': '公开标题', 'thumbnail_url': cover}) as public):
            status, draft = self.call_post('/api/catalog/ytdlp/lookup', body={'url': url})
        self.assertEqual((status, draft), (200, {'url': url, 'title': '公开标题', 'cover': cover, 'duration': None}))
        public_url = urlsplit(public.call_args.args[0])
        self.assertEqual((public_url.hostname, public_url.path, parse_qs(public_url.query)),
                         ('www.youtube.com', '/oembed', {'url': [url], 'format': ['json']}))

    def test_spotify_settings_probe_and_environment_fallback(self):
        route = '/api/catalog/spotify'
        body = {'clientId': 'test-client-id', 'clientSecret': 'test-client-secret'}
        empty = {'configured': False, 'source': None, 'localConfigured': False}
        local = {'configured': True, 'source': 'local', 'localConfigured': True}
        environment = {'configured': True, 'source': 'environment', 'localConfigured': False}
        token_response = {'access_token': 'test-access-token', 'expires_in': 3600}
        with (mock.patch.dict(os.environ, {'SPOTIFY_CLIENT_ID': 'environment-id', 'SPOTIFY_CLIENT_SECRET': '', 'SPOTIFY_MARKET': ''}),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]) as protect,
              mock.patch.object(spotify_catalog, 'read_json', side_effect=[token_response, {'tracks': {'items': []}}]) as read):
            self.assertEqual(self.call_get(route + '/status'), (200, empty))
            self.assertEqual(self.call_post(route + '/test')[0], 400)
            self.assertEqual(self.call_post(route + '/config', body={'clientId': body['clientId']})[0], 400)
            self.assertEqual(self.call_post(route + '/config', body={**body, 'clientSecret': 'secret\r\nX-Test'})[0], 400)
            self.assertEqual(self.call_post(route + '/test', body=body)[0], 200)
            self.assertEqual(self.call_get(route + '/status'), (200, empty))

            token_request, search_request = (call.args[0] for call in read.call_args_list)
            self.assertEqual(token_request.full_url, 'https://accounts.spotify.com/api/token')
            self.assertEqual(token_request.data, b'grant_type=client_credentials')
            self.assertEqual(token_request.get_header('Authorization'),
                             'Basic ' + base64.b64encode(b'test-client-id:test-client-secret').decode())
            url = urlsplit(search_request.full_url)
            self.assertEqual((url.hostname, url.path), ('api.spotify.com', '/v1/search'))
            self.assertEqual(parse_qs(url.query), {'q': ['Daft Punk'], 'type': ['track'], 'market': ['HK'],
                                                   'limit': ['1'], 'offset': ['0']})
            self.assertEqual(search_request.get_header('Authorization'), 'Bearer test-access-token')

            os.environ['SPOTIFY_CLIENT_SECRET'] = 'environment-secret'
            self.assertEqual(self.call_get(route + '/status'), (200, environment))
            self.assertEqual(self.call_post(route + '/config', body=body), (200, local))
            self.assertEqual(self.call_get(route + '/status'), (200, local))
            protect.assert_called_once_with(b'test-client-id:test-client-secret')
            read.side_effect = HTTPError('https://accounts.spotify.com/api/token', 401, '', {}, None)
            status, error = self.call_post(route + '/test')
            self.assertEqual(status, 401)
            self.assertNotIn(body['clientSecret'], error['error'])
            self.assertEqual(read.call_args.args[0].get_header('Authorization'), token_request.get_header('Authorization'))
            self.assertEqual(self.call_post(route + '/config', body={'remove': True}), (200, environment))

    def test_spotify_search_paginates_and_collects_without_musicdl(self):
        route = '/api/catalog/musicdl'
        spotify_route = '/api/catalog/spotify/search'
        cover = 'https://i.scdn.co/image/' + 'a' * 40
        identity = '3n3Ppam7vgaVa1iaRUc9Lp'
        song = {'id': identity, 'name': '曲目', 'artists': [{'name': '歌手'}], 'duration_ms': 182400,
                'album': {'name': '专辑', 'images': [{'url': 'https://example.com/cover.jpg'}, {'url': cover}]}}
        query = {'query': ['专辑 & 歌手']}
        responses = [{'access_token': 'search-access-token', 'expires_in': 3600},
                     {'tracks': {'items': [song], 'next': 'https://api.spotify.com/v1/search?offset=10'}},
                     {'tracks': {'items': [], 'next': None}}]
        with (mock.patch.dict(os.environ, {'SPOTIFY_CLIENT_ID': 'search-id', 'SPOTIFY_CLIENT_SECRET': 'search-secret',
                                            'SPOTIFY_MARKET': 'tw'}),
              mock.patch.object(spotify_catalog, '_cached_token', None),
              mock.patch.object(spotify_catalog, 'read_json', side_effect=responses) as read,
              mock.patch.object(musicdl_catalog, '_run_musicdl', side_effect=catalog_http.CatalogError(503, '未安装 MusicDL')) as worker):
            item = {'id': 'spotify:' + identity, 'title': '曲目', 'artist': '歌手', 'album': '专辑', 'cover': cover, 'duration': 182}
            self.assertEqual(self.call_get(route + '/search', query)[0], 503)
            self.assertEqual(self.call_get(spotify_route, query), (200, {
                'results': [item], 'unavailable': [], 'nextPages': {'spotify': 2},
            }))
            self.assertEqual(self.call_get(spotify_route, {**query, 'page': ['2']}), (200, {'results': [], 'unavailable': []}))
            self.assertEqual(self.call_get(spotify_route, {**query, 'page': ['102']})[0], 400)
            worker.assert_called_once()
            self.assertEqual(read.call_count, 3)
            for call, offset in zip(read.call_args_list[1:], ('0', '10')):
                request = call.args[0]
                self.assertEqual(parse_qs(urlsplit(request.full_url).query), {
                    'q': ['专辑 & 歌手'], 'type': ['track'], 'market': ['TW'], 'limit': ['10'], 'offset': [offset],
                })
                self.assertEqual(request.get_header('Authorization'), 'Bearer search-access-token')
            self.assertEqual(self.call_post(route + '/tracks', body={'item': item}), (200, {'tracks': [item]}))
            self.assertEqual(self.call_get(route + '/tracks'), (200, {'tracks': [item]}))

    def test_spotify_uses_the_shared_track_collection(self):
        route = '/api/catalog/spotify'
        archive = Path(self.data_path('spotify-tracks.json'))
        saved = [{'id': 'aBcd123456789012345678', 'title': '已归档的曲目'}]
        archive.write_text(json.dumps(saved), encoding='utf-8')
        self.assertEqual(self.call_get(route + '/tracks')[0], 404)
        self.assertEqual(self.call_post(route + '/tracks', body={})[0], 404)
        self.assertEqual(self.load_json(archive), saved)

    def test_spotify_search_renews_a_rejected_token(self):
        denied = HTTPError('https://api.spotify.com/v1/search', 401, '', {}, None)
        replies = [{'access_token': 'rejected-token', 'expires_in': 3600}, denied,
                   {'access_token': 'fresh-token', 'expires_in': 3600}, {'tracks': {'items': []}}]
        with (mock.patch.object(spotify_catalog.settings, 'token', return_value='refresh-id:refresh-secret'),
              mock.patch.dict(os.environ, {'SPOTIFY_MARKET': ''}),
              mock.patch.object(spotify_catalog, '_cached_token', None),
              mock.patch.object(spotify_catalog, 'read_json', side_effect=replies) as read):
            query = {'query': ['曲目']}
            self.assertEqual(self.call_get('/api/catalog/spotify/search', query), (200, {'results': [], 'unavailable': []}))
            self.assertEqual([call.args[0].get_method() for call in read.call_args_list], ['POST', 'GET', 'POST', 'GET'])
            self.assertEqual(read.call_args.args[0].get_header('Authorization'), 'Bearer fresh-token')

    def test_bilibili_saves_one_video_with_source_title_and_cover(self):
        existing = [{'title': '已收录视频', 'bvid': 'BV1AB411C7D8'}]
        Path(self.data_path('music-data.json')).write_text(json.dumps(existing, ensure_ascii=False), encoding='utf-8')
        bvid = 'BV1GJ411x7h7'
        title, cover = '  示例视频｜整条  ', 'https://i0.hdslb.com/example.jpg'
        description = '投稿简介\n第二段'
        response = {'code': 0, 'data': {'title': title, 'duration': 30, 'pic': cover, 'desc': description,
                    'owner': {'name': ' 测试作者 '},
                    'pages': [{'page': 1, 'part': '第一段', 'duration': 10}, {'page': 3, 'duration': 20}]}}
        source = mock.MagicMock()
        source.__enter__.return_value.read.return_value = json.dumps(response).encode()
        self.assertEqual(music_api.get_video_info('not-a-bvid')[0], 400)
        with mock.patch.object(music_api.urllib.request, 'urlopen', return_value=source):
            self.assertEqual(self.call_get('/api/catalog/bilibili/details', {'bvid': [bvid]}),
                             (200, {'title': title, 'cover': cover, 'duration': 30, 'description': description, 'author': '测试作者'}))
            self.assertEqual(self.call_post('/api/catalog/bilibili/save', body={'bvid': bvid}), (200, {'saved': True}))
            self.assertEqual(self.call_post('/api/catalog/bilibili/save', body={'bvid': bvid}), (200, {'saved': False}))
        catalog = self.load_json(self.data_path('music-data.json'))
        self.assertEqual(catalog[:1], existing)
        self.assertEqual(catalog[1], {'title': title, 'bvid': bvid, 'cover': cover, 'customMarkdown': description, 'tags': ['测试作者']})

    def test_video_author_tag_respects_auto_tags_setting(self):
        Path(self.data_path('music-data.json')).write_text('[]', encoding='utf-8')
        response = {'code': 0, 'data': {'title': '作者标签测试', 'duration': 30,
                    'pic': 'https://i0.hdslb.com/author.jpg', 'owner': {'name': '作者'}}}
        source = mock.MagicMock()
        source.__enter__.return_value.read.return_value = json.dumps(response).encode()
        with mock.patch.object(music_api.urllib.request, 'urlopen', return_value=source):
            self.assertEqual(self.call_post('/api/catalog/bilibili/save', body={'bvid': 'BV1GJ411x7h7'}), (200, {'saved': True}))
        self.assertEqual(self.load_json(self.data_path('music-data.json'))[0]['tags'], ['作者'])
        self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': False})[0], 200)
        with mock.patch.object(music_api.urllib.request, 'urlopen', return_value=source):
            self.assertEqual(self.call_post('/api/catalog/bilibili/save', body={'bvid': 'BV1AB411C7D8'}), (200, {'saved': True}))
        self.assertEqual(self.load_json(self.data_path('music-data.json'))[1].get('tags', []), [])
        self.assertEqual(self.call_post('/api/catalog/ytdlp/save', body={
            'url': ytdlp.YOUTUBE_WATCH + 'aB_cdEfGh12', 'title': '无标签视频',
            'cover': 'https://i.ytimg.com/vi/aB_cdEfGh12/hqdefault.jpg', 'duration': 42, 'author': '频道',
        }), (200, {'saved': True}))
        self.assertEqual(self.load_json(self.data_path('music-data.json'))[2].get('tags', []), [])
        self.assertEqual(self.call_post('/api/catalog/ytdlp/save', body={
            'url': 'https://www.douyin.com/video/1234567890123456789', 'title': '无标签抖音视频',
            'cover': '', 'duration': None, 'author': '作者',
        }), (200, {'saved': True}))
        self.assertEqual(self.load_json(self.data_path('music-data.json'))[3].get('tags', []), [])

    def test_bilibili_tag_management_and_cover_backfill_preserve_video_metadata(self):
        bvid, private_bvid = 'BV1GJ411x7h7', 'BV1AB411C7D8'
        saved_cover = 'https://i0.hdslb.com/saved.jpg'
        video = {'bvid': bvid, 'title': '我的视频', 'customMarkdown': '视频笔记'}
        duplicate = {'bvid': bvid, 'title': '另一条收录', 'cover': saved_cover}
        source = [video, duplicate]
        music_file = Path(self.data_path('music-data.json'))
        music_file.write_text(json.dumps(source, ensure_ascii=False), encoding='utf-8')
        route = '/api/catalog/bilibili/videos'
        status, snapshot = self.call_get(route)
        self.assertEqual(status, 200)
        first, second = snapshot['videos']
        self.assertEqual(first['tags'], [])
        self.assertNotEqual(first['id'], second['id'])

        cover = 'https://i1.hdslb.com/backfilled.jpg'
        with mock.patch.object(music_api, 'get_video_info', return_value=(200, {'cover': cover})) as lookup:
            status, result = self.call_post('/api/catalog/bilibili/covers', body={'bvids': [bvid, private_bvid, bvid]})
            lookup.assert_called_once_with(bvid)
        self.assertEqual((status, result['updated'], result['failed']), (200, 1, 0))
        snapshot = result['catalog']
        self.assertEqual([row['cover'] for row in snapshot['videos']], [cover, saved_cover])

        target = {'id': first['id'], 'revision': snapshot['revision']}
        self.assertEqual(self.call_post(route, body={**target, 'title': '修改标题', 'tags': []})[0], 400)
        self.assertEqual(self.call_post(route, body={**target, 'action': 'delete'})[0], 400)
        status, changed = self.call_post(route, body={**target, 'tags': ['分类', '视频', '视频']})
        self.assertEqual(status, 200)
        self.assertEqual(changed['videos'][0]['tags'], ['分类', '视频'])
        self.assertEqual(self.call_post(route, body={**target, 'tags': []})[0], 409)

        tag_route, scope = '/api/cms/tag_catalog', {'module': ['bilibili']}
        categories = [{'name': '题材', 'tags': ['知识']}]
        self.assertEqual(self.call_get(tag_route, scope), (200, {'categories': []}))
        changes = [{'oldName': '视频', 'newName': '知识'}, {'oldName': '分类', 'newName': None}]
        self.assertEqual(self.call_post(tag_route, scope, {'categories': categories, 'changes': changes}),
                         (200, {'categories': categories}))
        self.assertEqual(self.call_get(tag_route, scope), (200, {'categories': categories}))
        self.assertEqual(self.call_get(tag_route, {'module': ['videos']})[1]['categories'], [])
        status, updated = self.call_get(route)
        self.assertEqual(status, 200)
        self.assertEqual([row['tags'] for row in updated['videos']], [['知识'], []])
        saved = self.load_json(music_file)
        self.assertEqual(saved, [{**video, 'tags': ['知识'], 'cover': cover}, duplicate])

    def test_delete_video_removes_only_selected_entry(self):
        first = {'bvid': 'BV1GJ411x7h7', 'title': '选中的视频', 'customMarkdown': '第一条笔记'}
        second = {**first, 'title': '另一条收录', 'customMarkdown': '第二条笔记'}
        external = {'url': 'https://www.douyin.com/video/1234567890123456789', 'title': '其它来源'}
        source = [first, second, external]
        music_file = Path(self.data_path('music-data.json'))
        music_file.write_text(json.dumps(source, ensure_ascii=False), encoding='utf-8')
        route = '/api/catalog/bilibili/videos'
        _, snapshot = self.call_get(route)
        deleted, remaining, _ = snapshot['videos']
        self.assertNotIn('page', deleted)
        self.assertNotEqual(deleted['id'], remaining['id'])

        target = {'id': deleted['id'], 'revision': snapshot['revision']}
        self.assertEqual(self.call_post(route + '/delete', body={**target, 'title': '多余字段'})[0], 400)
        status, catalog = self.call_post(route + '/delete', body=target)
        self.assertEqual(status, 200)
        self.assertEqual([video['title'] for video in catalog['videos']], [second['title'], external['title']])
        self.assertEqual(self.call_post(route + '/delete', body=target)[0], 409)

        self.assertEqual(self.call_post(route + '/delete', body={'id': 'missing', 'revision': catalog['revision']})[0], 404)
        outside = catalog['videos'][1]
        status, catalog = self.call_post(route + '/delete', body={'id': outside['id'], 'revision': catalog['revision']})
        self.assertEqual(status, 200)
        self.assertEqual([video['title'] for video in catalog['videos']], [second['title']])
        self.assertEqual(self.load_json(music_file), [second])

    def test_refresh_video_uses_saved_source_and_checks_revision_before_writing(self):
        bvid = 'BV1GJ411x7h7'
        url = 'https://www.youtube.com/watch?v=aB_cdEfGh12'
        old_cover = 'https://i.ytimg.com/vi/aB_cdEfGh12/hqdefault.jpg'
        new_cover = 'https://i0.hdslb.com/new.jpg'
        bili = {'bvid': bvid, 'title': '旧标题', 'tags': ['喜欢'], 'customMarkdown': '更新前的笔记'}
        external = {'url': url, 'title': '另一条旧标题', 'cover': old_cover, 'tags': ['稍后看'], 'description': '旧的简介'}
        source = [bili, external]
        music_file = Path(self.data_path('music-data.json'))
        music_file.write_text(json.dumps(source, ensure_ascii=False), encoding='utf-8')
        route = '/api/catalog/bilibili/videos'
        _, snapshot = self.call_get(route)
        self.assertNotIn('customMarkdown', snapshot['videos'][1])
        self.assertNotIn('description', snapshot['videos'][1])
        target = {'id': snapshot['videos'][0]['id'], 'revision': snapshot['revision']}
        markdown = '# 视频笔记\n\n保留我的 **Markdown**。'
        edit = {**target, 'tags': bili['tags'], 'customMarkdown': markdown}
        self.assertEqual(self.call_post(route, body={**edit, 'customMarkdown': None})[0], 400)
        status, snapshot = self.call_post(route, body=edit)
        self.assertEqual(status, 200)
        self.assertEqual(snapshot['videos'][0]['customMarkdown'], markdown)
        target['revision'] = snapshot['revision']
        new_title = '  新标题｜来源  '
        metadata = {'title': new_title, 'cover': new_cover, 'description': '新的来源简介'}
        with mock.patch.object(music_api, 'get_video_info', return_value=(200, metadata)) as fetch:
            status, updated = self.call_post(route + '/refresh', body=target)
            self.assertEqual(status, 200)
            self.assertTrue(updated['coverFetched'])
            self.assertEqual(self.call_post(route + '/refresh', body=target)[0], 409)
            fetch.assert_called_once_with(bvid)
        after = self.load_json(music_file)
        self.assertEqual(after, [{**bili, 'title': new_title, 'cover': new_cover, 'customMarkdown': markdown}, external])

        snapshot = updated['catalog']
        target = {'id': snapshot['videos'][1]['id'], 'revision': snapshot['revision']}
        refreshed_description = '更新后的简介'
        with mock.patch.object(ytdlp, 'lookup', return_value=(200, {
            'title': '来源标题', 'cover': '', 'description': refreshed_description,
        })) as fetch:
            status, updated = self.call_post(route + '/refresh', body=target)
            self.assertEqual(status, 200)
            self.assertFalse(updated['coverFetched'])
            fetch.assert_called_once_with({'url': url})
        video = updated['catalog']['videos'][1]
        self.assertEqual((video['title'], video['cover'], video['tags']), ('来源标题', old_cover, ['稍后看']))
        self.assertEqual(video['customMarkdown'], refreshed_description)

        target['revision'] = updated['catalog']['revision']

        def fetch_while_tags_change(_body):
            status, _ = self.call_post(route, body={**target, 'tags': ['新标签']})
            self.assertEqual(status, 200)
            return 200, {'title': '过期的查询结果', 'cover': ''}

        with mock.patch.object(ytdlp, 'lookup', side_effect=fetch_while_tags_change):
            self.assertEqual(self.call_post(route + '/refresh', body=target)[0], 409)
        _, snapshot = self.call_get(route)
        self.assertEqual((snapshot['videos'][1]['title'], snapshot['videos'][1]['tags']), ('来源标题', ['新标签']))
        self.assertEqual(snapshot['videos'][1]['customMarkdown'], refreshed_description)

    def test_refresh_video_keeps_explicitly_cleared_markdown(self):
        bvid = 'BV1GJ411x7h7'
        video = {'title': '视频', 'bvid': bvid, 'customMarkdown': ''}
        source = [video]
        Path(self.data_path('music-data.json')).write_text(json.dumps(source), encoding='utf-8')
        route = '/api/catalog/bilibili/videos'
        _, snapshot = self.call_get(route)
        target = {'id': snapshot['videos'][0]['id'], 'revision': snapshot['revision']}
        metadata = {'title': '新标题', 'description': '平台简介'}
        with mock.patch.object(music_api, 'get_video_info', return_value=(200, metadata)):
            status, result = self.call_post(route + '/refresh', body=target)
        self.assertEqual(status, 200)
        self.assertEqual(result['catalog']['videos'][0]['customMarkdown'], '')
