"""私密管理回归：真实加密的内存编辑、图片迁移、密码组权限及回环鉴权。"""

import base64
import contextlib
import hashlib
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from unittest import mock

from botocore.exceptions import ReadTimeoutError

from .node_runtime import NodeTestCase
from .sandbox import SandboxTestCase, cms, photos, config
from services import local_media
from services import storage, media_store, data_safety, crypto_keyring
from services import private_session


@contextlib.contextmanager
def _private_http_server():
    """启动真实私密管理路由，并确保测试结束或失败后收回服务线程。"""
    import routes
    import server
    with mock.patch.object(server, 'routes', routes), mock.patch.object(server.Handler, 'log_message'), \
            server.LocalServer(0) as httpd:
        worker = threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        worker.start()
        try:
            yield httpd
        finally:
            httpd.shutdown()
            worker.join(timeout=2)


def _http_request(address, path, headers=None, method='GET', body=None):
    """发送单次回环请求并读完响应，始终关闭客户端连接。"""
    import http.client
    with contextlib.closing(http.client.HTTPConnection(*address, timeout=5)) as client:
        client.request(method, path, body=body, headers=headers or {})
        response = client.getresponse()
        return response.status, response.headers, response.read()


class Test13_PrivateAdmin(SandboxTestCase, NodeTestCase):
    """真实 AES-GCM 的后台内存编辑回归，所有文件和图片仅使用独立沙盒。"""

    def test_storage_pause_releases_data_lock_and_resumes_unfinished_files(self):
        from services import media_jobs
        from .helpers import make_test_png_bytes

        self.group_fixture(register_token=False)
        keys = [f'photos/images/gallery/pause-{number}.png' for number in (1, 2)]
        store = media_store.get_store()
        for key in keys:
            path = Path(photos.media_path(key))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(make_test_png_bytes('blue'))
            media_jobs.enqueue('ensure', key, deferred=True, store=store)

        entered, release = threading.Event(), threading.Event()
        written = []
        original = media_jobs._publish_draft

        def publish(store, scope, key, path):
            if key == keys[0]:
                entered.set()
                self.assertTrue(release.wait(timeout=5))
            original(store, scope, key, path)
            written.append(key)

        sync, pause = '/api/relay/publish-storage', '/api/studio/storage-pause'
        with _private_http_server() as httpd, mock.patch.object(media_jobs, '_publish_draft', side_effect=publish), \
                ThreadPoolExecutor(max_workers=1) as pool:
            request = partial(_http_request, httpd.server_address)
            post = {'Content-Type': 'application/json', 'Origin': f'http://127.0.0.1:{httpd.server_address[1]}'}
            auth = {**post, 'X-MAERS-Token': httpd.session_token}
            started = pool.submit(request, sync, auth, method='POST', body='{}')
            try:
                self.assertTrue(entered.wait(timeout=3))
                self.assertEqual(request(pause, post, method='POST', body='{}')[0], 403)
                with mock.patch.object(config, 'FRONTEND_ORIGINS', {'https://preview.example'}):
                    self.assertEqual(request(pause, {**auth, 'Origin': 'https://preview.example'}, method='POST', body='{}')[0], 403)
                self.assertEqual(request(sync, auth, method='POST', body='{}')[0], 409)
                for _ in range(2):
                    code, _, body = request(pause, auth, method='POST', body='{}')
                    self.assertEqual((code, json.loads(body)), (200, {'requested': True}))
                status = json.loads(request('/api/studio/status')[2])
                self.assertTrue(status['storageSync']['pauseRequested'])
                self.assertFalse(status['storagePaused'])
            finally:
                release.set()

            code, _, body = started.result(timeout=5)
            self.assertEqual(code, 200, json.loads(body))
            self.assertTrue(json.loads(body)['paused'])
            self.assertEqual(written, keys[:1])
            self.assertEqual([job['key'] for job in media_jobs.pending()], keys[1:])
            status = json.loads(request('/api/studio/status')[2])
            self.assertIsNone(status['storageSync'])
            self.assertTrue(status['storagePaused'])
            self.assertEqual(request('/api/crypto/admin-status', auth)[0], 200)

            code, _, body = request(sync, auth, method='POST', body='{}')
            self.assertEqual(code, 200, json.loads(body))
            self.assertEqual(json.loads(body)['images']['pending'], 0)
            self.assertEqual(written, keys)
            self.assertFalse(media_jobs.pending())
            self.assertFalse(json.loads(request('/api/studio/status')[2])['storagePaused'])

    def test_local_automatic_management_restores_all_groups_without_plaintext_on_disk(self):
        """本机登记后关闭会话可自动恢复全组，落盘只有用户保护后的密钥。"""
        from services import local_crypto_access
        root_raw = private_session.session_keys()['default']
        group_raw = base64.b64encode(os.urandom(32)).decode()
        identity = 'g_' + 'a' * 32
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        wrap = private_session.crypt('encrypt', [{'purpose': 'master-group-v1', 'group': identity, 'k': group_raw}])[0]
        ring = {'v': 1, 'dek_id': private_session.key_identity(root_raw), 'pw': slot, 'rc': slot,
                'master_only': True, 'groups': {identity: {
                    'v': 1, 'dek_id': private_session.key_identity(group_raw), 'name': '自动管理组',
                    'pw': slot, 'master_wrap': wrap}}}
        crypto_keyring.write_ring(ring)
        # 非 Windows 只替换系统保护边界，业务恢复仍执行真实 AES-GCM。
        guard = contextlib.nullcontext() if os.name == 'nt' else mock.patch.object(
            local_crypto_access, '_protect', side_effect=lambda data, decrypt=False: data[::-1])
        with guard:
            self.assertEqual(local_crypto_access.open_session()[0], 428)
            local_crypto_access.remember({'default': root_raw})
            stored = Path(local_crypto_access._path()).read_bytes()
            self.assertNotIn(root_raw.encode(), stored)
            self.assertNotIn(group_raw.encode(), stored)
            private_session.close({})
            code, result = local_crypto_access.open_session()
            self.assertEqual(code, 200)
            self.assertEqual(result['keys'], {'default': root_raw, identity: group_raw})
            self.assertTrue(private_session.group_unlocked(identity))
            with self.assertRaises(ValueError):
                local_crypto_access.remember({'default': group_raw})
            self.assertEqual(Path(local_crypto_access._path()).read_bytes(), stored)
            self.assertTrue(local_crypto_access.status()['enabled'])
            self.assertEqual(self.call_post('/api/crypto/local-access', body={'enabled': 'false'})[0], 400)
            self.assertFalse(local_crypto_access.configure({'enabled': False})['enabled'])
            self.assertNotIn('protected', self.load_json(local_crypto_access._path()))
            # 后续正常登录仍可管理，但不能把用户关闭的免密登记自动打开。
            private_session.start({'keys': result['keys'], 'remember': True})
            self.assertFalse(local_crypto_access.status()['enabled'])
            private_session.close({})
            code, disabled = local_crypto_access.open_session()
            self.assertEqual(code, 428)
            self.assertEqual(disabled['code'], 'local_password_required')
            self.assertFalse(private_session.active())
            with self.assertRaises(PermissionError):
                local_crypto_access.configure({'enabled': True})
            private_session.start({'keys': result['keys']})
            self.assertTrue(local_crypto_access.configure({'enabled': True})['enabled'])
            private_session.close({})
            self.assertEqual(local_crypto_access.open_session()[0], 200)
            private_session.close({})
            storage.write_json(local_crypto_access._path(), {'v': 1, 'protected': 'broken'})
            self.assertEqual(local_crypto_access.open_session()[0], 428)
            self.assertFalse(private_session.active())

    def test_malformed_media_cookie_is_denied(self):
        from http.cookies import CookieError, SimpleCookie
        with mock.patch.object(SimpleCookie, 'load', side_effect=CookieError('invalid cookie')):
            self.assertFalse(private_session.media_authorized('malformed'))

    def group_fixture(self, *, register_token=True):
        """为现行内容组准备真实密钥及访问令牌。"""
        raw=base64.b64encode(os.urandom(32)).decode()
        identity='g_'+'a'*32
        master=private_session.session_keys()['default']
        slot={'salt':'YQ==','iter':100000,'wrap':'enc:YQ==.Yg=='}
        base=crypto_keyring._load()
        wrap=private_session.crypt('encrypt',[{'purpose':'master-group-v1','group':identity,'k':raw}])[0]
        ring={**base,'groups':{identity:{'v':1,'name':'分享组','pw':slot,
                           'dek_id':private_session.key_identity(raw),'master_wrap':wrap}}}
        self.assertEqual(crypto_keyring.save({**ring,'_expected':crypto_keyring.revision(base)})[0],200)
        private_session.start({'keys':{'default':master,identity:raw}})
        if register_token:
            media_store.get_store().write_policy(f'_maers/private-tokens/{identity}.json',
                json.dumps({'hash':private_session.group_token_hash(identity)}).encode())
        return identity,ring,master,raw

    def setUp(self):
        private_session.close({})
        super().setUp()
        self.addCleanup(private_session.close, {})
        raw = base64.b64encode(os.urandom(32)).decode()
        slot = {'salt':'YQ==','iter':100000,'wrap':'enc:YQ==.Yg=='}
        crypto_keyring.write_ring({'v':1,'dek_id':private_session.key_identity(raw),'master_only':True,
                                   'pw':slot,'rc':slot,'groups':{}})
        private_session.start({'keys': {'default': raw}})
        self.enterContext(private_session.context())

    def test_cloud_category_drafts_merge_only_into_their_unlocked_group(self):
        import routes
        from services import space

        group, _, master, raw = self.group_fixture(register_token=False)
        photo = self.upload_png('album', 'online-edit.png', 'blue')
        original_tags = self.gallery_json()['album'][0]['tags']
        self.assertEqual(original_tags, ['暗', '冷', '蓝'])
        site = {'id': 'private-site', 'type': 'link', 'name': '网站', 'url': 'https://site.example/', 'tags': [], 'icon':'', 'content':''}
        storage.write_json(self.data_path('space-tree.json'), {'root': [site]})
        storage.write_json(self.data_path('resource-categories.json'), {
            scope: [{'id': category, 'title': '加密类别', 'cover': None, 'group': group, 'items': [identity]}]
            for scope, category, identity in (('photos', '1' * 32, photo['id']), ('space', '2' * 32, site['id']))
        })
        photo_draft = {'scope': 'photos', 'id': photo['id'], 'create': False, 'previous': {}, 'changes': {
            'id': photo['id'], 'tags': ['密文标签'], 'previousTags': original_tags,
            'name': '20240702_141530.png', 'previousName': photo['name'],
            'customMarkdown': '密文想法', 'previousMarkdown': '',
        }}
        site_draft = {'scope': 'space', 'id': site['id'], 'create': False,
                      'previous': {'name': site['name']}, 'changes': {'name': '密文网站'}}

        def seal(draft):
            return {'group': group, 'enc': private_session.crypt('encrypt', [draft], group)[0]}

        def merge(body, key):
            return routes.dispatch_post('/api/relay/cloud-resource', {
                '_relay_source': ['https://relay.example'], '_relay_key': [key],
            }, body, relay_secret='fixture')

        sealed = seal(photo_draft)
        private_session.start({'keys': {'default': master}})
        self.assertEqual(merge(sealed, 'photo-edit')[0], 403)
        private_session.start({'keys': {'default': master, group: raw}})
        self.assertEqual(merge(seal({**site_draft, 'id': 'not-in-group'}), 'wrong-member')[0], 409)
        self.assertEqual(merge(sealed, 'photo-edit'), (200, {'status': 'success'}))
        self.assertEqual(merge(sealed, 'photo-edit'), (200, {'status': 'success'}))
        self.assertEqual(merge(seal(site_draft), 'site-edit'), (200, {'status': 'success'}))
        stored_photo, = self.gallery_json()['album']
        self.assertEqual(stored_photo['name'], '20240702_141530.png')
        self.assertEqual((stored_photo['tags'], stored_photo['customMarkdown']), (['密文标签'], '密文想法'))
        self.assertEqual(space.bookmarks()['root'][0]['name'], '密文网站')
        self.assertNotIn('密文', Path(self.data_path('.relay-receipts.json')).read_text(encoding='utf-8'))

    def test_private_draft_endpoint_reveals_payload_only_for_unlocked_group(self):
        group, _, master, raw = self.group_fixture(register_token=False)
        draft = {'scope': 'photos', 'id': 'a' * 32, 'create': False, 'previous': {}, 'changes': {'tags': ['密文标签']}}
        sealed = {'group': group, 'enc': private_session.crypt('encrypt', [draft], group)[0]}
        private_session.start({'keys': {'default': master}})
        self.assertEqual(self.call_post('/api/crypto/private-draft', body=sealed)[0], 403)
        private_session.start({'keys': {'default': master, group: raw}})
        code, result = self.call_post('/api/crypto/private-draft', body=sealed)
        self.assertEqual(code, 200)
        self.assertEqual(result['draft'], draft)
        self.assertEqual(self.call_post('/api/crypto/private-draft', body={'enc': sealed['enc']})[0], 400)

    def test_admin_entry_requires_browser_session_even_when_backend_is_unlocked(self):
        with _private_http_server() as httpd:
            request = partial(_http_request, httpd.server_address)
            entry = '/api/crypto/admin-status'
            session = '/api/crypto/admin-session'
            auth = {'X-MAERS-Token': httpd.session_token}
            post = {**auth, 'Origin': f'http://127.0.0.1:{httpd.server_address[1]}', 'Content-Type': 'application/json'}
            self.assertEqual(request(entry)[0], 403)
            self.assertEqual(json.loads(request(entry, auth)[2]), {
                'configured': True, 'authorized': False,
            })
            code, headers, _ = request(session, post, method='POST', body='{"keys":{"default":"wrong"}}')
            self.assertEqual(code, 400)
            self.assertIsNone(headers.get('Set-Cookie'))

            code, headers, _ = request(session, post, method='POST', body=json.dumps({'keys': private_session.session_keys()}))
            self.assertEqual(code, 200)
            entry_cookie, = [value for value in headers.get_all('Set-Cookie') if value.startswith('maers_admin_entry=')]
            self.assertIn('HttpOnly; SameSite=Strict; Path=/api/crypto/admin-status', entry_cookie)
            browser = {**auth, 'Cookie': entry_cookie.split(';', 1)[0]}
            self.assertTrue(json.loads(request(entry, browser)[2])['authorized'])
            self.assertFalse(json.loads(request(entry, auth)[2])['authorized'])

            code, headers, _ = request(session + '/close', post, method='POST', body='{"lease":"different"}')
            self.assertEqual(code, 200)
            self.assertTrue(all(not value.startswith('maers_admin_entry=') for value in headers.get_all('Set-Cookie', [])))
            self.assertTrue(json.loads(request(entry, browser)[2])['authorized'])
            self.assertEqual(request(session + '/close', post, method='POST', body='{}')[0], 200)
            self.assertFalse(json.loads(request(entry, browser)[2])['authorized'])

    def test_published_admin_session_reopens_until_lock_or_password_revision(self):
        self.run_node_esm(r"""
            const { default: worker } = await import('./frontend/tooling/viewer-worker.mjs');
            const { sha256Hex } = await import('./frontend/src/lib/keyring-crypto.ts');
            const base = 'https://site.example';
            const proof = 'a'.repeat(64);
            let proofHash = await sha256Hex(proof);
            const env = {
              MUSIC_AUTH_SECRET: 's'.repeat(32),
              ASSETS: { fetch: async (url) => {
                assert.equal(url.pathname, '/gallery/protected.json');
                return Response.json({ master: { proofHash } });
              } },
            };
            const request = (method, headers) => worker.fetch(new Request(base + '/api/admin-entry', { method, headers }), env);
            assert.deepEqual(await (await request('GET')).json(), { authorized: false });
            const credentials = { Origin: base, 'X-MAERS-Admin-Proof': proof };
            assert.equal((await request('POST', { ...credentials, Origin: 'https://elsewhere.example' })).status, 403);
            assert.equal((await request('POST', { ...credentials, 'X-MAERS-Admin-Proof': 'b'.repeat(64) })).status, 401);
            const signed = await request('POST', credentials);
            assert.deepEqual(await signed.json(), { authorized: true });
            const cookie = signed.headers.get('Set-Cookie');
            assert.match(cookie, /HttpOnly; Secure; SameSite=Strict; Max-Age=86400/);
            const headers = { Cookie: cookie.split(';')[0] };
            assert.deepEqual(await (await request('GET', headers)).json(), { authorized: true });
            const locked = await request('DELETE', { ...headers, Origin: base });
            assert.match(locked.headers.get('Set-Cookie'), /Max-Age=0/);
            assert.deepEqual(await locked.json(), { authorized: false });
            proofHash = await sha256Hex('changed');
            assert.deepEqual(await (await request('GET', headers)).json(), { authorized: false });
            """, node_args=('--experimental-strip-types',))

    def test_browser_local_session_requires_a_fresh_launcher_ticket(self):
        import time
        from services import local_crypto_access

        root_raw = private_session.session_keys()['default']
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        crypto_keyring.write_ring({'v': 1, 'dek_id': private_session.key_identity(root_raw),
            'pw': slot, 'rc': slot, 'master_only': True, 'groups': {}})
        guard = contextlib.nullcontext() if os.name == 'nt' else mock.patch.object(
            local_crypto_access, '_protect', side_effect=lambda data, decrypt=False: data[::-1])
        with guard, _private_http_server() as httpd:
            request = partial(_http_request, httpd.server_address)
            auth = {'X-MAERS-Token': httpd.session_token}
            post = {**auth, 'Origin': f'http://127.0.0.1:{httpd.server_address[1]}', 'Content-Type': 'application/json'}
            entry = '/api/crypto/admin-status'
            endpoint = '/api/crypto/local-session'
            def redeem(ticket):
                return request(endpoint, post, method='POST', body=json.dumps({'ticket': ticket}))

            self.assertIsNone(local_crypto_access.issue_launcher_ticket())
            local_crypto_access.configure({'enabled': True})
            self.assertFalse(json.loads(request(entry, auth)[2])['authorized'])
            self.assertEqual(request(endpoint, post, method='POST', body='{}')[0], 400)
            code, headers, _ = redeem('a' * 43)
            self.assertEqual(code, 403)
            self.assertIsNone(headers.get('Set-Cookie'))

            ticket = local_crypto_access.issue_launcher_ticket()
            code, headers, body = redeem(ticket)
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(body), {'status': 'success'})
            cookie, = [value for value in headers.get_all('Set-Cookie') if value.startswith('maers_admin_entry=')]
            self.assertTrue(json.loads(request(entry, {**auth, 'Cookie': cookie.split(';', 1)[0]})[2])['authorized'])
            self.assertFalse(json.loads(request(entry, auth)[2])['authorized'])
            self.assertEqual(redeem(ticket)[0], 403)

            earlier = time.time() - 120
            with mock.patch.object(local_crypto_access.time, 'time', return_value=earlier):
                expired = local_crypto_access.issue_launcher_ticket()
            self.assertEqual(redeem(expired)[0], 403)
            pending = local_crypto_access.issue_launcher_ticket()
            local_crypto_access.configure({'enabled': False})
            self.assertIsNone(local_crypto_access.issue_launcher_ticket())
            self.assertEqual(redeem(pending)[0], 428)
