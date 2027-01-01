"""临时加载页只在本机监听，通过专用请求头验证启动页后交付后台地址。"""

from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import sys
import threading

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / '_studio'))
from services import site_settings


class LaunchHandler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *_args):
        pass

    def _send(self, content_type, body):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', self.server.policy)
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        return (self.headers.get('Host') == self.server.host
                and self.headers.get('Origin', self.server.origin) == self.server.origin
                and self.headers.get('Sec-Fetch-Site', 'same-origin') == 'same-origin'
                and secrets.compare_digest(self.headers.get('X-MAERS-Launch', '').encode(), self.server.key.encode()))

    def do_GET(self):
        if self.headers.get('Host') != self.server.host:
            return self.send_error(403)
        if self.path == '/':
            return self._send('text/html; charset=utf-8', self.server.page)
        if self.path == '/launch.css':
            return self._send('text/css; charset=utf-8', self.server.style)
        if self.path == '/pwa/app-icon.svg':
            return self._send('image/svg+xml', self.server.icon)
        if self.path != '/status' or not self._authorized():
            return self.send_error(403)
        self.server.ready.wait()
        self._send('application/json; charset=utf-8', json.dumps(self.server.state, ensure_ascii=False).encode())
        self.server.delivered.set()

    def do_POST(self):
        if self.path != '/pause' or not self._authorized():
            return self.send_error(403)
        if self.server.state.get('canPause'):
            print('pause', flush=True)
        self._send('application/json', b'{}')


class LaunchServer(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(('127.0.0.1', 0), LaunchHandler)
        self.host = f'127.0.0.1:{self.server_port}'
        self.origin = f'http://{self.host}'
        self.key = secrets.token_urlsafe(32)
        self.state = {}
        self.ready = threading.Event()
        self.delivered = threading.Event()
        nonce = secrets.token_urlsafe(16)
        self.policy = (f"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                       f"script-src 'nonce-{nonce}'; style-src 'self'; img-src 'self'; connect-src 'self'")
        try:
            name = site_settings.read()['name']
        except (OSError, ValueError):
            name = site_settings.DEFAULT_NAME
        template = Path(__file__).with_suffix('.html').read_bytes()
        self.page = template.replace(b'__NONCE__', nonce.encode()).replace(b'__SITE_NAME__', escape(name).encode())
        public = ROOT / 'frontend/public'
        self.style = (public / 'launch.css').read_bytes()
        self.icon = (public / 'pwa/app-icon.svg').read_bytes()

    def run(self):
        worker = threading.Thread(target=self.serve_forever, kwargs={'poll_interval': 0.05})
        worker.start()
        try:
            # 片段只由浏览器读取，启动页通过专用请求头领取最终地址。
            print(f'{self.origin}/#{self.key}', flush=True)
            for line in sys.stdin.buffer:
                self.state = json.loads(line)
                if 'url' in self.state or 'error' in self.state:
                    break
            else:
                self.state = {'error': '启动已中断，请重新运行 Maersy.exe。'}
            self.ready.set()
            self.delivered.wait(timeout=30)
        finally:
            self.shutdown()
            worker.join()


if __name__ == '__main__':
    with LaunchServer() as server:
        server.run()
