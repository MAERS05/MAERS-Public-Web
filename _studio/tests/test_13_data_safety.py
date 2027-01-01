"""数据保障回归：缺失真源、回收恢复、进程中断、媒体替换与完整密钥轮换。"""

import hashlib
import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from unittest import mock
from .sandbox import SandboxTestCase, cms, photos, config
from .helpers import STUDIO_DIR
from services import local_media
from services import storage, storage_journal, media_store, media_jobs, data_safety, crypto_keyring, crypto_rotation

_REAL_GET_STORE = media_store.get_store


# 子进程的所有真源、缓存与媒体路径都指向当前测试沙盒。
_CHILD_SETUP = '''
import os, sys
sys.path.insert(0, sys.argv[1])
import config
root = sys.argv[2]
config.PROJECT_ROOT = root
config.DATA_DIR = os.path.join(root, 'data')
config.PHOTOS_ROOT = os.path.join(root, 'photos')
config.GALLERY_DB = os.path.join(root, 'data', 'gallery.db')
from services import cms, photos, cms_nodes, storage
photos.PROJECT_ROOT = root
cms.DATA_DIR = photos.DATA_DIR = config.DATA_DIR
photos.DB_PATH = config.GALLERY_DB
photos.GALLERY_JSON_FILE = os.path.join(root, 'data', 'photos-data.json')
'''


def _fail_json_write(target, message):
    """只在指定 JSON 写入点注入磁盘故障，其他写入继续走真实存储。"""
    original = storage.write_json
    def write(path, value):
        if path == target:
            raise OSError(message)
        return original(path, value)
    return write


def _capture_thread_error(errors, action):
    """将线程异常交回主线程断言，避免后台失败被测试运行器遗漏。"""
    try:
        action()
    except Exception as error:
        errors.append(error)


class Test13_DataSafety(SandboxTestCase):
    def test_rejected_keyring_save_preserves_keys_and_media_permissions(self):
        """结构错误、旧版本和受保护密钥改写均在任何文件或媒体权限变更前被拒绝。"""
        from services import media_groups
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        identity = 'g_' + 'a' * 32
        group = {'v': 1, 'name': '人像', 'dek_id': '0101010101010101',
                 'pw': slot, 'master_wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': '0123456789abcdef', 'pw': slot, 'rc': slot,
                'groups': {identity: group}, 'content': {'v': 1, 'dek_id': '0202020202020202',
                'pw': slot, 'master_wrap': 'enc:YQ==.Yg==', 'wraps': {identity: 'enc:YQ==.Yg=='}}}
        crypto_keyring.write_ring(ring)
        paths = [Path(crypto_keyring.KEYRING_FILE), Path(crypto_keyring.local_keyring_file())]
        before = [path.read_bytes() for path in paths]
        second = 'g_' + 'b' * 32
        duplicates = {**ring, 'groups': {identity: group, second: {**group, 'dek_id': '0303030303030303'}},
                      'content': {**ring['content'], 'wraps': {identity: 'enc:YQ==.Yg==', second: 'enc:YQ==.Yg=='}}}
        without_content = {key: value for key, value in ring.items() if key != 'content'}
        cases = [
            (400, duplicates),
            (400, {**ring, 'content': {**ring['content'], 'dek_id': group['dek_id']}}),
            (400, {**ring, 'groups': {identity: {**group, 'master_wrap': 'invalid'}}}),
            (409, {**ring, 'groups': {}, 'content': {**ring['content'], 'wraps': {}}, '_expected': 'stale'}),
            (409, without_content),
            (409, {**ring, 'groups': {identity: {**group, 'master_wrap': 'enc:Yw==.ZA=='}}}),
        ]
        for status, body in cases:
            with self.subTest(status=status, fields=list(body)), \
                    mock.patch.object(media_groups, 'revoke') as revoke, \
                    mock.patch.object(media_groups, 'replace_policy') as assign:
                self.assertEqual(crypto_keyring.save(body)[0], status)
                self.assertEqual([path.read_bytes() for path in paths], before)
                revoke.assert_not_called()
                assign.assert_not_called()

    def test_recovery_validates_all_remote_targets_before_writing(self):
        """恢复计划后部越界时，前面的有效目标也不能先被写回。"""
        backup = data_safety.create_backup('local')
        store = media_store.get_store()
        record = {'id': backup['id'], 'backend': store.identity(),
                  'targets': [('public', 'photos/images/travel/valid.png'), ('public', '../outside')]}
        with mock.patch.object(media_store, 'get_store', return_value=store), \
                mock.patch.object(store, 'delete') as remove, mock.patch.object(store, 'write') as write, \
                self.assertRaises(ValueError):
            data_safety.recover_backup(record)
        remove.assert_not_called()
        write.assert_not_called()

    def test_keyring_projection_backup_and_atomic_rollback(self):
        ring = {'v':1,'dek_id':'0123456789abcdef','master_only':True,'groups':{},
                'pw':{'salt':'YQ==','iter':600000,'wrap':'enc:password'},
                'rc':{'salt':'Yg==','iter':100000,'wrap':'enc:recovery'},'updated':'private-timestamp'}
        crypto_keyring.write_ring(ring)
        self.assertEqual(set(self.load_json(crypto_keyring.KEYRING_FILE)),{'v','dek_id','pw','master_only','groups'})
        failure = _fail_json_write(crypto_keyring.KEYRING_FILE,'simulated public write failure')
        with mock.patch.object(storage,'write_json',side_effect=failure),self.assertRaises(OSError):
            crypto_keyring.write_ring({**ring,'pw':{**ring['pw'],'wrap':'enc:new-password'}})
        self.assertEqual(crypto_keyring._load(),ring)
        backup=data_safety.create_backup('local')
        storage.remove(crypto_keyring.local_keyring_file())
        with self.assertRaises(ValueError):
            crypto_keyring._load()
        data_safety.restore_backup(backup['id'])
        self.assertEqual(crypto_keyring._load(),ring)
        self.assertNotIn('rc',self.load_json(crypto_keyring.KEYRING_FILE))


    def local_store(self):
        """将可替换媒体后端限定在当前测试的私有目录。"""
        return media_store.MediaStore(settings={'provider': 'local', 'root': self.root_path('_studio/.local/media')})

    def child(self, body):
        """在独立进程内执行沙盒脚本，模拟崩溃与跨进程互斥。"""
        return subprocess.run([sys.executable, '-B', '-c', _CHILD_SETUP + body, STUDIO_DIR, self.temp_root],
                              capture_output=True, timeout=20)

    def test_01_missing_sources_stop_cleanup_without_removing_content(self):
        """关键索引缺失时必须停止清理，已有正文保持可恢复。"""
        self.add_node('safe', 'important')
        self.cms('update', {'id': 'safe', 'data': {'content': 'IMPORTANT'}})
        for filename in ('games-tree.json', 'photos-data.json', 'music-data.json', 'space-tree.json'):
            path = self.data_path(filename)
            original = Path(path).read_bytes()
            os.remove(path)
            self.assertEqual(self.call_post('/api/admin/clean_unused_images')[0], 500)
            storage.write_bytes(path, original)
        self.assertEqual(self.fetch_tree()['root'][0]['content'], 'IMPORTANT')

    def test_02_cleanup_quarantines_and_restores_without_overwriting_new_files(self):
        """孤立文件先进入回收区，恢复时不能覆盖后来创建的同名文件。"""
        orphan = self.root_path('photos', 'images', '_games', 'orphan.png')
        storage.write_text(orphan, 'RECOVER ME')
        code, result = self.call_post('/api/admin/clean_unused_images')
        self.assertEqual(code, 200, result)
        self.assertFalse(os.path.exists(orphan))
        storage.write_text(orphan, 'NEW FILE')
        with self.assertRaises(ValueError):
            data_safety.restore_trash(result['quarantine_batch'])
        self.assertEqual(Path(orphan).read_text(encoding='utf-8'), 'NEW FILE')
        os.remove(orphan)
        data_safety.restore_trash(result['quarantine_batch'])
        self.assertEqual(Path(orphan).read_text(encoding='utf-8'), 'RECOVER ME')

    def test_05_upload_failure_is_persisted_and_retry_is_verified(self):
        """远程上传失败必须留存待同步任务，重试成功后验证原图字节一致。"""
        store = self.local_store()
        with mock.patch.object(media_store, 'get_store', return_value=store), mock.patch.object(photos, 'DISABLE_MEDIA_SYNC', False):
            with mock.patch.object(store, 'write', side_effect=OSError('offline')):
                image = self.upload_png('travel', 'a.png', 'red')
            self.assertEqual(image['sync']['state'], 'pending')
            self.assertEqual(len(media_jobs.pending()), 3)
            self.assertEqual(media_jobs.retry()['state'], 'complete')
            self.assertFalse(media_jobs.pending())
            for field in ('path', 'thumb', 'preview'):
                self.assertEqual(store.read('public', image[field]), Path(self.root_path(image[field])).read_bytes())

    def test_07_stale_body_cannot_overwrite_external_edits(self):
        """旧正文版本不能覆盖外部编辑器的新内容。"""
        self.add_node('n', 'important')
        self.cms('update', {'id': 'n', 'data': {'content': 'OLD'}})
        tree = self.fetch_tree()
        tree['root'][0]['content'] = 'NEW EXTERNAL EDIT'
        storage.write_json(self.data_path('games-tree.json'), tree)
        revision = hashlib.sha256(b'OLD').hexdigest()
        code, result = self.cms('update', {'id': 'n', 'data': {'content': 'OLD', 'expectedRevision': revision}})
        self.assertEqual((code, result['code']), (409, 'markdown_conflict'))
        self.assertEqual(result['currentRevision'], hashlib.sha256(b'NEW EXTERNAL EDIT').hexdigest())
        self.assertEqual(self.fetch_tree()['root'][0]['content'], 'NEW EXTERNAL EDIT')
        self.assertEqual(self.cms('update', {'id': 'n', 'data': {'title': 'renamed'}})[0], 200)
        self.assertEqual(self.fetch_tree()['root'][0]['title'], 'renamed')
        self.assertEqual(self.fetch_tree()['root'][0]['content'], 'NEW EXTERNAL EDIT')

    def test_08_backup_restore_isolated_local_and_cloud_scopes(self):
        """两份备份分别恢复，云端包含媒体对象头，本机包含内联正文的 JSON。"""
        store = media_store.get_store()
        self.add_node('n', 'important')
        self.cms('update', {'id': 'n', 'data': {'content': 'ORIGINAL'}})
        tree_path = self.data_path('games-tree.json')
        public, private = 'photos/images/travel/a.png', 'photos/images/secret/b.png'
        with mock.patch.object(media_store, 'get_store', return_value=store):
            store.write('public', public, b'PUBLIC')
            store.write('private', private, b'PRIVATE')
            local_media.keep(private, b'PRIVATE')
            local_media.set_private([private])
            cached = local_media.path(private)
            local = data_safety.create_backup('local')
            cloud = data_safety.create_backup('cloud')
            self.assertEqual(data_safety.verify_backup(cloud['id'])['scope'], 'cloud')

            tree = self.load_json(tree_path)
            tree['root'][0]['content'] = 'CORRUPTED'
            storage.write_json(tree_path, tree)
            store.write('public', public, b'CHANGED')
            store._delete_remote('private', private)
            cached.unlink()
            extra = self.data_path('later.json')
            storage.write_text(extra, 'NEWER CONTENT')
            cloud_extra = 'photos/images/travel/later.png'
            store.write('public', cloud_extra, b'NEWER CLOUD')

            put = self.mock_s3.put_object
            def fail_restore(**kwargs):
                if kwargs['Key'] == private:
                    raise OSError('restore write failed')
                return put(**kwargs)

            with mock.patch.object(self.mock_s3, 'put_object', side_effect=fail_restore), \
                    self.assertRaisesRegex(OSError, 'restore write failed'):
                data_safety.restore_backup(cloud['id'])
            self.assertEqual(store.read('public', public), b'CHANGED')
            self.assertEqual(store.read('public', cloud_extra), b'NEWER CLOUD')
            self.assertEqual(self.load_json(tree_path)['root'][0]['content'], 'CORRUPTED')

            result = data_safety.restore_backup(cloud['id'])
            self.assertEqual(data_safety.verify_backup(result['safety_backup'])['scope'], 'cloud')
            self.assertEqual(self.load_json(tree_path)['root'][0]['content'], 'CORRUPTED')
            self.assertFalse(cached.exists())
            self.assertTrue(os.path.exists(extra))
            self.assertEqual(store.read('public', public), b'PUBLIC')
            self.assertEqual(store.read('private', private), b'PRIVATE')
            self.assertFalse(store.exists('public', cloud_extra))

            store.write('public', public, b'CLOUD AFTER RESTORE')
            with mock.patch.object(media_store, 'get_store', side_effect=AssertionError('本机恢复访问了桶')):
                result = data_safety.restore_backup(local['id'])
            self.assertEqual(data_safety.verify_backup(result['safety_backup'])['scope'], 'local')
            self.assertEqual(self.load_json(tree_path)['root'][0]['content'], 'ORIGINAL')
            self.assertEqual(cached.read_bytes(), b'PRIVATE')
            self.assertFalse(os.path.exists(extra))
            self.assertEqual(store.read('public', public), b'CLOUD AFTER RESTORE')
            self.assertTrue(data_safety.list_recovery()['trash'])

    def test_cloud_backup_restores_self_hosted_audio_video_and_respects_old_scope(self):
        from services import av_storage

        store = media_store.get_store()
        audio = 'av/public/audios/' + 'a' * 32 + '.wav'
        video = 'av/encrypted/' + 'b' * 32 + '.bin'
        policy = av_storage._policy_key(video)
        photo = 'photos/images/travel/cover.webp'
        store._object_request('put_object', 'public', audio, Body=b'audio', ContentType='audio/wav')
        store._object_request('put_object', 'private', video, Body=b'encrypted video', CacheControl='no-store')
        store.write_policy(policy, b'{"version":1}')
        store.write('public', photo, b'photo')
        backup = data_safety.create_backup('cloud')
        legacy = data_safety.create_backup('cloud')
        manifest = Path(storage_journal.local_root(), 'backups', legacy['id'], 'manifest.json')
        old = self.load_json(manifest)
        old.pop('includesAudioVideo')
        old['files'] = [item for item in old['files'] if item['path'] not in (audio, video)]
        storage.write_json(manifest, old)

        store._object_request('put_object', 'public', audio, Body=b'new audio')
        store._delete_remote('private', video)
        store.write_policy(policy, b'{"version":2}')
        store.write('public', photo, b'changed photo')
        with self.assertRaises(ValueError):
            data_safety.restore_backup(legacy['id'])
        self.assertEqual(store.read('public', photo), b'changed photo')
        self.assertEqual(store._object_request('get_object', 'public', audio)['Body'].read(), b'new audio')
        self.assertEqual(store.read_policy(policy), b'{"version":2}')

        restored = data_safety.restore_backup(backup['id'])
        self.assertEqual(restored['restored'], 4)
        self.assertEqual(store._object_request('get_object', 'public', audio)['Body'].read(), b'audio')
        response = store._object_request('get_object', 'private', video)
        self.assertEqual(response['Body'].read(), b'encrypted video')
        self.assertEqual(response['CacheControl'], 'no-store')
        self.assertEqual(store.read_policy(policy), b'{"version":1}')

    def test_cloud_restore_skips_identical_objects_and_reuses_safety_manifest(self):
        store = media_store.get_store()
        unchanged, headers, changed, extra = [f'photos/images/travel/{name}.png' for name in (
            'unchanged', 'headers', 'changed', 'extra')]
        for key in (unchanged, headers, changed):
            store.write('public', key, b'original')
        backup = data_safety.create_backup('cloud')['id']
        store._object_request('put_object', 'public', headers, Body=b'original',
                              ContentType='image/png', CacheControl='max-age=60')
        store.write('public', changed, b'edited')
        store.write('public', extra, b'added')
        verified = storage_journal.stream_digest
        verified_directories = []

        def collect_verifications(source):
            if isinstance(getattr(source, 'name', None), str):
                verified_directories.append(Path(source.name).parent.name)
            return verified(source)

        with (mock.patch.object(storage_journal, 'stream_digest', side_effect=collect_verifications),
              mock.patch.object(self.mock_s3, 'put_object', wraps=self.mock_s3.put_object) as uploads):
            result = data_safety.restore_backup(backup)
        self.assertCountEqual([call.kwargs['Key'] for call in uploads.call_args_list], [headers, changed])
        self.assertNotIn(result['safety_backup'], verified_directories)
        self.assertEqual(sum(name.startswith('.backup-') for name in verified_directories), 4)
        self.assertFalse(store.exists('public', extra))
        self.assertEqual(store.read('public', changed), b'original')
        self.assertIsNone(store._object_request('head_object', 'public', headers).get('CacheControl'))
        self.assertEqual(data_safety.verify_backup(result['safety_backup'])['files'], 4)

    def test_cloud_restore_checks_current_audio_video_publication(self):
        from services import av_storage

        store = media_store.get_store()
        name = 'audios/' + 'a' * 32 + '.wav'
        public = 'av/public/' + name
        private = 'av/encrypted/' + 'b' * 32 + '.bin'
        target = store.bucket_target('default')

        def publish(scope, key, data, wrapped):
            placement = {'key': key, 'bucketId': 'default', 'target': target}
            policy = {**placement, **({'tokenHash': 'c' * 64} if scope == 'private' else {})}
            store._object_request('put_object', scope, key, Body=data)
            store.write_policy(av_storage._policy_key(key), json.dumps(policy).encode())
            entry = {**placement, 'scope': scope, 'storedSize': len(data), 'wrapped': wrapped}
            storage.write_json(av_storage._index_file(), {name: entry})
            return entry

        empty = data_safety.create_backup('cloud')['id']
        publish('public', public, b'public audio', {})
        with self.assertRaisesRegex(ValueError, '与当前发布的音视频不匹配'):
            data_safety.restore_backup(empty)
        self.assertIn(public, self.mock_s3.buckets['pub-bucket'])
        old = data_safety.create_backup('cloud')['id']
        with mock.patch.object(av_storage, '_media', return_value={name: {'groups': {'fixture'}}}):
            with self.assertRaisesRegex(ValueError, '当前已加密'):
                data_safety.restore_backup(old)

        encrypted = b'encrypted audio'
        entry = publish('private', private, encrypted, {'group': {'wrappedKey': 'fixture'}})
        store._delete_remote('public', public)
        store.delete_policy(av_storage._policy_key(public))
        current = data_safety.create_backup('cloud')['id']
        with self.assertRaisesRegex(ValueError, '当前已加密'):
            data_safety.restore_backup(old)
        self.assertNotIn(public, self.mock_s3.buckets['pub-bucket'])
        self.assertIn(private, self.mock_s3.buckets['priv-bucket'])
        self.assertEqual(len(data_safety.list_recovery()['backups']), 3)

        storage.write_json(av_storage._index_file(), {name: {**entry, 'wrapped': {'group': {'wrappedKey': 'other'}}}})
        with self.assertRaisesRegex(ValueError, '与当前发布的音视频不匹配'):
            data_safety.restore_backup(current)
        storage.write_json(av_storage._index_file(), {name: entry})
        store._delete_remote('private', private)
        self.assertEqual(data_safety.restore_backup(current)['restored'], 2)
        self.assertEqual(self.mock_s3.buckets['priv-bucket'][private]['data'], encrypted)
        self.assertEqual(av_storage.published_index()[name], entry)

    def test_failed_cloud_backup_discards_files_already_downloaded(self):
        store = media_store.get_store()
        keys = ['av/public/audios/' + letter * 32 + '.wav' for letter in ('a', 'b')]
        for key in keys:
            store._object_request('put_object', 'public', key, Body=b'audio')
        first = data_safety.create_backup('cloud')['id']
        root = Path(data_safety.backups_root())
        get_object = self.mock_s3.get_object

        def fail_on_second(Bucket, Key):
            if Key == keys[1]:
                staged = [path for path in root.iterdir() if path.name != first]
                self.assertEqual(len(staged), 1)
                self.assertEqual(len(list(staged[0].iterdir())), 1)
                raise OSError('interrupted download')
            return get_object(Bucket, Key)

        with (mock.patch.object(self.mock_s3, 'get_object', side_effect=fail_on_second),
              self.assertRaisesRegex(OSError, 'interrupted download')):
            data_safety.create_backup('cloud')
        self.assertEqual([path.name for path in root.iterdir()], [first])
        self.assertEqual(len(data_safety.list_recovery()['backups']), 1)
        self.assertEqual(data_safety.create_backup('cloud')['files'], 2)

    def test_local_backup_restores_self_hosted_media_and_respects_an_old_backup_scope(self):
        def snapshot_manifest(backup):
            return Path(storage_journal.local_root(), 'backups', backup['id'], 'manifest.json')

        legacy = data_safety.create_backup('local')
        legacy_path = snapshot_manifest(legacy)
        legacy_data = json.loads(legacy_path.read_bytes())
        legacy_data.pop('includesAudioVideo')
        storage.write_json(legacy_path, legacy_data)

        audio = Path(self.root_path('audios', 'self-hosted.flac'))
        video = Path(self.root_path('videos', 'self-hosted.mp4'))
        cover = Path(self.root_path('photos', 'images', 'videocovers', 'self-hosted.webp'))
        proof = Path(self.data_path('admin-entry-proof.json'))
        original_video = b'self-hosted video' * 150_000
        storage.write_bytes(audio, b'original audio')
        storage.write_bytes(video, original_video)
        storage.write_bytes(cover, b'original cover')
        storage.write_json(proof, {'slot': 'a' * 64, 'proofHash': 'b' * 64})

        snapshot = data_safety.create_backup('local')
        manifest = json.loads(snapshot_manifest(snapshot).read_bytes())
        self.assertTrue(manifest['includesAudioVideo'])
        self.assertTrue({'audios/self-hosted.flac', 'videos/self-hosted.mp4', 'photos/images/videocovers/self-hosted.webp',
                         'data/admin-entry-proof.json'} <= {item['path'] for item in manifest['files']})
        self.assertEqual(data_safety.verify_backup(snapshot['id'])['files'], snapshot['files'])

        storage.write_bytes(audio, b'new audio')
        later = Path(self.root_path('videos', 'later.mp4'))
        storage.write_bytes(later, b'video added after both backups')
        with self.assertRaises(ValueError):
            data_safety.restore_backup(legacy['id'])
        self.assertEqual(audio.read_bytes(), b'new audio')
        self.assertEqual(video.read_bytes(), original_video)
        self.assertTrue(later.exists())

        storage.remove(video)
        result = data_safety.restore_backup(snapshot['id'])
        self.assertEqual(audio.read_bytes(), b'original audio')
        self.assertEqual(video.read_bytes(), original_video)
        self.assertEqual(cover.read_bytes(), b'original cover')
        self.assertEqual(json.loads(proof.read_bytes())['proofHash'], 'b' * 64)
        self.assertFalse(later.exists())
        safety_manifest = snapshot_manifest({'id': result['safety_backup']})
        self.assertIn('videos/later.mp4', {item['path'] for item in json.loads(safety_manifest.read_bytes())['files']})

    def test_09_corrupt_backup_is_rejected_before_any_restore(self):
        """损坏的备份在写入前被拒绝，当前索引保持原样。"""
        self.add_node('n', 'important')
        backup = data_safety.create_backup('local')
        directory = Path(storage_journal.local_root()) / 'backups' / backup['id']
        manifest = json.loads((directory / 'manifest.json').read_text())
        (directory / manifest['files'][0]['blob']).write_bytes(b'BROKEN')
        before = Path(self.data_path('games-tree.json')).read_bytes()
        with self.assertRaises(ValueError):
            data_safety.restore_backup(backup['id'])
        self.assertEqual(Path(self.data_path('games-tree.json')).read_bytes(), before)

    def test_legacy_combined_backup_is_not_restored(self):
        """旧合并备份保留在列表里，恢复入口在任何写入前拒绝它。"""
        backup = data_safety.create_backup('local')
        path = Path(storage_journal.local_root()) / 'backups' / backup['id'] / 'manifest.json'
        manifest = json.loads(path.read_text(encoding='utf-8'))
        manifest.pop('scope')
        storage.write_json(path, {**manifest, 'remote': True})
        self.assertEqual(data_safety.list_recovery()['backups'], [])
        with mock.patch.object(media_store, 'get_store', side_effect=AssertionError('访问了云端')), \
                self.assertRaises(ValueError):
            data_safety.restore_backup(backup['id'])

    def test_master_key_is_for_management_and_content_requires_named_group(self):
        slot={'salt':'YQ==','iter':100000,'wrap':'enc:YQ==.Yg=='}
        ring={'v':1,'dek_id':'0123456789abcdef','pw':slot,'rc':slot,'master_only':True,'groups':{}}
        self.assertEqual(crypto_keyring.save(ring)[0],200)
        with self.assertRaisesRegex(ValueError,'创建并选择'):
            crypto_keyring.require_content_group('default')
        self.assertEqual(crypto_keyring._load()['groups'],{})
        self.assertNotIn('rc',self.load_json(crypto_keyring.KEYRING_FILE))
        without_groups={key:value for key,value in ring.items() if key!='groups'}
        self.assertEqual(crypto_keyring.save(without_groups)[0],400)

    def test_master_only_rotation_rewraps_groups_without_media_token_revocation(self):
        """主密钥只包裹自建组，轮换时保持组数据密钥和图片令牌。"""
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        identity = 'g_' + 'a' * 32
        group = {'v': 1, 'name': '人像', 'dek_id': '0101010101010101', 'pw': slot,
                 'master_wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': '0123456789abcdef', 'pw': slot, 'rc': slot,
                'groups': {identity: group},
                'content': {'v': 1, 'dek_id': '0202020202020202', 'pw': slot,
                            'master_wrap': 'enc:YQ==.Yg==', 'wraps': {identity: 'enc:YQ==.Yg=='}}}
        self.assertEqual(crypto_keyring.save(ring)[0], 200)
        replacement = {**ring, 'dek_id': 'fedcba9876543210',
                       'groups': {identity: {**group, 'master_wrap': 'enc:Yw==.ZA=='}},
                       'content': {**ring['content'], 'master_wrap': 'enc:Yw==.ZA=='}}
        result = crypto_rotation.rotate({'expected_dek_id': ring['dek_id'],
            'expected_keyring_revision': crypto_keyring.revision(ring), 'keyring': replacement})
        self.assertTrue(result.get('backup'))
        self.assertEqual(crypto_keyring._load()['groups'][identity]['dek_id'], group['dek_id'])
        self.assertEqual(crypto_keyring._load()['content']['pw'], ring['content']['pw'])
        self.assertEqual(crypto_keyring._load()['content']['wraps'], ring['content']['wraps'])

        current = crypto_keyring._load()
        replacement = {**current, 'dek_id': 'efcdab8967452301',
                       'groups': {identity: {**current['groups'][identity], 'master_wrap': 'enc:ZQ==.Zg=='}},
                       'content': {**current['content'], 'master_wrap': 'enc:ZQ==.Zg=='}}
        request = {'expected_dek_id': current['dek_id'],
                   'expected_keyring_revision': crypto_keyring.revision(current), 'keyring': replacement}
        self.assertEqual(crypto_rotation.rotate(request)['status'], 'success')
        self.assertEqual(crypto_keyring._load(), replacement)
        with self.assertRaisesRegex(ValueError, 'Keyring changed'):
            crypto_rotation.rotate(request)

    def test_14_independent_tools_cannot_write_while_studio_owns_project(self):
        """后台占有项目锁时拒绝独立工具写入，释放后允许再次取得锁。"""
        script = '\nfrom services import storage_journal\nwith storage_journal.process_lock():\n    print("acquired")\n'
        with storage_journal.process_lock():
            blocked = self.child(script)
            self.assertNotEqual(blocked.returncode, 0)
            self.assertIn(b'already using', blocked.stderr)
        self.assertEqual(self.child(script).returncode, 0)

    def test_recovery_checkpoints_each_completed_remote_policy(self):
        """恢复中再次断连时保留剩余项，下一次仅继续尚未恢复的权限。"""
        store = media_store.get_store()
        journal = storage_journal.Journal()
        keys = ['_maers/media-groups/' + char * 64 + '.json' for char in ('a', 'b')]
        for key in keys:
            store.write_policy(key, b'new')
            journal.remote({'kind': 'media-policy', 'backend': store.identity(), 'key': key, 'before': b'old'.hex()})
        original = media_store.recover
        calls = []
        def interrupted(record):
            calls.append(record['key'])
            if len(calls) == 2:
                raise OSError('temporary disconnect')
            original(record)
        with mock.patch.object(media_store, 'recover', side_effect=interrupted), self.assertRaises(OSError):
            storage.recover()
        remaining = json.loads(Path(journal.path).read_text(encoding='utf-8'))['remote']
        self.assertEqual([item['key'] for item in remaining], keys[:1])
        with mock.patch.object(media_store, 'recover', wraps=original) as replay:
            storage.recover()
        self.assertEqual(replay.call_count, 1)
        self.assertFalse(storage_journal.pending())
        self.assertEqual([store.read_policy(key) for key in keys], [b'old', b'old'])

    def test_15_failed_local_derivative_does_not_publish_partial_files(self):
        """预览图生成失败时撤回原图和缩略图，图库索引不得发布半成品。"""
        from services import photo_images
        original = photo_images.write_generated
        def fail_preview(image, path, image_format=None, **options):
            if '/previews/' in path.replace('\\', '/'):
                raise OSError('disk full')
            return original(image, path, image_format, **options)
        from .helpers import make_test_png_bytes
        with mock.patch.object(photo_images, 'write_generated', side_effect=fail_preview):
            code, result = self.call_post('/upload', {'category': ['travel'], 'name': ['a.png']},
                                          file_data=make_test_png_bytes('red'))
        self.assertEqual(code, 400, result)
        self.assertEqual(self.gallery_json(), {})
        self.assertEqual([p for p in Path(self.temp_photos).rglob('*') if p.is_file()], [])

    def test_16_invalid_storage_config_preserves_local_upload_and_pending_task(self):
        """媒体配置无效时保留本地上传和待同步任务，修复后允许补传。"""
        with mock.patch.object(photos, 'DISABLE_MEDIA_SYNC', False):
            with mock.patch.object(media_store, 'get_store', side_effect=ValueError('missing credentials')):
                image = self.upload_png('travel', 'a.png', 'red')
            self.assertEqual(image['sync']['state'], 'pending')
            self.assertIsNone(media_jobs.pending()[0]['backend'])
            self.assertEqual(media_jobs.retry()['state'], 'complete')
            self.assertFalse(media_jobs.pending())
            self.assertIn(image['path'], self.mock_s3.buckets['pub-bucket'])


    def test_private_local_photos_survive_cleanup_and_reject_public_queue(self):
        from services import janitor
        key = 'photos/images/secret/retained.png'
        local_media.keep(key, b'PRIVATE')
        local_media.set_private([key])
        janitor.clean_unused_images()
        self.assertEqual(local_media.path(key).read_bytes(), b'PRIVATE')
        media_jobs.enqueue('upload', key)
        self.assertEqual(media_jobs.retry()['state'], 'pending')
        self.assertFalse(media_store.get_store().exists('public', key))

    def test_storage_mode_switch_and_worker_script_roundtrip(self):
        """未配桶可复制部署代码与构建命令；已配云存储支持一键切回纯本机并无损恢复原云存储。"""
        storage.write_json(self.root_path('_studio/tools/publish_config.json'), {})
        code, res = self.call_post('/api/storage/worker-setting', body={'name': 'WORKER_SCRIPT'})
        self.assertEqual(code, 200, res)
        self.assertIn('MAERS_SYNC_KV', res['value'])

        endpoint = 'https://s3.us-west-004.backblazeb2.com'
        b2_bucket = {
            'id': 'default', 'create': False,
            'bucket': {'provider': 'b2', 'endpoint_url': endpoint, 'bucket_name': 'pub-bucket',
                       'access_key_id': 'key1', 'secret_access_key': 'sec1'},
            'site': {'MEDIA_PUBLIC_BASE': 'https://pubimg.example.com'}
        }
        with (mock.patch.object(media_store, 'get_store', _REAL_GET_STORE),
              mock.patch('boto3.client', return_value=self.mock_s3)):
            code, saved = self.call_post('/api/storage/config', body=b2_bucket)
            self.assertEqual(code, 200, saved)
            self.mock_s3.put_object(Bucket='pub-bucket', Key='private/_maers/private-tokens/g_' + 'a'*32 + '.json', Body=b'{"hash":"abc"}')
            self.assertEqual(
                self.call_post('/api/storage/worker-setting', body={'name': 'CDN_PHOTO_HOST_RULE'})[1]['value'],
                '(http.host eq "pubimg.example.com")'
            )
            self.assertEqual(
                self.call_post('/api/storage/worker-setting', body={'name': 'CDN_PHOTO_REWRITE_EXPR'})[1]['value'],
                'concat("/file/pub-bucket", http.request.uri.path)'
            )

            outbox = Path(self.root_path('_studio/.local/media-outbox.json'))
            storage.write_json(outbox, [{'key': 'photos/images/t/a.png', 'action': 'upload'}])
            self.assertEqual(self.call_post('/api/storage/mode', body={'mode': 'local'})[0], 400)
            storage.write_json(outbox, [])

            code, local_view = self.call_post('/api/storage/mode', body={'mode': 'local'})
            self.assertEqual(code, 200, local_view)
            self.assertEqual(local_view['mode'], 'local')
            self.assertTrue(local_view['hasSavedCloud'])
            self.assertEqual(local_view['site'], {'MEDIA_PUBLIC_BASE': ''})
            local_token = Path(self.root_path('_studio/.local/media/private/_maers/private-tokens/g_'+'a'*32+'.json'))
            self.assertEqual(local_token.read_bytes(), b'{"hash":"abc"}')

            code, restored_view = self.call_post('/api/storage/mode', body={'mode': 'cloud'})
            self.assertEqual(code, 200, restored_view)
            self.assertEqual(restored_view['mode'], 'cloud')
            self.assertFalse(restored_view['hasSavedCloud'])
            self.assertEqual(restored_view['site'], b2_bucket['site'])
            self.assertEqual(restored_view['groups'][0]['bucket']['bucket_name'], 'pub-bucket')

    def test_custom_backup_location_and_external_import_validation(self):
        """支持指定项目外异盘目录保存备份，并可从外部目录校验 SHA-256 后导入恢复。"""
        import tempfile
        ext_root = tempfile.mkdtemp(prefix='maers_ext_backup_')
        self.addCleanup(lambda: __import__('shutil').rmtree(ext_root, ignore_errors=True))

        self.assertEqual(self.call_post('/api/admin/backup_location', body={'path': 'relative/dir'})[0], 400)
        self.assertEqual(self.call_post('/api/admin/backup_location', body={'path': self.root_path('data/backups')})[0], 400)

        target_dir = os.path.join(ext_root, 'vault')
        code, info = self.call_post('/api/admin/backup_location', body={'path': target_dir})
        self.assertEqual(code, 200, info)
        self.assertTrue(info['is_custom_dir'])
        self.add_node('ext-note', '异盘备份测试')
        self.cms('update', {'id': 'ext-note', 'data': {'content': 'EXTERNAL_BACKUP_BODY'}})

        code, created = self.call_post('/api/admin/backup', body={'scope': 'local'})
        self.assertEqual(code, 200, created)
        self.assertTrue(os.path.isfile(os.path.join(target_dir, created['id'], 'manifest.json')))

        code, reset = self.call_post('/api/admin/backup_location', body={'path': ''})
        self.assertEqual(code, 200, reset)
        self.assertFalse(reset['is_custom_dir'])
        self.assertEqual(reset['backups'], [])

        broken_dir = os.path.join(ext_root, 'broken', created['id'])
        os.makedirs(broken_dir, exist_ok=True)
        for item in Path(target_dir, created['id']).iterdir():
            data = b'corrupted' if item.name != 'manifest.json' else item.read_bytes()
            Path(broken_dir, item.name).write_bytes(data)
        self.assertEqual(self.call_post('/api/admin/import_backup', body={'path': broken_dir})[0], 400)
        self.assertEqual(self.call_get('/api/admin/recovery')[1]['backups'], [])

        self.cms('delete', {'id': 'ext-note'})
        code, imported = self.call_post('/api/admin/import_backup', body={'path': target_dir})
        self.assertEqual(code, 200, imported)
        self.assertEqual(imported['imported'], 1)
        imported_id = imported['ids'][0]
        self.assertEqual(self.call_post('/api/admin/verify_backup', body={'id': imported_id})[0], 200)
        self.assertEqual(self.call_post('/api/admin/restore_backup', body={'id': imported_id})[0], 200)
        restored = next(node for node in self.fetch_tree('games')['root'] if node['id'] == 'ext-note')
        self.assertEqual(restored['content'], 'EXTERNAL_BACKUP_BODY')
