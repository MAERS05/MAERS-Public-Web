"""
本地管理后端入口：启动 HTTP 服务、托管静态文件、转交 routes 分发，并在启动时执行数据对齐。
"""

import http.server
import os
import json
import re
import urllib.parse
import sys
import subprocess
import importlib.util
import importlib.metadata
import secrets
import socket
import mimetypes
import threading
from services import category_covers, category_protection, douban_books, local_av, private_session, operation_status, resource_categories
from services.catalog_http import CatalogError

import config

# ================= 0. 依赖库自动检测与安装 =================
REQUIRED_PACKAGES = [
    ("Pillow", "PIL"),
    ("numpy", "numpy"),
    ("pillow-avif-plugin", "pillow_avif"),
    ("pillow-heif", "pillow_heif"),
    ("boto3", "boto3"),
]

def ensure_dependencies():
    """只安装已锁定的依赖；安装失败时停止启动，避免使用不确定的环境。"""
    if importlib.util.find_spec('pip') is None:
        subprocess.check_call([sys.executable, '-m', 'ensurepip'])
    from pip._vendor.packaging.requirements import Requirement

    requirements = os.path.join(config.BASE_DIR, 'requirements.txt')
    with open(requirements, encoding='utf-8') as source:
        pinned = [Requirement(line.strip()) for line in source
                  if line.strip() and not line.lstrip().startswith('#')]
    for requirement in pinned:
        if requirement.marker is not None and not requirement.marker.evaluate():
            continue
        try:
            installed = importlib.metadata.version(requirement.name)
        except importlib.metadata.PackageNotFoundError:
            installed = None
        if str(requirement.specifier) != f'=={installed}':
            print("  [ DEPS ] 📦 安装锁定版本依赖 | Installing pinned dependencies...")
            subprocess.check_call([sys.executable, '-m', 'pip', 'install', '-r', requirements])
            break
    for package, module in REQUIRED_PACKAGES:
        if importlib.util.find_spec(module) is None:
            raise RuntimeError(f'Missing dependency: {package}')

# 导入测试时不安装依赖、不改变工作目录；业务模块在正式启动时加载。
routes = None

# ================= 1. 根目录锚定逻辑 =================
current_dir = os.path.dirname(os.path.abspath(__file__))
project_root = os.path.dirname(current_dir)

# ================= 2. 配置 =================
PORT = config.PORT


class LocalServer(http.server.ThreadingHTTPServer):
    """每次启动生成独立令牌，仅在 IPv4 回环地址提供服务。"""

    daemon_threads = False

    def __init__(self, port=PORT, handler=None, *, starting=False):
        self.session_token = secrets.token_urlsafe(32)
        self._status_lock = threading.Lock()
        self._status = {'state': 'starting' if starting else 'ready', 'message': '正在启动', 'done': 0, 'total': 0}
        self._initializer = None
        self._draining = False
        super().__init__((config.HOST, port), handler or Handler)

    def status(self):
        with self._status_lock:
            status = {**self._status, 'draining': self._draining, 'active': operation_status.active_count()}
            status['storageSync'] = operation_status.running_progress(kind=operation_status.STORAGE_SYNC)
            if status['storageSync'] is not None:
                status['storageSync']['canPause'] = True
            status['storagePaused'] = operation_status.storage_paused()
            if status['active']:
                status['operation'] = operation_status.running_progress()
            if self._draining and status['state'] == 'ready':
                status.update(operation_status.running_progress())
            return status

    def startup_progress(self, done=0, total=0, message='正在恢复数据'):
        with self._status_lock:
            self._status.update(done=done, total=total, message=message)

    def initialize(self):
        """恢复期间只开放状态与退出接口，业务读取等待恢复完成。"""
        try:
            from services import cms, crypto_keyring, photos, storage
            storage.recover(progress=self.startup_progress)
            self.startup_progress(message='正在检查密钥环')
            crypto_keyring._load()
            self.startup_progress(message='正在检查图片索引')
            photos.prepare_gallery()
            self.startup_progress(message='正在检查作品索引')
            cms.validate_sources()
            with self._status_lock:
                self._status.update(state='ready', message='后台已就绪', done=0, total=0)
            print(f"  [ SERVER ] 🚀 后台已就绪 | Studio ready: http://localhost:{self.server_address[1]}")
        except Exception as error:
            print(f"  [ SERVER ] ❌ 数据恢复失败，保留日志待重试 | Startup recovery failed: {error}")
            with self._status_lock:
                self._status.update(state='error', message='数据恢复失败，请检查媒体连接及配置后重新启动')

    def start_initialization(self):
        self._initializer = threading.Thread(target=self.initialize)
        self._initializer.start()

    def request_shutdown(self):
        with self._status_lock:
            if self._draining:
                return
            self._draining = True
        def drain():
            operation_status.wait_for_idle()
            if self._initializer is not None:
                self._initializer.join()
            self.shutdown()
        threading.Thread(target=drain, daemon=True).start()

    def server_close(self):
        super().server_close()
        if self._initializer is not None:
            self._initializer.join()
        operation_status.wait_for_idle()

    @property
    def allowed_hosts(self):
        port = self.server_address[1]
        return {f'localhost:{port}', f'127.0.0.1:{port}'}

    @property
    def allowed_origins(self):
        return {f'http://{host}' for host in self.allowed_hosts} | config.FRONTEND_ORIGINS

# ================= 3. 请求处理 =================

def _is_private_static_path(path):
    """按 Windows 路径语义拒绝内部目录、隐藏文件、凭据及数据流别名。"""
    parts = [part.casefold().rstrip(' .') for part in path.replace('\\', '/').split('/') if part]
    if len(parts) >= 3 and parts[0] == 'photos' and parts[2] == category_covers.DIRECTORY:
        return True
    return any(not part or part.startswith('.') or ':' in part for part in parts) or bool(
        parts and (parts[0] == '_studio' or parts[-1] == 'media_config.json'))


class Handler(http.server.SimpleHTTPRequestHandler):

    timeout = 15

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=config.PROJECT_ROOT, **kwargs)

    def parse_request(self):
        if not super().parse_request():
            return False
        # Host 白名单阻止 DNS 重绑定；来源检查在静态文件和所有 API 分发前执行。
        hosts = self.headers.get_all('Host', [])
        if len(hosts) != 1 or hosts[0] not in self.server.allowed_hosts:
            self._reject(403, 'Untrusted Host')
            return False
        decoded_path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path).replace('\\', '/')
        try:
            target = os.path.normcase(os.path.realpath(self.translate_path(self.path)))
            root = os.path.normcase(os.path.realpath(self.directory))
            relative = os.path.relpath(target, root).replace('\\', '/')
            private = os.path.commonpath([root, target]) != root or _is_private_static_path(decoded_path)
            private = private or (relative != '.' and _is_private_static_path(relative))
        except (OSError, ValueError):
            private = True
        if private:
            self._reject(403, 'Private local file')
            return False
        origins = self.headers.get_all('Origin', [])
        if len(origins) > 1 or (origins and origins[0] not in self.server.allowed_origins):
            self._reject(403, 'Untrusted Origin')
            return False
        if not origins and self.headers.get('Sec-Fetch-Site') == 'cross-site':
            self._reject(403, 'Cross-site request denied')
            return False
        status = self.server.status()
        startup_path = urllib.parse.urlsplit(self.path).path in (
            '/api/studio/status', '/api/studio/shutdown', '/api/session')
        if not startup_path and (status['state'] != 'ready' or status['draining']):
            self._reject(503, status['message'], 'studio_unavailable')
            return False
        raw_scope = relative.split('/')[0].casefold()
        if self.command in ('GET', 'HEAD') and (raw_scope in (
                'data', 'photos', 'markdown', 'audio', 'audios', 'video', 'videos')
                or relative.casefold().startswith('frontend/dist/')):
            try:
                if resource_categories.protected_categories():
                    trusted = secrets.compare_digest(self.headers.get('X-MAERS-Token', ''), self.server.session_token)
                    with private_session.context(trusted):
                        if not private_session.active():
                            self._reject(404, 'Not found')
                            return False
            except (OSError, ValueError):
                self._reject(503, '无法读取类别保护设置')
                return False
        if routes is not None and relative.split('/')[0].casefold() in ('data', 'photos', 'markdown'):
            try:
                with routes.storage.LOCK:
                    routes.storage._recover_if_needed()
            except Exception:
                self._reject(503, 'Data recovery is pending; check Studio logs')
                return False
        return True


    def end_headers(self):
        origin = getattr(self, 'headers', {}).get('Origin')
        if origin in self.server.allowed_origins:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Access-Control-Allow-Credentials', 'true')
        self.send_header('Vary', 'Origin')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-MAERS-App', 'MAERS-Public-Web')
        self.send_header('X-MAERS-Backend', urllib.parse.quote(config.PROJECT_ROOT, safe=''))
        self.send_header('X-MAERS-Admin-Version', config.ADMIN_UI_VERSION)
        # 本机索引在编辑后即时刷新，浏览器应重新读取当前响应。
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)

        if parsed.path == '/api/studio/status':
            return self._send_json(200, self.server.status())
        if parsed.path == '/api/studio/operation':
            if not secrets.compare_digest(self.headers.get('X-MAERS-Token', ''), self.server.session_token):
                return self._reject(403, 'Invalid session token', 'invalid_session')
            state = operation_status.snapshot(query.get('id', [''])[0])
            return self._send_json(200 if state else 404, state or {'error': '任务尚未开始'})

        if parsed.path == '/api/session':
            # 自定义请求头使跨源读取必须经过预检；令牌不写入文件或 URL。
            if self.headers.get('X-MAERS-Client') != 'studio':
                return self._reject(403, 'Session client header required')
            return self._send_json(200, {'token': self.server.session_token})

        if parsed.path == '/':
            return self._send_json(200, {'app': 'MAERS Backend', 'frontend': False,
                                         'status': '/api/studio/status'})

        private = private_session
        trusted = secrets.compare_digest(self.headers.get('X-MAERS-Token', ''), self.server.session_token)
        if parsed.path.startswith(('/api/storage/', '/api/tmdb/', '/api/catalog/', '/api/cms/document', '/api/space/')) and not trusted:
            return self._reject(403, 'Invalid session token', 'invalid_session')
        if parsed.path in ('/api/crypto/keyring', '/api/crypto/admin-status') and not trusted:
            return self._reject(403, 'Invalid session token', 'invalid_session')
        if parsed.path in ('/api/cms/fetch', '/api/cms/tag_catalog'):
            try:
                if resource_categories.protected_categories():
                    with private.context(trusted):
                        if not private.active():
                            return self._reject(403, '请先验证主密码', 'private_admin_required')
            except (OSError, ValueError):
                return self._reject(503, '无法读取类别保护设置')
        if parsed.path in ('/api/library/resource-category-cover', '/api/private/media/_category-cover'):
            try:
                name = query.get('name', [''])[0]
                protected = any(category['cover'] == name for category in resource_categories.protected_categories())
                admin_cover = parsed.path.startswith('/api/private/') and private.media_authorized(self.headers.get('Cookie'))
                if protected and not admin_cover:
                    return self._reject(404, '类别封面不存在')
                return self._send_bytes('image/webp', resource_categories.read_cover(name))
            except (OSError, ValueError):
                return self._reject(404, '类别封面不存在')
        if parsed.path.startswith('/api/private/media/'):
            key = urllib.parse.unquote(parsed.path[len('/api/private/media/'):])
            if key == '_category-preview':
                if not private.media_authorized(self.headers.get('Cookie')):
                    return self._reject(403, 'Private media authorization required')
                return self._send_json(200, {'authorized': True})
            return self._reject(404, 'Private media is not available')
        try:
            if parsed.path.startswith('/api/library/musicdl/') or parsed.path.startswith('/api/library/radio/'):
                scope = 'music' if '/musicdl/' in parsed.path else 'radio'
                with private.context(trusted):
                    if not category_protection.permit_library_item(
                            scope, query.get('id', [''])[0], self.headers.get('X-MAERS-Category-Proof')):
                        return self._reject(404, 'Not found')
            if parsed.path == '/api/library/douban/cover':
                return self._send_bytes(*douban_books.cover_image(query.get('url', [''])[0]))
            with private.context(trusted):
                if trusted:
                    private.require_ready(parsed.path)
                code, data = routes.dispatch_get(parsed.path, query)
                if data is not None:
                    if parsed.path == '/api/crypto/admin-status' and code == 200:
                        data = {**data, 'authorized': private.entry_authorized(self.headers.get('Cookie'))}
                    return self._send_json(code, data)
        except ConnectionError:
            self.close_connection = True
            return
        except CatalogError as error:
            return self._send_json(error.status, {'error': str(error)})
        except PermissionError:
            return self._reject(403, '请先验证主密码', 'private_admin_required')
        except (ValueError, OSError):
            return self._reject(503, '私密内容读取失败，请检查主密码或恢复备份')

        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)

        if self.headers.get('Origin') not in self.server.allowed_origins:
            return self._reject(403, 'Trusted Origin required')
        token = self.headers.get('X-MAERS-Token', '')
        if not secrets.compare_digest(token.encode('utf-8'), self.server.session_token.encode('ascii')):
            return self._reject(403, 'Invalid session token', 'invalid_session')
        if (parsed.path.rstrip('/') == '/api/catalog/resource-favorites' and
                urllib.parse.urlsplit(self.headers['Origin']).hostname not in ('127.0.0.1', 'localhost', '::1')):
            return self._reject(403, '收藏只能在本机观看端修改', 'local_studio_required')

        is_upload = parsed.path.rstrip('/') == '/upload'
        is_local_media = parsed.path.rstrip('/') == local_av.UPLOAD_PATH
        if is_local_media and self.headers.get_content_type() != 'application/octet-stream':
            return self._reject(415, 'Content-Type must be application/octet-stream')
        if not is_upload and not is_local_media and self.headers.get_content_type() != 'application/json':
            return self._reject(415, 'Content-Type must be application/json')
        if self.headers.get('Transfer-Encoding') is not None:
            return self._reject(400, 'Transfer-Encoding is not supported')
        lengths = self.headers.get_all('Content-Length', [])
        if not lengths:
            return self._reject(411, 'Content-Length required')
        if len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit():
            return self._reject(400, 'Invalid Content-Length')
        try:
            length = int(lengths[0])
        except (ValueError, OverflowError):
            return self._reject(400, 'Invalid Content-Length')
        if is_local_media:
            return self._receive_local_media(length)
        try:
            raw = self.rfile.read(length)
        except (ValueError, OverflowError):
            return self._reject(400, 'Invalid Content-Length')
        except (TimeoutError, socket.timeout):
            return self._reject(408, 'Request body timeout')
        if len(raw) != length:
            return self._reject(400, 'Incomplete request body')

        body_data = {}
        file_data = None
        if is_upload:
            if not raw:
                return self._reject(400, 'Empty upload')
            file_data = raw
        else:
            try:
                body_data = json.loads(raw)
            except (ValueError, UnicodeDecodeError, RecursionError):
                return self._reject(400, 'Invalid JSON body')
            if not isinstance(body_data, (dict, list)):
                return self._reject(400, 'JSON body must be an object or array')

        if parsed.path == '/api/studio/shutdown':
            self._send_json(200, {'status': 'draining'})
            self.server.request_shutdown()
            return
        if parsed.path == '/api/studio/storage-pause':
            if urllib.parse.urlsplit(self.headers['Origin']).hostname not in ('127.0.0.1', 'localhost', '::1'):
                return self._reject(403, 'Local studio origin required')
            return self._send_json(200, {'requested': operation_status.request_storage_pause()})

        try:
            kind = operation_status.STORAGE_SYNC if parsed.path.rstrip('/') == '/api/relay/publish-storage' else None
            identity = operation_status.start(query.get('_operation', [None])[0], kind=kind)
        except ValueError as error:
            return self._reject(409, str(error))
        try:
            with operation_status.bind(identity), private_session.context():
                operation_status.update('正在处理图片' if is_upload else '正在处理')
                code, data = routes.dispatch_post(parsed.path, query, body_data, file_data,
                                                  relay_secret=self.headers.get('X-MAERS-Relay-Key'))
                operation_status.finish(identity, code < 400, paused=isinstance(data, dict) and data.get('paused') is True)
                self._send_json(code, data)
            
        except ConnectionError:
            self.close_connection = True
        except Exception as e:
            print(f"  [ SERVER ] ❌ 请求处理异常 | Request error: {e}")
            import traceback
            traceback.print_exc()
            self._send_json(500, {'error': 'Internal server error'})
        finally:
            if operation_status.snapshot(identity)['state'] == 'running':
                operation_status.finish(identity, False)

    def _receive_local_media(self, length):
        identity = operation_status.start()
        success = False
        try:
            with operation_status.bind(identity), private_session.context():
                private_session.require_ready(local_av.UPLOAD_PATH)
                operation_status.update('正在接收媒体文件')
                result = local_av.receive(self.rfile, length)
            success = True
            self._send_json(200, result)
        except PermissionError as error:
            self._reject(403, str(error), 'private_admin_required')
        except ValueError as error:
            self._reject(400, str(error))
        except TimeoutError:
            self._reject(408, '媒体文件上传超时')
        except ConnectionError:
            self.close_connection = True
        except OSError:
            self._reject(500, '无法保存媒体文件，请检查目录和磁盘空间')
        finally:
            operation_status.finish(identity, success)

    def do_OPTIONS(self):
        if self.headers.get('Origin') not in self.server.allowed_origins:
            return self._reject(403, 'Trusted Origin required')
        if self.headers.get('Access-Control-Request-Method') not in ('GET', 'POST'):
            return self._reject(405, 'Method not allowed')
        requested = {value.strip().lower() for value in
                     self.headers.get('Access-Control-Request-Headers', '').split(',') if value.strip()}
        if not requested <= {'content-type', 'x-maers-token', 'x-maers-client', 'x-maers-relay-key'}:
            return self._reject(403, 'Request headers not allowed')
        self.send_response(204)
        self.send_header('Access-Control-Allow-Methods', 'GET, POST')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-MAERS-Token, X-MAERS-Client, X-MAERS-Relay-Key')
        self.send_header('Content-Length', '0')
        self.end_headers()

    # --- 辅助方法 ---

    def log_message(self, format, *args):
        """标准错误流失效时静默忽略日志输出，防止父进程退出后断管中断 HTTP 响应。"""
        try:
            super().log_message(format, *args)
        except OSError:
            pass

    def _reject(self, code, message, error_code=None):
        # 拒绝请求时不继续读取请求体，也不复用可能仍有未读数据的连接。
        self.close_connection = True
        data = {'error': message}
        if error_code:
            data['code'] = error_code
        self._send_json(code, data)

    def _send_json(self, code, data):
        private = private_session
        payload = json.dumps(data).encode('utf-8')
        if code >= 400 and self.command == 'POST' and isinstance(data, dict):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path.rstrip('/') == '/api/relay/cloud-resource':
                key = urllib.parse.parse_qs(parsed.query).get('_relay_key', [''])[0]
                if not re.fullmatch(r'sync_request_[a-zA-Z0-9_-]{1,80}', key):
                    key = '-'
                message = str(data.get('error') or '合并失败')
                for header in ('X-MAERS-Relay-Key', 'X-MAERS-Token', 'Cookie'):
                    if secret := self.headers.get(header):
                        message = message.replace(secret, '[已隐藏]')
                message = re.sub(r'enc:[A-Za-z0-9+/=.]+', '[已隐藏]', message)
                self.log_message('云端草稿合并失败 %s HTTP %d %s', key, code, ' '.join(message.split())[:500])
        self.send_response(code)
        if private and code == 200:
            path = urllib.parse.urlsplit(self.path).path
            if path in ('/api/crypto/admin-session', '/api/crypto/local-session'):
                self.send_header('Set-Cookie', private.entry_cookie_header())
            if path in ('/api/crypto/admin-session', '/api/crypto/admin-session/close', '/api/crypto/local-session'):
                self.send_header('Set-Cookie', private.cookie_header())
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(payload)

    def _send_bytes(self, content_type, content):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(content)

if __name__ == '__main__':
    studio_log_path = os.environ.get('MAERS_STUDIO_LOG', '').strip()
    if studio_log_path:
        os.makedirs(os.path.dirname(studio_log_path), exist_ok=True)
        log_stream = open(studio_log_path, 'a', encoding='utf-8', buffering=1, errors='replace')
        sys.stdout = log_stream
        sys.stderr = log_stream
    else:
        if sys.stdout is None:
            sys.stdout = open(os.devnull, 'w', encoding='utf-8')
        elif hasattr(sys.stdout, 'reconfigure'):
            try:
                sys.stdout.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
        if sys.stderr is None:
            sys.stderr = open(os.devnull, 'w', encoding='utf-8')
        elif hasattr(sys.stderr, 'reconfigure'):
            try:
                sys.stderr.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass

    ensure_dependencies()
    import routes
    from services import storage_journal
    with storage_journal.process_lock():
        try:
            with LocalServer(starting=True) as httpd:
                httpd.start_initialization()
                httpd.serve_forever()
        except KeyboardInterrupt:
            pass
