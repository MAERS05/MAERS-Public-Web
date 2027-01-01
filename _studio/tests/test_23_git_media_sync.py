"""Git 提交和推送前的媒体云端同步门禁。"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools import check_media_sync


class Test23_GitMediaSync(unittest.TestCase):
    def write_index(self, root, name, data):
        path = Path(root, 'data', name + '.json')
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(data), encoding='utf-8')

    def test_no_outbox_allows_git(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(check_media_sync.check(directory), ("", 0))

    def test_pending_media_blocks_with_count_and_reason(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / check_media_sync.OUTBOX
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps([
                {"action": "ensure", "key": "photos/images/album/a.jpg", "deferred": True},
                {"action": "ensure", "key": "photos/thumbnails/album/a.webp", "deferred": True},
                {"action": "upload", "key": "photos/previews/album/a.avif"},
                {"action": "delete", "key": "audios/example.mp3"},
            ]), encoding="utf-8")
            message, code = check_media_sync.check(directory)
            self.assertEqual(code, 1)
            self.assertIn("4 个媒体文件尚未同步到云端存储", message)
            self.assertIn("待上传或核对 2 项", message)
            self.assertIn("照片原图 1 个、缩略图 1 个、预览图 1 个、其他媒体 1 个", message)
            self.assertIn("同步到云端存储", message)

    def test_invalid_outbox_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / check_media_sync.OUTBOX
            path.parent.mkdir(parents=True)
            path.write_text("{broken", encoding="utf-8")
            message, code = check_media_sync.check(directory)
            self.assertEqual(code, 1)
            self.assertIn("无法读取媒体待同步队列", message)

            path.write_text(json.dumps([{"action": [], "key": "photos/images/album/a.jpg"}]), encoding="utf-8")
            message, code = check_media_sync.check(directory)
            self.assertEqual(code, 1)
            self.assertIn("媒体待同步队列格式不正确", message)

    def test_empty_outbox_still_checks_private_album_groups_and_cleanup(self):
        with tempfile.TemporaryDirectory() as root:
            self.write_index(root, 'photos-data', {'album': [{'id': 'one'}, {'id': 'two'}]})
            categories = {'photos': [{'group': 'a', 'items': ['one', 'two']}, {'group': 'b', 'items': ['one']}]}
            self.write_index(root, 'resource-categories', categories)
            message, code = check_media_sync.check(root)
            self.assertEqual(code, 1)
            self.assertIn('照片 2 项', message)

            placements = {'one': {'groups': ['b', 'a']}, 'two': {'groups': ['a']}}
            self.write_index(root, 'private-gallery-photos', placements)
            self.assertEqual(check_media_sync.check(root), ("", 0))
            categories['photos'][1]['group'] = 'c'
            self.write_index(root, 'resource-categories', categories)
            self.assertIn('照片 1 项', check_media_sync.check(root)[0])
            self.write_index(root, 'resource-categories', {})
            self.assertIn('照片 2 项', check_media_sync.check(root)[0])
            self.write_index(root, 'private-gallery-photos', {'one': {'groups': [], 'cleanup': [{}]}})
            self.assertIn('照片 1 项', check_media_sync.check(root)[0])
            self.write_index(root, 'private-gallery-photos', {})
            self.assertEqual(check_media_sync.check(root), ("", 0))

    def test_local_audio_radio_and_video_require_matching_publication_records(self):
        with tempfile.TemporaryDirectory() as root:
            audio, radio, video = 'a' * 32, 'b' * 32, 'c' * 32
            track, episode, clip = f'audios/{audio}.wav', f'audios/{radio}.mp3', f'videos/{video}.mp4'
            self.write_index(root, 'musicdl-tracks', [{'id': 'local:' + audio, 'media': track}, {'id': 'online'}])
            self.write_index(root, 'radio', {'shows': [{'id': 'podcast:local:' + radio, 'source': 'local',
                                                       'episodes': [{'audioUrl': 'library/' + episode}]}]})
            self.write_index(root, 'music-data', [{'media': clip}, {'bvid': 'BV1xx411c7mD'}])
            message, code = check_media_sync.check(root)
            self.assertEqual(code, 1)
            self.assertIn('音频 2 项、视频 1 项', message)

            published = {key: {'scope': 'public', 'url': 'https://media.example/' + key} for key in (track, episode, clip)}
            self.write_index(root, 'av-storage', published)
            self.assertEqual(check_media_sync.check(root), ("", 0))
            self.write_index(root, 'resource-categories', {'video': [{'group': 'locked', 'items': [clip]}]})
            self.assertIn('视频 1 项', check_media_sync.check(root)[0])
            published[clip].update(scope='private', wrapped={'locked': {}})
            self.write_index(root, 'av-storage', published)
            self.assertEqual(check_media_sync.check(root), ("", 0))
            self.write_index(root, 'radio', {'shows': []})
            self.assertIn('音频 1 项', check_media_sync.check(root)[0])

    def test_staged_and_pushed_versions_require_the_synced_index(self):
        with tempfile.TemporaryDirectory() as root:
            def git(*args):
                result = subprocess.run(['git', *args], cwd=root, env=os.environ.copy(),
                                        capture_output=True, encoding='utf-8', errors='replace')
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout.strip()

            git('init', '-q')
            self.write_index(root, 'photos-data', {'album': [{'id': 'one'}]})
            self.write_index(root, 'resource-categories', {'photos': [{'group': 'a', 'items': ['one']}]})
            git('add', 'data')
            stale = git('write-tree')
            self.write_index(root, 'private-gallery-photos', {'one': {'groups': ['a']}})
            self.assertEqual(check_media_sync.check(root), ("", 0))
            self.assertIn('暂存区', check_media_sync.check(root, revisions=('',))[0])
            git('add', 'data')
            self.assertEqual(check_media_sync.check(root, revisions=('',)), ("", 0))
            synced = git('write-tree')
            self.assertEqual(check_media_sync.check(root, revisions=(synced,)), ("", 0))
            message, code = check_media_sync.check(root, revisions=(synced, stale))
            self.assertEqual(code, 1)
            self.assertIn('待推送版本 ' + stale[:12], message)


if __name__ == "__main__":
    unittest.main()
