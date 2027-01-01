"""真实回环 HTTP 回归：来源、令牌、预检、请求体边界与沙盒写入。"""

import http.client
import json
import socket
import threading
from pathlib import Path
from unittest import mock

from .sandbox import SandboxTestCase, config, photos, routes
from services import operation_status
import server


class QuietHandler(server.Handler):
    """测试期间关闭访问日志，保留服务行为。"""

    def log_message(self, *_args):
        pass


class Test10_HttpSecurity(SandboxTestCase):
    def setUp(self):
        super().setUp()
        self.router = mock.Mock()
        self.router.dispatch_post.return_value = (200, {'success': True})
        self.router.dispatch_get.return_value = (404, None)
        patcher = mock.patch.object(server, 'routes', self.router)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.httpd = server.LocalServer(0, QuietHandler)
        self.thread = threading.Thread(target=self.httpd.serve_forever,
                                       kwargs={'poll_interval': 0.01}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)
        self.host = f'127.0.0.1:{self.httpd.server_address[1]}'
        self.origin = f'http://{self.host}'
        self.auth = {'Host': self.host, 'Origin': self.origin,
                     'X-MAERS-Token': self.httpd.session_token,
                     'Content-Type': 'application/json'}

    def stop_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)

    def request(self, method, path, body=b'', headers=None):
        """不隐式补请求头，便于测试缺失或重复的 Content-Length。"""
        with socket.create_connection(self.httpd.server_address, timeout=3) as connection:
            # 头部和测试 body 一次发送，避免服务提前拒绝与客户端二次发送形成竞态。
            wire = f'{method} {path} HTTP/1.1\r\n'
            pairs = headers.items() if isinstance(headers, dict) else headers
            for key, value in pairs or [('Host', self.host)]:
                wire += f'{key}: {value}\r\n'
            connection.sendall((wire + '\r\n').encode('ascii') + body)
            response = http.client.HTTPResponse(connection, method=method)
            response.begin()
            return response.status, dict(response.getheaders()), response.read()

    def post(self, path='/api/admin/site-settings', body=b'{}', overrides=None):
        headers = {**self.auth, 'Content-Length': str(len(body)), **(overrides or {})}
        headers = {key: value for key, value in headers.items() if value is not None}
        return self.request('POST', path, body, headers)

    def test_relay_failure_log_contains_the_reason_without_secrets_or_payload(self):
        key = 'sync_request_12345678-1234-4234-8234-123456789abc'
        self.router.dispatch_post.return_value = (400, {'error': '格式错误\nsecret-key enc:QQ==.QQ=='})
        with mock.patch.object(QuietHandler, 'log_message') as log:
            code, _, _ = self.post('/api/relay/cloud-resource?_relay_key=' + key, b'{"data":"secret-body"}',
                                   {'X-MAERS-Relay-Key': 'secret-key'})
        self.assertEqual(code, 400)
        messages = [call.args[0] % call.args[1:] for call in log.call_args_list]
        detail, = [line for line in messages if '格式错误' in line]
        self.assertIn(key, detail)
        self.assertIn('HTTP 400', detail)
        for secret in ('secret-key', 'secret-body', 'enc:', '\n'):
            self.assertNotIn(secret, detail)

    def test_09_full_keyring_requires_local_session(self):
        """本机完整密钥环接口禁止匿名及伪造会话读取。"""
        for headers in ({}, {'X-MAERS-Token': 'invalid'}):
            self.assertEqual(self.request('GET', '/api/crypto/keyring', headers={'Host': self.host, **headers})[0], 403)
        with mock.patch.object(server, 'routes', routes):
            code, _, _ = self.request('GET', '/api/crypto/keyring', headers=self.auth)
            self.assertEqual(code, 200)

    def test_storage_config_requires_local_session_and_hides_credentials(self):
        from services import media_settings
        path='/api/storage/config'
        viewed={'groups':[{'id':'default'},{'id':'archive'}]}
        with (mock.patch.object(server,'routes',routes),mock.patch.object(media_settings,'read',return_value=viewed)):
            self.assertEqual(self.request('GET',path)[0],403)
            status,_,data=self.request('GET',path,headers=self.auth)
        self.assertEqual(status,200)
        self.assertEqual(json.loads(data),viewed)

    def test_storage_settings_require_local_session_and_origin(self):
        """桶配置和显式复制凭据都经过本机会话鉴权。"""
        from services import media_settings
        for path in ('/api/storage/config', '/api/storage/config/'):
            self.assertEqual(self.request('GET', path)[0], 403)
        path = '/api/storage/worker-setting'
        body = b'{"name":"MEDIA_S3"}'
        self.assertEqual(self.post(path, body, {'X-MAERS-Token': 'invalid'})[0], 403)
        self.assertEqual(self.post(path, body, {'Origin': 'https://untrusted.example'})[0], 403)
        with (mock.patch.object(server, 'routes', routes),
              mock.patch.object(media_settings, 'worker_setting', return_value='fixture-value')):
            code, headers, data = self.post(path, body)
        self.assertEqual(code, 200)
        self.assertIn('no-store', headers['Cache-Control'])
        self.assertEqual(json.loads(data), {'value': 'fixture-value'})

    def test_01_loopback_and_per_start_token(self):
        """监听仅限回环；每个服务实例生成新令牌。"""
        self.assertEqual(self.httpd.server_address[0], '127.0.0.1')
        with server.LocalServer(0, QuietHandler) as other:
            self.assertNotEqual(self.httpd.session_token, other.session_token)
        self.assertGreaterEqual(len(self.httpd.session_token), 40)

    def test_startup_blocks_business_reads_and_serves_recovery_progress(self):
        """恢复期不暴露业务文件，但启动器可读取真实恢复进度。"""
        with self.httpd._status_lock:
            self.httpd._status.update(state='starting')
        self.httpd.startup_progress(3, 14, '正在恢复图片权限与文件')
        code, _, body = self.request('GET', '/api/studio/status')
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body)['done'], 3)
        self.assertEqual(self.request('GET', '/api/cms/fetch?module=games')[0], 503)
        self.assertEqual(self.post()[0], 503)

    def test_startup_reuses_matching_gallery_after_upload(self):
        self.upload_png('album', 'first.png', 'blue')
        self.upload_png('album', 'second.png', 'red')
        with mock.patch.object(photos._gallery, '_replace_cache') as replace:
            self.httpd.initialize()
        self.assertEqual(self.httpd.status()['state'], 'ready')
        replace.assert_not_called()

    def test_shutdown_waits_for_operation_and_progress_bypasses_storage_lock(self):
        """换组占有写锁时进度可读取，关窗退出会等待写入结束。"""
        identity = operation_status.start()
        try:
            with operation_status.bind(identity):
                operation_status.update('正在更新图片访问权限', 2, 14)
            path = '/api/studio/operation?id=' + identity
            self.assertEqual(self.request('GET', path)[0], 403)
            with routes.storage.LOCK:
                code, _, body = self.request('GET', path, headers=self.auth)
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(body)['done'], 2)
            self.assertEqual(self.post('/api/studio/shutdown')[0], 200)
            self.assertTrue(self.thread.is_alive())
            self.assertTrue(self.httpd.status()['draining'])
            self.assertEqual(self.post()[0], 503)
        finally:
            operation_status.finish(identity, True)
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())

    def test_11_private_recovery_and_credentials_are_never_static_files(self):
        """同源 GET/HEAD 也拒绝私有文件及 Windows 大小写、尾点、数据流和路径别名。"""
        root = Path(self.temp_root)
        for name in ('_studio/tools/media_config.json', '_studio/tools/source-settings.json',
                     '_studio/server.py', 'public/media_config.json', '.git/config'):
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('FAKE_PRIVATE_MARKER', encoding='utf-8')
        (root / 'index.html').write_text('PUBLIC_PAGE', encoding='utf-8')
        for path in ('/_studio/.local/backups/test/manifest.json',
                     '/_studio/%2elocal/media/private/a.png', '/.git/config',
                     '/_studio/tools/media_config.json', '/_studio/tools/source-settings.json',
                     '/_STUDIO/TOOLS/MEDIA_CONFIG.JSON', '/_sTuDiO/tools/SOurce-SettINGs.JsOn',
                     '/%5fstudio/tools/%6dedia_config.json', '/_studio/server.py',
                     '/_studio./tools/media_config.json.', '/_studio%20/tools/media_config.json%20',
                     '/_studio/tools/media_config.json::$DATA', '/_studio%5ctools%5cMEDIA_CONFIG.JSON',
                     '/public/MEDIA_CONFIG.JSON', '/public/MeDiA_CoNfIg.JsOn.',
                     '/public/media_config.json::$DATA'):
            for method in ('GET', 'HEAD'):
                with self.subTest(path=path, method=method):
                    code, headers, body = self.request(method, path, headers={'Host': self.host})
                    self.assertEqual(code, 403)
                    self.assertNotIn(b'FAKE_PRIVATE_MARKER', body)
        # 最终目标仍受保护，不能通过路径转换或链接别名绕过请求路径检查。
        for target in (root / '_studio/tools/media_config.json', root.parent / 'outside.json'):
            with mock.patch.object(QuietHandler, 'translate_path', return_value=str(target)):
                for method in ('GET', 'HEAD'):
                    self.assertEqual(self.request(method, '/public-alias.json')[0], 403)
        code, _, body = self.request('GET', '/index.html')
        self.assertEqual((code, body), (200, b'PUBLIC_PAGE'))

    def test_02_session_bootstrap_and_dns_rebinding_guard(self):
        """合法页面读取令牌；恶意来源、空来源、重绑定 Host 无法读取。"""
        headers = {'Host': self.host, 'X-MAERS-Client': 'studio'}
        code, response_headers, body = self.request('GET', '/api/session', headers=headers)
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body)['token'], self.httpd.session_token)
        self.assertIn('no-store', response_headers['Cache-Control'])
        self.assertEqual(response_headers['X-Content-Type-Options'], 'nosniff')
        self.assertNotIn('Access-Control-Allow-Origin', response_headers)
        cases = [
            {'Origin': 'https://evil.example'}, {'Origin': 'null'},
            {'Origin': 'http://localhost:1'}, {'Host': 'evil.example'},
            {'Sec-Fetch-Site': 'cross-site'}, {'X-MAERS-Client': ''},
        ]
        for extra in cases:
            with self.subTest(extra=extra):
                code, response_headers, body = self.request('GET', '/api/session', headers={**headers, **extra})
                self.assertEqual(code, 403)
                self.assertNotIn(self.httpd.session_token.encode(), body)
                self.assertNotIn('Access-Control-Allow-Origin', response_headers)
        # HEAD 静态读取同样经过 Host 校验。
        self.assertEqual(self.request('HEAD', '/manifest.json', headers={'Host': 'evil.example'})[0], 403)

    def test_03_write_routes_require_origin_and_token(self):
        """上传、落盘、清理和外部编辑器入口统一拒绝未授权请求。"""
        paths = ['/upload', '/upload/', '/delete', '/reorder', '/api/admin/clean_data',
                 '/api/admin/site-settings', '/api/photos/register', '/api/crypto/keyring', '/api/crypto/local-session',
                 '/api/crypto/local-access',
                 '/api/cms/node?module=games&action=delete']
        for path in paths:
            for extra in ({'X-MAERS-Token': None}, {'X-MAERS-Token': 'wrong'},
                          {'Origin': None}, {'Origin': 'null'}, {'Origin': 'https://evil.example'}):
                with self.subTest(path=path, extra=extra):
                    self.assertEqual(self.post(path, overrides=extra)[0], 403)
        self.router.dispatch_post.assert_not_called()

    def test_resource_favorites_can_only_be_changed_from_local_origin(self):
        path = '/api/catalog/resource-favorites'
        photo = self.upload_png('album', 'favorite.png', 'blue')
        body = json.dumps({'scope': 'photos', 'id': photo['id'], 'saved': True}).encode()
        with mock.patch.object(config, 'FRONTEND_ORIGINS', {'https://preview.example'}):
            self.assertEqual(self.post(path, body, {'Origin': 'https://preview.example'})[0], 403)
            self.router.dispatch_post.assert_not_called()
            with mock.patch.object(server, 'routes', routes):
                code, _, data = self.post(path, body)
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(data), {'favorites': {'photos': [photo['id']]}})
                code, _, data = self.request('GET', path, headers=self.auth)
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(data), {'favorites': {'photos': [photo['id']]}})

    def test_04_cors_preflight_is_limited_to_local_origins(self):
        """localhost 和 127.0.0.1 可互访；任意网站和未允许的请求头不可预检。"""
        origin = f'http://localhost:{self.httpd.server_address[1]}'
        headers = {'Host': self.host, 'Origin': origin,
                   'Access-Control-Request-Method': 'POST',
                   'Access-Control-Request-Headers': 'content-type, x-maers-token'}
        code, response_headers, _ = self.request('OPTIONS', '/api/admin/site-settings', headers=headers)
        self.assertEqual(code, 204)
        self.assertEqual(response_headers['Access-Control-Allow-Origin'], origin)
        for extra, expected in (({'Origin': 'https://evil.example'}, 403),
                                ({'Access-Control-Request-Method': 'DELETE'}, 405),
                                ({'Access-Control-Request-Headers': 'x-untrusted'}, 403)):
            self.assertEqual(self.request('OPTIONS', '/api/admin/site-settings', headers={**headers, **extra})[0], expected)
        self.assertEqual(self.post(overrides={'Origin': origin})[0], 200)

    def test_05_invalid_json_and_content_type_do_not_dispatch(self):
        """text/plain 简单请求、损坏 JSON、空 body 和标量均不会进入业务层。"""
        for content_type in ('text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', None):
            self.assertEqual(self.post(overrides={'Content-Type': content_type})[0], 415)
        for body in (b'{broken', b'', b'null', b'42', b'"text"', b'\xff'):
            self.assertEqual(self.post(body=body)[0], 400)
        self.router.dispatch_post.assert_not_called()
        self.assertEqual(self.post(body=b'[]', overrides={'Content-Type': 'application/json; charset=utf-8'})[0], 200)
        self.assertEqual(self.router.dispatch_post.call_args.args[2], [])

    def test_06_content_length_validation(self):
        """校验 HTTP 请求长度，接受前置零与超过原大小阈值的有效正文。"""
        for value, expected in ((None, 411), ('-1', 400), ('abc', 400), ('1, 1', 400), ('9' * 30, 400)):
            headers = {**self.auth}
            if value is not None:
                headers['Content-Length'] = value
            self.assertEqual(self.request('POST', '/api/admin/site-settings', headers=headers)[0], expected)
        duplicate = list(self.auth.items()) + [('Content-Length', '2'), ('Content-Length', '2')]
        self.assertEqual(self.request('POST', '/api/admin/site-settings', headers=duplicate)[0], 400)
        self.assertEqual(self.post(overrides={'Transfer-Encoding': 'chunked'})[0], 400)
        self.router.dispatch_post.assert_not_called()
        self.assertEqual(self.post('/upload/', b'abcd', {'Content-Type': 'image/png',
                                                        'Content-Length': '0' * 24 + '4'})[0], 200)
        self.assertEqual(self.router.dispatch_post.call_args.args[3], b'abcd')
        body = b'["' + b'a' * (16 * 1024 * 1024) + b'"]'
        self.assertEqual(self.post(body=body)[0], 200)

    def test_07_truncated_body_rejected(self):
        """客户端提前关闭写端时，不把不完整 JSON 当作成功请求。"""
        with socket.create_connection(self.httpd.server_address, timeout=3) as client:
            headers = {**self.auth, 'Content-Length': '10'}
            wire = 'POST /api/admin/site-settings HTTP/1.1\r\n'
            wire += ''.join(f'{key}: {value}\r\n' for key, value in headers.items())
            client.sendall((wire + '\r\n{}').encode())
            client.shutdown(socket.SHUT_WR)
            response = http.client.HTTPResponse(client)
            response.begin()
            self.assertEqual(response.status, 400)
            response.read()
        self.router.dispatch_post.assert_not_called()

    def test_08_authenticated_real_route_writes_only_sandbox(self):
        """真实 HTTP 鉴权通过后，站点配置写入临时目录。"""
        self.router.dispatch_post.side_effect = routes.dispatch_post
        settings = {'name': '测试站点'}
        code, _, _ = self.post(body=json.dumps(settings).encode())
        self.assertEqual(code, 200)
        self.assertEqual(self.load_json(self.data_path('site-settings.json'))['name'], settings['name'])

    def test_09_expired_session_never_reaches_dispatch(self):
        """服务换令牌时返回明确错误码，允许客户端安全刷新后重试。"""
        self.httpd.session_token = 'new-session'
        code, _, body = self.post()
        self.assertEqual(code, 403)
        self.assertEqual(json.loads(body)['code'], 'invalid_session')
        self.router.dispatch_post.assert_not_called()
        self.assertEqual(self.post(overrides={'X-MAERS-Token': 'new-session'})[0], 200)

    def test_10_dependency_install_uses_lockfile(self):
        """依赖缺失时只按 requirements 安装，失败不能静默继续启动。"""
        with mock.patch.object(server.importlib.metadata, 'version', return_value='missing'), \
                mock.patch.object(server.subprocess, 'check_call') as install:
            server.ensure_dependencies()
            self.assertEqual(install.call_args.args[0][-2], '-r')
            self.assertTrue(install.call_args.args[0][-1].endswith('requirements.txt'))
            install.side_effect = RuntimeError('install failed')
            with self.assertRaises(RuntimeError):
                server.ensure_dependencies()
